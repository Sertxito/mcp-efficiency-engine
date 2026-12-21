"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");
const { resolveSelection, proposalId } = require("./proposal-identities");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function replaceState(root, relative, value) {
  const target = projectPath(root, relative);
  const temporary = projectPath(root, `${relative}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
    renameAtomicSync(temporary, target);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function archiveApproval(root, selected, status) {
  const approval = selected.approval || status.document_approval;
  if (!approval?.snapshot) throw new Error(`Proposal ${selected.proposal_id} has no immutable approval snapshot.`);
  const bytes = fs.readFileSync(projectPath(root, approval.snapshot));
  const record = JSON.parse(bytes.toString("utf8"));
  if (selected.approval) {
    const document = record.use_case && { ...record.context, use_cases: [record.use_case] };
    const digest = require("./lifecycle").caseReviewDigestFrom(
      Buffer.from(record.content), document, record.decisions, { id: selected.id },
      document ? null : hash(record.overview));
    let currentDigest = record.sha256;
    for (const relative of approval.relocations || []) {
      if (typeof relative !== "string" ||
          !/^\.mcpee\/reports\/specification-moves\/[0-9a-f-]+\.json$/.test(relative)) {
        throw new Error(`Invalid case relocation evidence for ${selected.proposal_id}.`);
      }
      const report = JSON.parse(fs.readFileSync(projectPath(root, relative), "utf8"));
      const transition = report.cases?.find(item => item.id === selected.id);
      if (report.generated_by !== "mcpee" ||
          !["canonical-case-move", "specification-relocation"].includes(report.kind) ||
          report.feature !== status.id || !transition || transition.previous_sha256 !== currentDigest ||
          !/^[a-f0-9]{64}$/.test(transition.sha256)) {
        throw new Error(`Invalid case relocation evidence for ${selected.proposal_id}.`);
      }
      currentDigest = transition.sha256;
    }
    if (record.generated_by !== "mcpee" || record.kind !== "atomic-case-approval" ||
        record.feature !== status.id || record.case_id !== selected.id ||
        currentDigest !== selected.sha256 || digest !== record.sha256 ||
        record.reviewer !== approval.reviewer) {
      throw new Error(`Approval snapshot for ${selected.proposal_id} does not match the current case.`);
    }
  } else if (record.generated_by !== "mcpee" || record.stage !== "specification" ||
      record.sha256 !== approval.sha256 || approval.sha256 !== status.reviews.specification.sha256 ||
      !Array.isArray(record.artifacts)) {
    throw new Error(`Feature approval snapshot for ${selected.proposal_id} is invalid.`);
  }
  const digest = hash(bytes);
  const relative = `.mcpee/reports/proposal-approvals/${digest}.json`;
  ensureDirectory(root, ".mcpee/reports/proposal-approvals");
  const filename = projectPath(root, relative);
  if (fs.existsSync(filename)) {
    if (!fs.readFileSync(filename).equals(bytes)) throw new Error(`Approval archive conflict: ${relative}`);
  } else fs.writeFileSync(filename, bytes, { flag: "wx" });
  return { path: relative, sha256: digest, reviewer: approval.reviewer };
}

function buildAtomicDocument(root, origin, selected, dependencyFeatures) {
  const { manifest, directory } = origin;
  if (!manifest.document || !manifest.document_sha256 || !manifest.index_sha256) {
    throw new Error(`Proposal ${selected.proposal_id} needs a structured source-bound specification before publication.`);
  }
  const originalBytes = fs.readFileSync(projectPath(root, manifest.document));
  if (hash(originalBytes) !== manifest.document_sha256 ||
      hash(fs.readFileSync(projectPath(root, manifest.index))) !== manifest.index_sha256 ||
      hash(fs.readFileSync(projectPath(root, selected.path))) !== manifest.cases.find(item => item.id === selected.id).sha256) {
    throw new Error(`Proposal ${selected.proposal_id} has unvalidated edits; reconcile them before publication.`);
  }
  const original = JSON.parse(originalBytes.toString("utf8"));
  const spanish = original.language === "es";
  const useCase = structuredClone(original.use_cases.find(item => item.id === selected.id));
  if (!useCase) throw new Error(`Proposal ${selected.proposal_id} is missing from the structured specification.`);
  const sources = require("./functional").prepareRecordedFunctionalSources(root, manifest.sources);
  const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${directory}/decisions.json`), "utf8"))
    .filter(item => item.scope === "product" || item.scope === selected.id);
  const label = proposalId(selected.proposal_number, "A");
  const caseSlug = manifest.cases.find(item => item.id === selected.id).name;
  if (typeof caseSlug !== "string" || !caseSlug) throw new Error(`Proposal ${selected.proposal_id} has no descriptive case name.`);
  const slug = `${label.toLowerCase()}-${caseSlug}`.slice(0, 64).replace(/-+$/, "");
  const originalDependencies = useCase.dependencies;
  useCase.dependencies = [];
  useCase.external_dependencies = [
    ...(useCase.external_dependencies || []),
    ...originalDependencies.map(id => {
      const dependency = dependencyFeatures.get(id);
      if (!dependency) throw new Error(`Publish prerequisite ${id} before ${selected.proposal_id}.`);
      return { feature: dependency.feature, case_id: id, specification_sha256: dependency.specification_sha256 };
    }),
  ];
  useCase.open_questions = [];
  const coverage = original.coverage.map(section => {
    if (section.status === "deferred" && (!section.use_cases.length || section.use_cases.includes(selected.id))) {
      throw new Error(`Proposal ${selected.proposal_id} has deferred source sections.`);
    }
    if (section.status !== "covered" && section.status !== "deferred") return { ...section, use_cases: [] };
    const source = sources.find(item => item.path === section.path);
    if (!source) throw new Error(`Missing recorded source for ${section.path}.`);
    const boundaries = source.headings.some(item => item.line === section.line)
      ? source.headings : source.sections || source.headings;
    const end = Math.min(boundaries.find(item => item.line > section.line)?.line || source.lines.length + 1,
      (source.selected_ranges?.find(range => section.line >= range.start_line && section.line <= range.end_line)?.end_line ?? source.lines.length) + 1);
    const individuallyEvidenced = section.status === "covered" && section.use_cases.includes(selected.id) &&
      useCase.evidence.some(item => item.path === section.path && item.line >= section.line && item.line < end);
    return individuallyEvidenced ? { ...section, use_cases: [selected.id] } : {
      ...section, status: "context-only", use_cases: section.use_cases.includes(selected.id) ? [selected.id] : [],
      reason: spanish
        ? `Contexto de la funcionalidad original; esta especificacion atomica no declara cobertura independiente. Justificacion original: ${section.reason}`
        : `Context from the original feature; this atomic specification does not claim independent coverage. Original rationale: ${section.reason}`,
    };
  });
  const clarifications = decisions.filter(item => item.answer &&
    (item.resolution === "deferred" || !["pending"].includes(item.resolution))).map(item =>
    spanish
      ? `${item.resolution === "deferred" ? "Decision aplazada" : "Aclaracion del responsable"} ${item.id} (aplicar solo cuando corresponda): ${item.answer}`
      : `${item.resolution === "deferred" ? "Deferred owner decision" : "Owner clarification"} ${item.id} (apply only where relevant): ${item.answer}`);
  const context = original.scope.map(item => spanish
    ? `Contexto compartido, limitado a este caso de uso: ${item}`
    : `Shared feature context, limited to this use case: ${item}`);
  const document = {
    language: original.language, title: useCase.title, slug, summary: useCase.goal,
    scope: [useCase.goal, ...context, ...clarifications],
    non_goals: [...original.non_goals, spanish
      ? "Esta especificacion no aprueba ningun otro caso de uso."
      : "This specification does not approve any other use case."],
    actors: original.actors.filter(item => item.id === useCase.actor), use_cases: [useCase],
    open_questions: [], decision_reconciliation: [], coverage,
  };
  require("./functional").validateFunctionalSpec(root, JSON.stringify(document), sources, { allowContextCoverage: true });
  return { document, sources, slug, label };
}

