"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");
const { rebaseMarkdown } = require("./relocation");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function replace(root, relative, bytes) {
  const filename = projectPath(root, relative);
  const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx" });
    renameAtomicSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function moveCanonicalCases(root, slug, selections,
  { references = [], verifiedPromotion = false, verifiedFeaturePromotion = false } = {}) {
  if (verifiedPromotion && verifiedFeaturePromotion) {
    throw new Error("Atomic and whole-feature promotion cannot be combined.");
  }
  const api = require("./lifecycle");
  const { directory, manifest, lifecycle } = api.readFeature(root, slug);
  const before = api.featureStatus(root, slug);
  const previousSpecificationPaths = api.reviewPaths(root, slug, "specification");
  const referenceSlugs = [...new Set([...references,
    ...Object.values(lifecycle.case_publications || {}).map(item => item.feature)])];
  if (!Array.isArray(selections) || !selections.length ||
      new Set(selections.map(item => item.case_id)).size !== selections.length) {
    throw new Error("Canonical case moves require a nonempty selection of unique cases.");
  }
  const moves = new Map();
  for (const selected of selections) {
    const item = manifest.cases.find(candidate => candidate.id === selected.case_id);
    if (!item || typeof selected.id !== "string" || !/^(?:P|R|A|ESPEC)\d+$/.test(selected.id) ||
        typeof item.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name)) {
      throw new Error(`Invalid canonical case move for ${selected.case_id}.`);
    }
    if (selected.id.startsWith("ESPEC")) {
      const publication = lifecycle.case_publications?.[selected.case_id];
      const current = before.case_reviews.find(review => review.id === selected.case_id);
      const expected = current?.proposal_number && require("./proposal-identities").proposalId(current.proposal_number, "ESPEC");
      const featureVerified = verifiedFeaturePromotion && !lifecycle.proposal_lineage &&
        before.specification_approved && before.implementation_verified && !before.drift.length &&
        before.implementation.use_cases?.some(useCase => useCase.id === selected.case_id);
      let atomicVerified = false;
      if (verifiedPromotion && publication && references.includes(publication.feature)) {
        const target = api.featureStatus(root, publication.feature);
        const targetCase = api.readFeature(root, publication.feature).manifest.cases.find(candidate => candidate.id === selected.case_id);
        atomicVerified = target.specification_approved && target.implementation_verified && !target.drift.length &&
          publication.case_sha256 === current?.sha256 &&
          publication.specification_sha256 === target.reviews.specification.sha256 && targetCase?.path === item.path;
      }
      if ((!featureVerified && !atomicVerified) || !current?.approved || selected.id !== expected) {
        throw new Error("ESPEC case moves require current approval and implementation verification.");
      }
    }
    const destination = require("./storage").numberedCasePath(selected.id, item.name);
    if (destination !== item.path) moves.set(item.path, destination);
  }
  if (!moves.size) {
    if (verifiedPromotion) {
      const changed = selections.filter(item => item.id.startsWith("ESPEC") &&
        lifecycle.case_publications?.[item.case_id]?.status !== "published");
      if (changed.length) {
        const file = `${directory}/lifecycle.json`;
        const original = fs.readFileSync(projectPath(root, file));
        if (JSON.stringify(JSON.parse(original)) !== JSON.stringify(lifecycle)) {
          throw new Error(`Canonical state changed during case promotion: ${slug}`);
        }
        for (const item of changed) {
          const publication = lifecycle.case_publications[item.case_id];
          publication.status = "published";
          publication.published_at = new Date().toISOString();
        }
        if (!fs.readFileSync(projectPath(root, file)).equals(original)) {
          throw new Error(`Canonical state changed during case promotion: ${slug}`);
        }
        replace(root, file, Buffer.from(json(lifecycle)));
      }
    }
    return { status: "unchanged", moves: [] };
  }
  const originals = new Map();
  const read = relative => {
    if (!originals.has(relative)) originals.set(relative, fs.readFileSync(projectPath(root, relative)));
    return originals.get(relative);
  };
  const validatedCases = new Set();
  for (const item of manifest.cases) {
    if (!item.path.startsWith(`${directory}/`) &&
        !require("./storage").isOwnedNumberedCase(root, slug, item)) {
      throw new Error(`Canonical case ${item.id} is outside its feature.`);
    }
    if (hash(read(item.path)) === item.sha256) validatedCases.add(item.id);
  }
  const indexValidated = manifest.index_sha256 && hash(read(manifest.index)) === manifest.index_sha256;
  for (const destination of moves.values()) {
    if (fs.existsSync(projectPath(root, destination))) throw new Error(`Canonical case destination already exists: ${destination}`);
  }
  const manifestPath = `${directory}/manifest.json`, lifecyclePath = `${directory}/lifecycle.json`;
  const lifecycleExists = fs.existsSync(projectPath(root, lifecyclePath));
  if (JSON.stringify(JSON.parse(read(manifestPath))) !== JSON.stringify(manifest) ||
      lifecycleExists && JSON.stringify(JSON.parse(read(lifecyclePath))) !== JSON.stringify(lifecycle)) {
    throw new Error(`Canonical state changed during case move: ${slug}`);
  }
  const markdownFiles = [manifest.index, ...manifest.cases.map(item => item.path),
    ...["plan.md", "tasks.md"].map(name => `${directory}/${name}`)
      .filter(file => fs.existsSync(projectPath(root, file)))];
  const outputs = new Map();
  const relocate = file => moves.get(file) || file;
  for (const file of markdownFiles) {
    const destination = relocate(file);
    outputs.set(destination, Buffer.from(rebaseMarkdown(root, read(file).toString("utf8"), file, destination, relocate)));
  }
  const pendingTargets = referenceSlugs.flatMap(id => {
    const target = api.readFeature(root, id);
    if (target.lifecycle.proposal_lineage?.feature !== slug) {
      throw new Error(`Shared specification ${id} does not belong to ${slug}.`);
    }
    const originCase = manifest.cases.find(item => item.id === target.lifecycle.proposal_lineage.case_id);
    if (!references.includes(id) && originCase && target.manifest.cases.some(item =>
      item.id === originCase.id && item.path !== originCase.path)) return [];
    const shared = target.manifest.cases.some(item => {
      const current = read(item.path);
      return moves.has(item.path) || outputs.has(item.path) && !outputs.get(item.path).equals(current);
    });
    const linked = [target.manifest.index, ...["plan.md", "tasks.md"].map(name => `${target.directory}/${name}`)
      .filter(file => fs.existsSync(projectPath(root, file)))].some(file => {
      const contents = read(file);
      return rebaseMarkdown(root, contents.toString("utf8"), file, file, relocate) !== contents.toString("utf8");
    });
    if (!shared && !linked && !references.includes(id)) return [];
    const status = api.featureStatus(root, id);
    if (references.includes(id) && !status.specification_approved) {
      throw new Error(`Shared specification ${id} is not currently approved.`);
    }
    return [{ id, status, specificationPaths: api.reviewPaths(root, id, "specification"), ...target }];
  });
  if (verifiedPromotion || verifiedFeaturePromotion) {
    const storage = require("./storage");
    const parents = storage.rootDirectories(root);
    const directories = [...parents, ...storage.atomicDirectories(root, parents)];
    const included = new Set([slug, ...pendingTargets.map(item => item.id)]);
    const candidates = directories.filter(item => !included.has(item.slug) &&
      fs.existsSync(projectPath(root, `${item.directory}/manifest.json`))).map(item => {
      const file = `${item.directory}/manifest.json`;
      let candidate;
      try { candidate = JSON.parse(read(file).toString("utf8")); }
      catch (error) { throw new Error(`Cannot inspect external dependency manifest ${file}; preserve and reconcile it.`, { cause: error }); }
      let document = null;
      if (candidate.document) {
        try { document = JSON.parse(read(candidate.document).toString("utf8")); }
        catch (error) { throw new Error(`Cannot inspect external dependency document for ${item.slug}; preserve and reconcile it.`, { cause: error }); }
      }
      for (const cases of [candidate.cases, document?.use_cases]) {
        if (cases === undefined || cases === null) continue;
        if (!Array.isArray(cases) || cases.some(useCase => !useCase ||
          useCase.external_dependencies != null && !Array.isArray(useCase.external_dependencies))) {
          throw new Error(`Cannot inspect malformed external dependencies for ${item.slug}; preserve and reconcile them.`);
        }
      }
      return { ...item, manifest: candidate, document };
    });
    let changed = true;
    while (changed) {
      changed = false;
      for (const candidate of candidates) {
        const caseLists = [candidate.manifest.cases, candidate.document?.use_cases].filter(Array.isArray);
        if (included.has(candidate.slug) || !caseLists.some(cases => cases.some(item =>
          Array.isArray(item.external_dependencies) &&
          item.external_dependencies.some(dependency => included.has(dependency.feature))))) continue;
        if (candidate.manifest.generated_by !== "mcpee" ||
            candidate.manifest.kind !== "atomic-functional-specifications") {
          throw new Error(`External dependency ${candidate.slug} is not managed; preserve and reconcile it before promotion.`);
        }
        const target = api.readFeature(root, candidate.slug);
        if (target.lifecycle.proposal_lineage || Object.keys(target.lifecycle.case_publications || {}).length ||
            directories.some(item => item.directory.startsWith(`${target.directory}/.atomic/`))) {
          throw new Error(`External dependency ${candidate.slug} has linked atomic workspaces; preserve and reconcile it before promotion.`);
        }
        const status = api.featureStatus(root, candidate.slug);
        pendingTargets.push({ id: candidate.slug, status, specificationPaths: api.reviewPaths(root, candidate.slug, "specification"),
          external: true, ...target });
        included.add(candidate.slug);
        changed = true;
      }
    }
  }
  const targets = [];
  while (pendingTargets.length) {
    const index = pendingTargets.findIndex(target => !target.manifest.cases
      .flatMap(item => item.external_dependencies || [])
      .some(dependency => pendingTargets.some(candidate => candidate.id === dependency.feature)));
    if (index < 0) throw new Error("Shared specifications contain cyclic prerequisite dependencies; preserve and reconcile them.");
    targets.push(...pendingTargets.splice(index, 1));
  }
  for (const item of manifest.cases) {
    item.path = relocate(item.path);
    if (validatedCases.has(item.id)) item.sha256 = hash(outputs.get(item.path));
  }
  if (indexValidated) manifest.index_sha256 = hash(outputs.get(manifest.index));
  outputs.set(manifestPath, Buffer.from(json(manifest)));
  const decisions = JSON.parse(read(`${directory}/decisions.json`).toString("utf8"));
  const document = manifest.document ? JSON.parse(read(manifest.document).toString("utf8")) : null;
  const reportPath = `.mcpee/reports/specification-moves/${crypto.randomUUID()}.json`;
  const caseMoves = manifest.cases.map(item => {
    const previous = before.case_reviews.find(review => review.id === item.id);
    const originalDigest = api.caseReviewDigestFrom(read(previous.path), document, decisions, item,
      document ? null : hash(read(manifest.index)));
    if (originalDigest !== previous.sha256) {
      throw new Error(`Canonical case changed during case move: ${previous.path}`);
    }
    const digest = api.caseReviewDigestFrom(outputs.get(item.path), document, decisions, item,
      document ? null : hash(outputs.get(manifest.index)));
    const review = lifecycle.case_reviews?.[item.id];
    if (review?.sha256 === previous.sha256) {
      review.sha256 = digest;
      review.relocation = reportPath;
    }
    const approval = lifecycle.case_approvals?.[item.id];
    if (approval?.sha256 === previous.sha256) {
      approval.relocations = [...(approval.relocations || []), reportPath];
      approval.sha256 = digest;
    }
    return { id: item.id, from: previous.path, to: item.path, previous_sha256: previous.sha256, sha256: digest };
  });
  const specificationPaths = [manifestPath, manifest.index, ...manifest.cases.map(item => item.path),
    `${directory}/decisions.json`, `${directory}/decisions.md`, ...(manifest.document ? [manifest.document] : [])];
  const bytesFor = file => outputs.get(file) || read(file);
  const digestFor = paths => hash(JSON.stringify(paths.map(file => [file, hash(bytesFor(file))])));
  const digests = { specification: digestFor(specificationPaths) };
  for (const stage of ["plan", "tasks"]) {
    const jsonPath = `${directory}/${stage}.json`, markdownPath = `${directory}/${stage}.md`;
    if (fs.existsSync(projectPath(root, jsonPath))) {
      const value = JSON.parse(read(jsonPath).toString("utf8"));
      if (value.specification_sha256 === before.reviews.specification.sha256) value.specification_sha256 = digests.specification;
      if (stage === "tasks" && value.plan_sha256 === before.reviews.plan.sha256) value.plan_sha256 = digests.plan;
      outputs.set(jsonPath, Buffer.from(json(value)));
    }
    if (fs.existsSync(projectPath(root, markdownPath))) {
      digests[stage] = digestFor([markdownPath, ...(outputs.has(jsonPath) ? [jsonPath] : [])]);
    }
  }
  const verifiedTargets = before.implementation.established
    ? [{ target: { id: slug, directory, manifest, status: before }, digests }] : [];
  const specificationMoves = [];
  const sharedReports = [];
  const specificationIsValidated = (item, status, explicit = true) => Boolean(
    (explicit ? status.specification_approved : status.reviews.specification.approved) && !status.drift.length &&
    item.manifest.document && item.manifest.document_sha256 &&
    hash(read(item.manifest.document)) === item.manifest.document_sha256 &&
    item.manifest.index_sha256 && hash(read(item.manifest.index)) === item.manifest.index_sha256 &&
    item.manifest.cases.every(useCase => hash(read(useCase.path)) === useCase.sha256) &&
    (() => {
      const doc = JSON.parse(read(item.manifest.document).toString("utf8"));
      return Array.isArray(doc.use_cases) && doc.use_cases.length === item.manifest.cases.length &&
        item.manifest.cases.every(useCase => {
        const structured = (doc.use_cases || []).find(entry => entry.id === useCase.id);
        return structured && Array.isArray(structured.external_dependencies || []) &&
          Array.isArray(useCase.external_dependencies || []) &&
          isDeepStrictEqual(structured.external_dependencies || [], useCase.external_dependencies || []);
      });
    })());
  const updatedSpecifications = new Map();
  if (verifiedPromotion || verifiedFeaturePromotion) {
    updatedSpecifications.set(slug, {
      previous_sha256: before.reviews.specification.sha256, sha256: digests.specification,
      validated: specificationIsValidated({ manifest: JSON.parse(read(manifestPath).toString("utf8")) }, before),
      case_ids: new Set(before.case_reviews.map(item => item.id)),
    });
  }
  for (const target of targets) {
      const targetManifest = `${target.directory}/manifest.json`;
      const targetLifecycle = `${target.directory}/lifecycle.json`;
      if (JSON.stringify(JSON.parse(read(targetManifest))) !== JSON.stringify(target.manifest) ||
          JSON.stringify(JSON.parse(read(targetLifecycle))) !== JSON.stringify(target.lifecycle)) {
        throw new Error(`Shared specification changed during case move: ${target.id}`);
      }
      const targetIndexValidated = target.manifest.index_sha256 &&
        hash(read(target.manifest.index)) === target.manifest.index_sha256;
      let safelyRebased = specificationIsValidated(target, target.status);
      if (target.external && (!specificationIsValidated(target, target.status, false) ||
          ["plan", "tasks"].some(stage => target.status.reviews[stage].present && !target.status.reviews[stage].approved))) {
        throw new Error(`External dependency ${target.id} has unvalidated changes; preserve and reconcile it before promotion.`);
      }
      const updateDependency = dependency => {
        const change = updatedSpecifications.get(dependency.feature);
        if (change && (dependency.specification_sha256 !== change.previous_sha256 ||
            (verifiedPromotion || verifiedFeaturePromotion) &&
              (!change.validated || !change.case_ids.has(dependency.case_id)))) {
          safelyRebased = false;
          if (target.external) {
            throw new Error(`External dependency ${target.id} does not match the previously validated specification for ${dependency.feature}; preserve and reconcile it before promotion.`);
          }
        } else if (change) {
          dependency.specification_sha256 = change.sha256;
          return true;
        }
        return false;
      };
      let documentChanged = false;
      let originalTargetDocument, targetDocument;
      if (target.manifest.document) {
        const documentBytes = read(target.manifest.document);
        targetDocument = JSON.parse(documentBytes.toString("utf8"));
        originalTargetDocument = structuredClone(targetDocument);
        for (const useCase of targetDocument.use_cases || []) {
          for (const dependency of useCase.external_dependencies || []) {
            documentChanged = updateDependency(dependency) || documentChanged;
          }
        }
        if (documentChanged) {
          if (hash(documentBytes) !== target.manifest.document_sha256) {
            throw new Error(`Structured specification changed during case move: ${target.id}`);
          }
          const updated = Buffer.from(json(targetDocument));
          outputs.set(target.manifest.document, updated);
          target.manifest.document_sha256 = hash(updated);
        }
      }
      const sharedIndex = target.manifest.cases.some(item => item.path === target.manifest.index);
      if (target.external) {
        for (const item of target.manifest.cases) {
          outputs.set(item.path, Buffer.from(rebaseMarkdown(root, read(item.path).toString("utf8"), item.path, item.path, relocate)));
        }
      }
      for (const item of target.manifest.cases) {
        const validated = hash(read(item.path)) === item.sha256;
        item.path = relocate(item.path);
        if (validated) item.sha256 = hash(bytesFor(item.path));
        for (const dependency of item.external_dependencies || []) updateDependency(dependency);
      }
      if (sharedIndex) target.manifest.index = relocate(target.manifest.index);
      for (const file of [...(sharedIndex ? [] : [target.manifest.index]), ...["plan.md", "tasks.md"].map(name => `${target.directory}/${name}`)
        .filter(file => fs.existsSync(projectPath(root, file)))]) {
        outputs.set(file, Buffer.from(rebaseMarkdown(root, read(file).toString("utf8"), file, file, relocate)));
      }
      if (targetIndexValidated) target.manifest.index_sha256 = hash(bytesFor(target.manifest.index));
      outputs.set(targetManifest, Buffer.from(json(target.manifest)));
      const targetPaths = [targetManifest, target.manifest.index, ...target.manifest.cases.map(item => item.path).filter(file => file !== target.manifest.index),
        `${target.directory}/decisions.json`, `${target.directory}/decisions.md`,
        ...(target.manifest.document ? [target.manifest.document] : [])];
      const targetDigests = { specification: digestFor(targetPaths) };
      const artifacts = target.specificationPaths.map((file, index) => ({
        from: file, to: targetPaths[index], previous_sha256: hash(read(file)), sha256: hash(bytesFor(targetPaths[index])),
      }));
      if (hash(JSON.stringify(artifacts.map(file => [file.from, file.previous_sha256]))) !==
          target.status.reviews.specification.sha256) {
        throw new Error(`Shared specification changed during case move: ${target.id}`);
      }
      specificationMoves.push({ feature: target.id, artifacts });
      const targetReport = `.mcpee/reports/specification-moves/${crypto.randomUUID()}.json`;
      const targetCaseMoves = target.manifest.cases.map(item => {
        const previous = target.status.case_reviews.find(review => review.id === item.id);
        const decisions = JSON.parse(read(`${target.directory}/decisions.json`).toString("utf8"));
        const oldDigest = api.caseReviewDigestFrom(read(previous.path), originalTargetDocument, decisions, item,
          originalTargetDocument ? null : hash(read(target.specificationPaths[1])));
        if (oldDigest !== previous.sha256) throw new Error(`Shared case changed during case move: ${previous.path}`);
        const digest = api.caseReviewDigestFrom(bytesFor(item.path), targetDocument, decisions, item,
          targetDocument ? null : hash(bytesFor(target.manifest.index)));
        const review = target.lifecycle.case_reviews?.[item.id];
        if (review?.sha256 === previous.sha256) {
          review.sha256 = digest;
          review.relocation = targetReport;
        }
        const approval = target.lifecycle.case_approvals?.[item.id];
        if (approval?.sha256 === previous.sha256) {
          approval.sha256 = digest;
          approval.relocations = [...(approval.relocations || []), targetReport];
        }
        return { id: item.id, from: previous.path, to: item.path, previous_sha256: previous.sha256, sha256: digest };
      });
      sharedReports.push({ path: targetReport, contents: {
        generated_by: "mcpee", kind: "canonical-case-move", feature: target.id,
        moved_at: new Date().toISOString(), cases: targetCaseMoves, specification_artifacts: artifacts,
      } });
      updatedSpecifications.set(target.id, { previous_sha256: target.status.reviews.specification.sha256,
        sha256: targetDigests.specification, validated: safelyRebased,
        case_ids: new Set(target.manifest.cases.map(item => item.id)) });
      for (const stage of ["plan", "tasks"]) {
        const file = `${target.directory}/${stage}.json`, markdown = `${target.directory}/${stage}.md`;
        if (fs.existsSync(projectPath(root, file))) {
          const value = JSON.parse(read(file).toString("utf8"));
          if (value.specification_sha256 === target.status.reviews.specification.sha256) value.specification_sha256 = targetDigests.specification;
          if (stage === "tasks" && value.plan_sha256 === target.status.reviews.plan.sha256) value.plan_sha256 = targetDigests.plan;
          outputs.set(file, Buffer.from(json(value)));
        }
        if (fs.existsSync(projectPath(root, markdown))) {
          targetDigests[stage] = digestFor([markdown, ...(outputs.has(file) ? [file] : [])]);
        }
      }
      for (const stage of ["specification", "plan", "tasks"]) {
        if (!target.status.reviews[stage].approved) continue;
        const approval = target.lifecycle.approvals[stage];
        approval.sha256 = targetDigests[stage];
        if (stage !== "specification") approval.specification_sha256 = targetDigests.specification;
        if (stage === "tasks") approval.plan_sha256 = targetDigests.plan;
        approval.relocation = targetReport;
      }
      if (target.external && target.lifecycle.document_review?.sha256 === target.status.reviews.specification.sha256) {
        target.lifecycle.document_review.sha256 = targetDigests.specification;
        target.lifecycle.document_review.relocation = targetReport;
      }
      target.lifecycle.transitions = [...(target.lifecycle.transitions || []), {
        reason: "canonical-case-move", report: targetReport, at: new Date().toISOString(),
      }];
      outputs.set(targetLifecycle, Buffer.from(json(target.lifecycle)));
      if (target.status.implementation.established) verifiedTargets.push({ target, digests: targetDigests });
      for (const [caseId, publication] of Object.entries(lifecycle.case_publications || {})) {
        if (publication.feature !== target.id) continue;
        publication.specification_sha256 = targetDigests.specification;
        publication.case_sha256 = caseMoves.find(item => item.id === caseId)?.sha256;
        if (verifiedPromotion && selections.some(item => item.case_id === caseId && item.id.startsWith("ESPEC"))) {
          publication.status = "published";
          publication.published_at = new Date().toISOString();
        }
      }
  }
  const verificationMoves = [];
  for (const { target, digests: targetDigests } of verifiedTargets) {
    const file = `${target.directory}/verification.json`;
    const original = read(file);
    const verification = JSON.parse(original.toString("utf8"));
    if (verification.report && hash(read(verification.report)) !== verification.report_sha256) {
      throw new Error(`Verification report changed during case move: ${target.id}`);
    }
    for (const source of target.manifest.sources) {
      for (const [sourcePath, digest] of [[source.path, source.sha256],
        ...(source.original_path ? [[source.original_path, source.original_sha256]] : [])]) {
        if (!fs.existsSync(projectPath(root, sourcePath))) {
          if (target.status.implementation_verified) throw new Error(`Verification source is missing: ${sourcePath}`);
          continue;
        }
        if (hash(read(sourcePath)) !== digest && target.status.implementation_verified &&
            !target.status.reviewed_source_drift?.some(review => review.path === sourcePath)) {
          throw new Error(`Verification source changed during case move: ${sourcePath}`);
        }
      }
    }
    for (const stage of ["specification", "plan", "tasks"]) {
      if (verification[`${stage}_sha256`] === target.status.reviews[stage].sha256) {
        verification[`${stage}_sha256`] = targetDigests[stage];
      } else if (target.status.implementation_verified) {
        throw new Error(`Verification changed during case move: ${target.id}`);
      }
    }
    const evidenceMoves = [];
    for (const evidence of verification.files) {
      const from = evidence.path, to = relocate(from);
      if (!fs.existsSync(projectPath(root, from))) {
        if (target.status.implementation_verified || from !== to) {
          throw new Error(`Verification evidence is missing during case move: ${from}`);
        }
        continue;
      }
      const originalBytes = read(from);
      const current = hash(originalBytes) === evidence.sha256;
      if (!current && target.status.implementation_verified) {
        throw new Error(`Verification evidence changed during case move: ${from}`);
      }
      const next = outputs.get(to) || originalBytes;
      if (to !== from || !next.equals(originalBytes)) {
        if (!current && hash(next) === evidence.sha256) {
          throw new Error(`Case move would revive stale verification evidence: ${from}`);
        }
        const nextDigest = current ? hash(next) : evidence.sha256;
        evidenceMoves.push({ from, to, previous_sha256: evidence.sha256, sha256: nextDigest });
        evidence.path = to;
        evidence.sha256 = nextDigest;
      }
    }
    const updated = Buffer.from(json(verification));
    outputs.set(file, updated);
    verificationMoves.push({ feature: target.id, path: file, previous_sha256: hash(original),
      sha256: hash(updated), evidence: evidenceMoves });
  }
  if (lifecycle.document_review?.sha256 === before.reviews.specification.sha256) {
    lifecycle.document_review.sha256 = digests.specification;
    lifecycle.document_review.relocation = reportPath;
  }
  for (const stage of ["specification", "plan", "tasks"]) {
    if (!before.reviews[stage].approved) continue;
    const approval = lifecycle.approvals[stage];
    approval.sha256 = digests[stage];
    if (stage !== "specification") approval.specification_sha256 = digests.specification;
    if (stage === "tasks") approval.plan_sha256 = digests.plan;
    approval.relocation = reportPath;
  }
  const specificationArtifacts = previousSpecificationPaths.map((file, index) => ({
    from: file, to: specificationPaths[index],
    previous_sha256: hash(read(file)), sha256: hash(bytesFor(specificationPaths[index])),
  }));
  if (hash(JSON.stringify(specificationArtifacts.map(file => [file.from, file.previous_sha256]))) !==
      before.reviews.specification.sha256) {
    throw new Error(`Specification changed during case move: ${slug}`);
  }
  lifecycle.transitions = [...(lifecycle.transitions || []), {
    reason: "canonical-case-move", report: reportPath, at: new Date().toISOString(),
  }];
  outputs.set(lifecyclePath, Buffer.from(json(lifecycle)));
  const report = { generated_by: "mcpee", kind: "canonical-case-move", feature: slug,
    moved_at: new Date().toISOString(), cases: caseMoves, specification_artifacts: specificationArtifacts,
    ...(specificationMoves.length ? { shared_specifications: specificationMoves } : {}),
    ...(verificationMoves.length ? { verifications: verificationMoves } : {}) };
  lifecycle.transitions.at(-1).report_sha256 = hash(json(report));
  outputs.set(lifecyclePath, Buffer.from(json(lifecycle)));
  for (const shared of sharedReports) {
    const target = targets.find(item => item.id === shared.contents.feature);
    target.lifecycle.transitions.at(-1).report_sha256 = hash(json(shared.contents));
    outputs.set(`${target.directory}/lifecycle.json`, Buffer.from(json(target.lifecycle)));
  }
  const affected = new Set([slug, ...targets.map(target => target.id)]);
  for (const record of require("./supersession").readSupersessions(root)) {
    const bindings = [record.previous, record.successor].filter(item => affected.has(item.feature));
    if (!bindings.length) continue;
    if (!require("./supersession").supersessionFor(root, record.previous.number)?.current) {
      throw new Error("Supersession evidence is stale; reconcile it before relocating cases.");
    }
    if (bindings.some(item => item.feature !== slug && !updatedSpecifications.get(item.feature)?.validated)) {
      throw new Error("Shared supersession evidence is not fully validated; reconcile it before relocating cases.");
    }
  }
  ensureDirectory(root, ".mcpee/reports/specification-moves");
  const created = [], replaced = [], removed = [];
  try {
    if (!lifecycleExists && fs.existsSync(projectPath(root, lifecyclePath))) {
      throw new Error(`Canonical state changed during case move: ${slug}`);
    }
    for (const [file, bytes] of originals) {
      if (!fs.readFileSync(projectPath(root, file)).equals(bytes)) throw new Error(`Canonical artifact changed during case move: ${file}`);
    }
    for (const [file, bytes] of outputs) {
      ensureDirectory(root, path.posix.dirname(file));
      if (!fs.existsSync(projectPath(root, file))) {
        fs.writeFileSync(projectPath(root, file), bytes, { flag: "wx" });
        created.push(file);
      } else if (!read(file).equals(bytes)) {
        if (!fs.readFileSync(projectPath(root, file)).equals(originals.get(file))) throw new Error(`Canonical artifact changed during case move: ${file}`);
        replace(root, file, bytes);
        replaced.push(file);
      }
    }
    fs.writeFileSync(projectPath(root, reportPath), json(report), { flag: "wx" });
    created.push(reportPath);
    for (const shared of sharedReports) {
      fs.writeFileSync(projectPath(root, shared.path), json(shared.contents), { flag: "wx" });
      created.push(shared.path);
    }
    for (const source of moves.keys()) {
      if (!fs.readFileSync(projectPath(root, source)).equals(originals.get(source))) throw new Error(`Canonical case changed during move: ${source}`);
      fs.unlinkSync(projectPath(root, source));
      removed.push(source);
    }
  } catch (error) {
    try {
      for (const file of removed.reverse()) fs.writeFileSync(projectPath(root, file), originals.get(file), { flag: "wx" });
      for (const file of replaced.reverse()) replace(root, file, originals.get(file));
      for (const file of created.reverse()) fs.unlinkSync(projectPath(root, file));
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Canonical case move failed and rollback was incomplete.");
    }
    throw error;
  }
  for (const state of ["proposed", "reviewed", "approved"]) {
    const relative = `${directory}/${state}`;
    if (![...moves.keys()].some(file => path.posix.dirname(file) === relative)) continue;
    const filename = projectPath(root, relative);
    if (fs.existsSync(filename) && fs.readdirSync(filename).length === 0) fs.rmdirSync(filename);
  }
  return { status: "moved", report: reportPath, moves: caseMoves.filter(item => item.from !== item.to) };
}

