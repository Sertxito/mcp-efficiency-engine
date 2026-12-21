"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { projectPath, ensureDirectory } = require("./brownfield");
const { readFeature, renderDecisions, decisionAnswerDigest, confirmedDecisionReconciliations } = require("./lifecycle");
const { affirmativeText } = require("./intent");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function reconciliationRequest(task, root) {
  const intent = affirmativeText(task.replace(/`(Q-\d+)`/gi, "$1"));
  if (!/\breconcil(?:e|ia|iation|iacion)\w*\b/i.test(intent)) return null;
  const ids = [...new Set(intent.match(/\bQ-\d+\b/gi)?.map(id => id.toUpperCase()) || [])];
  if (!ids.length) return null;
  const slugs = [...new Set([
    ...[...task.matchAll(/docs[\\/]specifications[\\/](?:proposed|reviewed|approved)[\\/]([a-z0-9-]+)[\\/]/gi)]
      .map(match => match[1].toLowerCase()),
    ...[...task.matchAll(/\b(?:feature|funcionalidad)\s+[`"']([a-z0-9]+(?:-[a-z0-9]+)*)[`"']/gi)]
      .map(match => match[1].toLowerCase()),
  ])];
  if (!slugs.length) {
    const features = require("./lifecycle").listFeatures(root).filter(feature => !feature.proposal_lineage);
    const named = features.filter(feature =>
      new RegExp(`(^|[^a-z0-9-])${feature.id}(?=$|[^a-z0-9-])`, "i").test(task));
    slugs.push(...new Set(named.length ? named.map(feature => feature.id) : features.filter(feature =>
      feature.case_reviews?.some(item => task.replace(/\\/g, "/").includes(item.path))).map(feature => feature.id)));
  }
  if (ids.length !== 1 || slugs.length !== 1) {
    throw new Error("Decision reconciliation requires exactly one decision ID and one explicit feature slug or canonical feature path. For coverage corrections use mcpee_specs_coverage_preview instead; no draft was generated.");
  }
  return { feature: slugs[0], decision_id: ids[0] };
}

function prepareReconciliation(root, task, request) {
  const { directory, manifest, lifecycle } = readFeature(root, request.feature);
  if (directory.includes("/approved/") || lifecycle.bundle_state === "approved") {
    throw new Error("An approved specification cannot be revised in place; create a proposed successor.");
  }
  if (manifest.document !== `${directory}/specification.json` || !manifest.document_sha256) {
    throw new Error("Decision reconciliation requires the current structured specification.");
  }
  const documentBytes = fs.readFileSync(projectPath(root, manifest.document));
  if (hash(documentBytes) !== manifest.document_sha256) {
    try {
      const functional = require("./functional");
      functional.validateFunctionalSpec(root, documentBytes.toString("utf8"),
        functional.prepareRecordedFunctionalSources(root, manifest.sources));
    } catch (error) {
      throw new Error(`The current specification has unreviewed edits and cannot be reconciled safely: ${error.message}`, { cause: error });
    }
    throw new Error("The current structured specification has unreviewed edits; preserve and review them before reconciliation.");
  }
  const document = JSON.parse(documentBytes);
  const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${directory}/decisions.json`), "utf8"));
  const markdown = fs.readFileSync(projectPath(root, `${directory}/decisions.md`), "utf8");
  if (!Array.isArray(decisions) || renderDecisions(decisions) !== markdown) {
    throw new Error("The decision register is incomplete or has owner edits; preserve it before reconciliation.");
  }
  const decision = decisions.find(item => item.id === request.decision_id);
  if (!decision?.answer || ["pending", "deferred"].includes(decision.resolution)) {
    throw new Error(`Decision ${request.decision_id} does not have a resolved owner answer.`);
  }
  const cases = manifest.cases.filter(item => {
    if (request.case_id) return item.id === request.case_id;
    const name = path.posix.basename(item.path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9-])${name}(?=$|[^a-z0-9-])`, "i").test(task) ||
      new RegExp(`\\b${item.id}\\b`, "i").test(task);
  });
  if (cases.length !== 1 || !Array.isArray(document.use_cases) ||
      !document.use_cases.some(item => item.id === cases[0].id)) {
    throw new Error("Name exactly one existing use-case Markdown file for bounded decision reconciliation.");
  }
  if (hash(fs.readFileSync(projectPath(root, manifest.index))) !== manifest.index_sha256 ||
      hash(fs.readFileSync(projectPath(root, cases[0].path))) !== cases[0].sha256) {
    throw new Error("The current specification or selected use case has unreviewed edits; preserve and review them before reconciliation.");
  }
  const functional = require("./functional");
  functional.validateFunctionalSpec(root, documentBytes.toString("utf8"),
    functional.prepareRecordedFunctionalSources(root, manifest.sources));
  const files = [manifest.document, manifest.index, cases[0].path, `${directory}/decisions.json`];
  const sources = files.map(file => {
    const bytes = fs.readFileSync(projectPath(root, file));
    return { path: file, sha256: hash(bytes), content: bytes.toString("utf8") };
  });
  if (sources.reduce((total, item) => total + Buffer.byteLength(item.content), 0) > 2 * 1024 * 1024) {
    throw new Error("Decision reconciliation context exceeds 2 MiB; narrow the feature before retrying.");
  }
  return { ...request, directory, case_id: cases[0].id,
    files: sources.map(({ path: file, sha256 }) => ({ path: file, sha256 })), sources };
}