function publishOne(root, selection, publisher, instruction) {
  const lifecycleApi = require("./lifecycle");
  const status = lifecycleApi.featureStatus(root, selection.slug);
  if (status.pending_successor) {
    throw new Error(`Feature ${selection.slug} has a pending successor; review it before preparing implementation.`);
  }
  const selected = status.case_reviews.find(item => item.id === selection.case_ids[0]);
  if (!selected || !selected.approved || selected.proposal_id !== selection.id ||
      selected.sha256 !== selection.case_sha256 || status.drift.length) {
    throw new Error(`Proposal ${selection.id} changed or is no longer approved.`);
  }
  const origin = lifecycleApi.readFeature(root, selection.slug);
  const existingPublication = origin.lifecycle.case_publications?.[selected.id];
  if (existingPublication && !existingPublication.feature.startsWith(`${selection.id.toLowerCase()}-`)) {
    throw new Error(`Proposal ${selection.id} already has a different atomic workspace; preserve its history.`);
  }
  const dependencies = new Map();
  for (const id of origin.manifest.cases.find(item => item.id === selected.id).dependencies) {
    const dependency = origin.lifecycle.case_publications?.[id];
    if (!dependency) throw new Error(`Publish prerequisite ${id} before ${selection.id}.`);
    const current = lifecycleApi.featureStatus(root, dependency.feature);
    if (!current.specification_approved || current.reviews.specification.sha256 !== dependency.specification_sha256) {
      throw new Error(`The published prerequisite ${id} changed or is no longer approved.`);
    }
    dependencies.set(id, dependency);
  }
  const built = buildAtomicDocument(root, origin, selected, dependencies);
  if (existingPublication && existingPublication.feature !== built.slug) {
    throw new Error(`Proposal ${selection.id} already has a different atomic workspace; preserve its history.`);
  }
  const archived = archiveApproval(root, selected, status);
  const lineage = { feature: selection.slug, case_id: selected.id, number: selected.proposal_number,
    case_sha256: selected.sha256, approval_archive: archived.path, approval_archive_sha256: archived.sha256,
    prepared_by: publisher.trim(), preparation_instruction: instruction.trim() };
  const existingDirectory = require("./storage").workspace(built.slug, root);
  const targetDirectory = fs.existsSync(projectPath(root, `${existingDirectory}/manifest.json`))
    ? existingDirectory : `${origin.directory}/.atomic/${built.slug}`;
  const targetManifest = projectPath(root, `${targetDirectory}/manifest.json`);
  if (!fs.existsSync(targetManifest)) {
    require("./functional").publishFunctionalSpec(root, JSON.stringify(built.document), built.sources,
      { automatic: true, skipProposalIdentity: true, proposalLineage: lineage,
        canonicalCase: { feature: selection.slug, case_id: selected.id, path: selected.path, sha256: selected.sha256 } });
  } else {
    const target = lifecycleApi.readFeature(root, built.slug);
    const recorded = target.lifecycle.proposal_lineage;
    if (!recorded || JSON.stringify(recorded) !== JSON.stringify(target.manifest.proposal_lineage)) {
      throw new Error(`Atomic workspace ${built.slug} has inconsistent lineage; preserve it.`);
    }
    const changed = ["feature", "case_id", "number", "approval_archive", "approval_archive_sha256"]
      .filter(key => recorded[key] !== lineage[key]);
    if (!existingPublication && recorded.case_sha256 !== lineage.case_sha256) changed.push("case_sha256");
    if (changed.length) throw new Error(`Atomic workspace ${built.slug} has different lineage (${changed.join(", ")}); preserve it.`);
    if (!isDeepStrictEqual(JSON.parse(fs.readFileSync(projectPath(root, target.manifest.document), "utf8")), built.document)) {
      throw new Error(`Atomic workspace ${built.slug} has different structured content; preserve it.`);
    }
    if (existingPublication) {
      const current = lifecycleApi.featureStatus(root, built.slug);
      if (existingPublication.status !== "prepared" ||
          existingPublication.case_sha256 !== selected.sha256 ||
          existingPublication.specification_sha256 !== current.reviews.specification.sha256 ||
          existingPublication.approval_archive !== archived.path || !current.specification_approved ||
          current.drift.length || target.manifest.cases[0].path !== selected.path) {
        throw new Error(`Atomic workspace ${built.slug} changed or is no longer ready; preserve it and reconcile.`);
      }
      return { id: built.label, feature: built.slug, path: current.path, proposal: selection.id,
        status: "prepared", specification_sha256: current.reviews.specification.sha256 };
    }
  }
  let finalStatus = lifecycleApi.featureStatus(root, built.slug);
  if (!finalStatus.specification_approved) {
    const originNow = lifecycleApi.featureStatus(root, selection.slug);
    const caseNow = originNow.case_reviews.find(item => item.id === selected.id);
    if (!caseNow?.approved || caseNow.sha256 !== selected.sha256 || originNow.drift.length) {
      throw new Error(`Proposal ${selection.id} changed during publication; the generated draft was preserved without approval.`);
    }
    finalStatus = lifecycleApi.approveStage(root, {
      slug: built.slug, reviewer: archived.reviewer, confirmSha256: finalStatus.reviews.specification.sha256,
    }, { validationSource: "atomic-proposal-approval", approvalReport: archived.path });
  }
  finalStatus = lifecycleApi.featureStatus(root, built.slug);
  const currentOrigin = lifecycleApi.readFeature(root, selection.slug);
  const currentStatus = lifecycleApi.featureStatus(root, selection.slug);
  const caseNow = currentStatus.case_reviews.find(item => item.id === selected.id);
  if (!caseNow?.approved || caseNow.sha256 !== selected.sha256) {
    throw new Error(`Atomic workspace ${built.label} was prepared but the original proposal changed before linking; preserve both and reconcile.`);
  }
  currentOrigin.lifecycle.case_publications ||= {};
  const previous = currentOrigin.lifecycle.case_publications[selected.id];
  if (previous && previous.feature !== built.slug) {
    throw new Error(`Proposal ${selection.id} already has a different published specification; preserve its history.`);
  }
  currentOrigin.lifecycle.case_publications[selected.id] = {
    feature: built.slug, specification_sha256: finalStatus.reviews.specification.sha256,
    case_sha256: caseNow.sha256, proposal_number: selected.proposal_number,
    approval_archive: archived.path, status: "prepared", prepared_by: publisher.trim(),
    preparation_instruction: instruction.trim(), prepared_at: new Date().toISOString(),
  };
  replaceState(root, `${currentOrigin.directory}/lifecycle.json`, currentOrigin.lifecycle);
  lifecycleApi.refreshCanonicalRetrieval(root);
  return { id: built.label, feature: built.slug, path: finalStatus.path,
    proposal: selection.id, status: "prepared", specification_sha256: finalStatus.reviews.specification.sha256 };
}