function promoteVerifiedFeature(root, slug) {
  const api = require("./lifecycle");
  let status = api.featureStatus(root, slug);
  if (status.pending_successor || status.proposal_lineage || !status.specification_approved || !status.implementation_verified || status.drift.length) {
    throw new Error("Feature promotion requires current explicit approval and valid implementation verification.");
  }
  const missing = status.case_reviews.filter(item => !item.proposal_number)
    .map(item => ({ feature: slug, case_id: item.id }));
  if (missing.length) {
    if (status.case_reviews.some(item => !item.proposal_number &&
        /^ESPEC\d+ - /.test(path.posix.basename(item.path)))) {
      throw new Error("An existing ESPEC case has no registered identity; preserve it and reconcile its identity before promotion.");
    }
    require("./proposal-identities").ensureIdentities(root, missing);
    status = api.featureStatus(root, slug);
  }
  if (status.case_reviews.some(item => !item.approved || !item.proposal_number ||
      !status.implementation.use_cases?.some(useCase => useCase.id === item.id))) {
    throw new Error("Feature promotion requires approved, numbered and verified coverage for every case.");
  }
  const selections = status.case_reviews.filter(item => !item.published)
    .map(item => ({ case_id: item.id, id: require("./proposal-identities").proposalId(item.proposal_number, "ESPEC") }));
  const movement = selections.length
    ? moveCanonicalCases(root, slug, selections, { verifiedFeaturePromotion: true })
    : { status: "unchanged", moves: [] };
  const finalStatus = api.featureStatus(root, slug);
  if (!finalStatus.specification_approved || !finalStatus.implementation_verified ||
      finalStatus.case_reviews.some(item => !item.published)) {
    throw new Error(`Feature promotion did not preserve verified approval for ${slug}; inspect the canonical move report.`);
  }
  return { ...movement, feature: slug };
}

module.exports = { moveCanonicalCases, promoteVerifiedFeature };