function reconciliationCandidate(response, original, decision, caseId) {
  const candidate = JSON.parse(response.trim().replace(/^```json\s*\n([\s\S]*?)\n```\s*$/, "$1"));
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
      Object.keys(candidate).some(key => !["replacements", "targets"].includes(key)) ||
      !Array.isArray(candidate.replacements) || !candidate.replacements.length ||
      !Array.isArray(candidate.targets) || !candidate.targets.length) {
    throw new Error("Decision reconciliation requires replacements and exact requirement targets.");
  }
  const index = original.use_cases.findIndex(item => item.id === caseId);
  if (index < 0) throw new Error("Selected use case is missing from the current specification.");
  const paths = new Set();
  const addedRequirements = [];
  for (const replacement of candidate.replacements) {
    if (!replacement || typeof replacement !== "object" ||
        Object.keys(replacement).some(key => !["path", "value"].includes(key)) ||
        !new RegExp(`^/use_cases/${index}/(?:preconditions|main_flow|alternatives|postconditions|rules|acceptance_criteria)$`).test(replacement.path) ||
        !Array.isArray(replacement.value)) {
      throw new Error("Reconciliation may only add requirements to the selected use case.");
    }
    if (paths.has(replacement.path)) throw new Error("Each requirement field may be replaced only once.");
    paths.add(replacement.path);
    const field = replacement.path.split("/").at(-1);
    const previous = original.use_cases[index][field];
    if (!Array.isArray(previous) || previous.some((item, position) =>
      JSON.stringify(item) !== JSON.stringify(replacement.value[position]))) {
      throw new Error("Reconciliation must preserve existing requirements in their original order.");
    }
    for (const item of replacement.value.slice(previous.length)) {
      if (field === "acceptance_criteria" && item && typeof item === "object") {
        addedRequirements.push(item.given, item.when, item.then);
      } else {
        addedRequirements.push(item);
      }
    }
  }
  if (candidate.targets.some(target => !target || typeof target !== "object" ||
      Object.keys(target).some(key => !["use_case_id", "requirement"].includes(key)) ||
      target.use_case_id !== caseId || typeof target.requirement !== "string" ||
      !addedRequirements.includes(target.requirement))) {
    throw new Error("Every reconciliation target must name an exact new requirement in the selected use case.");
  }
  const { applyFunctionalRepair } = require("./functional");
  const document = JSON.parse(applyFunctionalRepair(JSON.stringify({ replacements: candidate.replacements }), JSON.stringify(original)));
  if (decision.scope === "product") {
    document.open_questions = document.open_questions.filter(question => question !== decision.question);
  } else {
    const ownerCase = document.use_cases.find(item => item.id === decision.scope);
    if (!ownerCase) throw new Error("The resolved decision refers to an unknown use case.");
    if (ownerCase.id !== caseId) throw new Error("The decision belongs to a different use case; name its case file.");
    ownerCase.open_questions = ownerCase.open_questions.filter(question => question !== decision.question);
  }
  document.decision_reconciliation = [
    ...(document.decision_reconciliation || []).filter(item => item.id !== decision.id),
    { id: decision.id, targets: candidate.targets },
  ];
  return JSON.stringify(document);
}