function promoteVerifiedCase(root, slug) {
  const api = require("./lifecycle");
  const target = api.readFeature(root, slug);
  const lineage = target.lifecycle.proposal_lineage;
  if (!lineage || target.manifest.cases.length !== 1 || target.manifest.cases[0].id !== lineage.case_id) {
    throw new Error("Promotion requires a source-bound atomic case workspace.");
  }
  const status = api.featureStatus(root, slug);
  if (status.pending_successor || !status.specification_approved || !status.implementation_verified || status.drift.length) {
    throw new Error("An approved case and current valid implementation verification are required for promotion.");
  }
  const origin = api.readFeature(root, lineage.feature);
  const publication = origin.lifecycle.case_publications?.[lineage.case_id];
  const sourceCase = api.featureStatus(root, lineage.feature).case_reviews.find(item => item.id === lineage.case_id);
  if (!publication || publication.feature !== slug ||
      publication.specification_sha256 !== status.reviews.specification.sha256 ||
      !sourceCase?.approved || publication.case_sha256 !== sourceCase.sha256 ||
      target.manifest.cases[0].path !== sourceCase.path) {
    throw new Error("The verified atomic workspace no longer matches its approved source case.");
  }
  const id = proposalId(lineage.number, "ESPEC");
  const movement = require("./canonical-case-moves").moveCanonicalCases(root, lineage.feature,
    [{ case_id: lineage.case_id, id }], { references: [slug], verifiedPromotion: true });
  const finalStatus = api.featureStatus(root, slug);
  if (!finalStatus.specification_approved || !finalStatus.implementation_verified) {
    throw new Error(`Promotion of ${id} did not preserve verification; inspect the canonical move report.`);
  }
  return { id, feature: slug, path: finalStatus.path, status: "published",
    specification_sha256: finalStatus.reviews.specification.sha256,
    ...(movement.report ? { relocation_report: movement.report } : {}) };
}