function prepareExplicitReconciliation(root, { slug, id, caseId, field, requirement,
  scopeAdditions = [], nonGoalReplacements = [] }) {
  const fields = ["preconditions", "main_flow", "alternatives", "postconditions", "rules"];
  if (!fields.includes(field) || typeof requirement !== "string" ||
      requirement.trim() !== requirement || requirement.length < 8 || requirement.length > 4000 ||
      /[\r\n]/.test(requirement) || !Array.isArray(scopeAdditions) || !Array.isArray(nonGoalReplacements)) {
    throw new Error("Provide one nonempty single-line requirement and a supported use-case field.");
  }
  const context = prepareReconciliation(root, "", { feature: slug, decision_id: id, case_id: caseId });
  const original = JSON.parse(context.sources.find(item => item.path.endsWith("/specification.json")).content);
  const decisions = JSON.parse(context.sources.find(item => item.path.endsWith("/decisions.json")).content);
  const decision = decisions.find(item => item.id === id);
  const index = original.use_cases.findIndex(item => item.id === caseId);
  if (original.use_cases[index][field].includes(requirement)) {
    throw new Error("The selected use case already contains this requirement.");
  }
  const candidate = JSON.parse(reconciliationCandidate(JSON.stringify({
    replacements: [{ path: `/use_cases/${index}/${field}`,
      value: [...original.use_cases[index][field], requirement] }],
    targets: [{ use_case_id: caseId, requirement }],
  }), original, decision, caseId));
  candidate.scope = [...original.scope, ...scopeAdditions];
  candidate.non_goals = original.non_goals.map(value =>
    nonGoalReplacements.find(item => item?.from === value)?.to ?? value);
  const functional = require("./functional");
  const { manifest } = readFeature(root, slug);
  const sources = functional.prepareRecordedFunctionalSources(root, manifest.sources);
  const options = { reconcileDecisionIds: [id], reconcileCaseId: caseId,
    reconcileGlobalChanges: { scopeAdditions, nonGoalReplacements } };
  const candidateText = JSON.stringify(candidate);
  const prepared = functional.publishFunctionalSpec(root, candidateText, sources, { ...options, prepareOnly: true });
  if (!prepared.revision || !prepared.reconciliationPreview) {
    throw new Error("The reconciliation did not produce a reviewable specification revision.");
  }
  const preview = {
    feature: slug, decision_id: id, case_id: caseId,
    case_path: manifest.cases.find(item => item.id === caseId).path,
    question: decision.question, answer: decision.answer, field, requirement,
    scope_additions: scopeAdditions, non_goal_replacements: nonGoalReplacements,
    revision_sha256: prepared.revision.sha256,
    affected_paths: prepared.revision.output_sha256.filter(item => {
      const file = projectPath(root, item.path);
      return !fs.existsSync(file) || hash(fs.readFileSync(file)) !== item.sha256;
    }).map(item => item.path),
    invalidated_paths: prepared.revision.invalidated_paths,
    review_may_become_stale: true,
    authorization: {
      requires_human_confirmation: true,
      reason: "Applying this revision changes proposed requirements; machine validation and autopilot do not confirm human review.",
      alternative: "A previously recorded explicit delegation for this decision and case permits delegated-agent reconciliation.",
      grants_specification_approval: false,
    },
  };
  return { preview: { ...preview, confirm_sha256: hash(JSON.stringify(preview)) }, candidate: candidateText, sources, options };
}

function previewExplicitReconciliation(root, input) {
  return prepareExplicitReconciliation(root, input).preview;
}

async function confirmExplicitReconciliation(root, input) {
  const { confirmSha256, ...selection } = input;
  const prepared = prepareExplicitReconciliation(root, selection);
  if (confirmSha256 !== prepared.preview.confirm_sha256) {
    throw new Error("The reconciliation or specification changed; inspect and confirm a new preview.");
  }
  return require("./functional").publishFunctionalSpecWithApproval(root, prepared.candidate, prepared.sources,
    prepared.options, async revision => {
      if (revision.sha256 !== prepared.preview.revision_sha256) {
        throw new Error("The reconciliation changed after confirmation; inspect a new preview.");
      }
      return true;
    });
}

function delegateReconciliation(root, { slug, selections, reviewer, instruction }) {
  if (!Array.isArray(selections) || !selections.length || selections.length > 100 ||
      typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 ||
      typeof instruction !== "string" || instruction.trim().length < 8 || instruction.length > 4000) {
    throw new Error("Delegation requires an accountable owner, explicit instruction, and 1 to 100 selected decisions.");
  }
  const { directory, manifest, lifecycle } = readFeature(root, slug);
  const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${directory}/decisions.json`), "utf8"));
  const confirmed = confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions);
  const seen = new Set();
  const scope = selections.map(({ id, caseId }) => {
    if (typeof id !== "string" || !/^Q-\d+$/.test(id) || typeof caseId !== "string" ||
        !/^UC-\d+$/.test(caseId) || seen.has(id)) {
      throw new Error("Select each decision exactly once with its use-case ID.");
    }
    seen.add(id);
    const context = prepareReconciliation(root, "", { feature: slug, decision_id: id, case_id: caseId });
    const decision = decisions.find(item => item.id === id);
    if (confirmed.has(id)) throw new Error(`Decision ${id} is already reconciled.`);
    if (decision.scope !== "product" && decision.scope !== context.case_id) {
      throw new Error(`Decision ${id} belongs to a different use case.`);
    }
    return { id, case_id: caseId, answer_sha256: decisionAnswerDigest(decision) };
  });
  const id = crypto.randomUUID();
  const record = { schema_version: 1, generated_by: "mcpee", kind: "decision-reconciliation-delegation",
    id, feature: slug, reviewer: reviewer.trim(), instruction: instruction.trim(), selections: scope,
    created_at: new Date().toISOString() };
  const directoryPath = ".mcpee/reports/reconciliation-delegations";
  ensureDirectory(root, directoryPath);
  const report = `${directoryPath}/${id}.json`;
  const content = `${JSON.stringify(record, null, 2)}\n`;
  fs.writeFileSync(projectPath(root, report), content, { flag: "wx" });
  return { ...record, report, sha256: hash(content), grants_specification_approval: false };
}

async function applyDelegatedReconciliation(root, input) {
  const { delegationId, delegationSha256, confirmSha256, ...selection } = input;
  if (selection.scopeAdditions !== undefined || selection.nonGoalReplacements !== undefined) {
    throw new Error("Case-only delegation does not authorize global scope or exclusion changes; use an explicitly confirmed preview.");
  }
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(delegationId) ||
      !/^[a-f0-9]{64}$/.test(delegationSha256)) throw new Error("Invalid reconciliation delegation reference.");
  const report = `.mcpee/reports/reconciliation-delegations/${delegationId}.json`;
  const file = projectPath(root, report);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Delegation must be a regular file.");
  const content = fs.readFileSync(file, "utf8");
  if (hash(content) !== delegationSha256) throw new Error("Delegation evidence changed; a new delegation is required.");
  const delegation = JSON.parse(content);
  if (delegation.schema_version !== 1 || delegation.generated_by !== "mcpee" ||
      delegation.kind !== "decision-reconciliation-delegation" || delegation.id !== delegationId ||
      delegation.feature !== selection.slug || !Array.isArray(delegation.selections)) {
    throw new Error("Invalid reconciliation delegation evidence.");
  }
  const matches = delegation.selections.filter(item => item.id === selection.id && item.case_id === selection.caseId);
  if (matches.length !== 1) throw new Error("This decision and use case are outside the delegated scope.");
  const { directory, manifest, lifecycle } = readFeature(root, selection.slug);
  const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${directory}/decisions.json`), "utf8"));
  const decision = decisions.find(item => item.id === selection.id);
  if (!decision || decisionAnswerDigest(decision) !== matches[0].answer_sha256) {
    throw new Error("The delegated decision changed; a new delegation is required.");
  }
  if (confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions).has(selection.id) ||
      (lifecycle.transitions || []).some(item => item.reconciliation_authorization?.delegation_id === delegationId &&
        item.reconciliation_authorization?.decision_id === selection.id)) {
    throw new Error("This delegated decision has already been reconciled; a new delegation is required.");
  }
  const prepared = prepareExplicitReconciliation(root, selection);
  if (confirmSha256 !== prepared.preview.confirm_sha256) {
    throw new Error("The reconciliation or specification changed; inspect a new preview.");
  }
  const authorization = { type: "delegated-agent", delegation_id: delegationId, report,
    report_sha256: delegationSha256, decision_id: selection.id, case_id: selection.caseId };
  return require("./functional").publishFunctionalSpecWithApproval(root, prepared.candidate, prepared.sources,
    { ...prepared.options, reconciliationAuthorization: authorization }, async revision => {
      if (revision.sha256 !== prepared.preview.revision_sha256 ||
          hash(fs.readFileSync(file, "utf8")) !== delegationSha256) {
        throw new Error("The reconciliation or delegation changed; inspect a new preview.");
      }
      return true;
    });
}

module.exports = { reconciliationRequest, prepareReconciliation, reconciliationCandidate,
  previewExplicitReconciliation, confirmExplicitReconciliation, delegateReconciliation, applyDelegatedReconciliation };