function publishProposals(root, { proposals, reviewer, reason }) {
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
    throw new Error("Publication requires an accountable reviewer and explicit publication instruction.");
  }
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try { descriptor = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("MCPEE run admission is busy; retry publication after the current operation finishes.");
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind: "proposal-publication" }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = JSON.parse(fs.readFileSync(projectPath(root, `.mcpee/state/runs/${filename}`), "utf8"));
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Proposal publication cannot run during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    const groups = resolveSelection(root, proposals, "A");
    const lifecycleApi = require("./lifecycle");
    const pending = groups.flatMap(group => {
      const status = lifecycleApi.featureStatus(root, group.slug);
      return group.case_ids.map(id => {
        const item = status.case_reviews.find(candidate => candidate.id === id);
        return { slug: group.slug, case_ids: [id], id: item.proposal_id, case_sha256: item.sha256 };
      });
    });
    const order = [];
    while (pending.length) {
      const index = pending.findIndex(item => {
        const { manifest, lifecycle } = lifecycleApi.readFeature(root, item.slug);
        const dependencies = manifest.cases.find(candidate => candidate.id === item.case_ids[0]).dependencies;
        return dependencies.every(id => lifecycle.case_publications?.[id] ||
          order.some(previous => previous.slug === item.slug && previous.case_ids[0] === id));
      });
      if (index < 0) throw new Error(`Publish prerequisite proposals first; no batch publication was started (${pending.map(item => item.id).join(", ")}).`);
      order.push(...pending.splice(index, 1));
    }
    const results = [];
    for (const [index, item] of order.entries()) {
      try {
        const result = publishOne(root, item, reviewer, reason);
        results.push(result);
        if (result.relocation_report) {
          const report = JSON.parse(fs.readFileSync(projectPath(root, result.relocation_report), "utf8"));
          for (const later of order.slice(index + 1).filter(candidate => candidate.slug === item.slug)) {
            const change = report.cases.find(candidate => candidate.id === later.case_ids[0]);
            if (change?.previous_sha256 === later.case_sha256) later.case_sha256 = change.sha256;
          }
        }
      }
      catch (error) {
        throw new Error(`Publication stopped after ${results.length} proposals; earlier specifications may have persisted: ${error.message}`, { cause: error });
      }
    }
    return { status: "completed", results };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

module.exports = { publishProposals, promoteVerifiedCase };
