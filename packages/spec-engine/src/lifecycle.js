"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { renameAtomicSync } = require("../../core/src/atomic-file");
const { projectPath, ensureDirectory } = require("./brownfield");
const { SPEC_ROOT, STATES, workspace, featureDirectories } = require("./storage");

const MARKER = "<!-- MCPEE specification workspace; generated navigation, not product approval -->";
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const stages = ["specification", "plan", "tasks"];
const files = { specification: "spec.md", plan: "plan.md", tasks: "tasks.md" };

function readJson(root, relative) {
  return JSON.parse(fs.readFileSync(projectPath(root, relative), "utf8"));
}

function readFeature(root, slug) {
  const directory = workspace(slug, root);
  const manifest = readJson(root, `${directory}/manifest.json`);
  const lineage = manifest.proposal_lineage;
  const atomic = lineage && lineage.feature !== slug && manifest.cases?.length === 1 &&
    directory === `${workspace(lineage.feature, root)}/.atomic/${slug}` &&
    manifest.cases[0].id === lineage.case_id && manifest.index === manifest.cases[0].path;
  if (manifest.generated_by !== "mcpee" || manifest.kind !== "atomic-functional-specifications" ||
      manifest.index !== `${directory}/spec.md` && !atomic || !Array.isArray(manifest.cases) || !manifest.cases.length ||
      !Array.isArray(manifest.sources) || !Array.isArray(manifest.coverage)) {
    throw new Error(`Invalid canonical specification manifest: ${directory}/manifest.json`);
  }
  const lifecyclePath = `${directory}/lifecycle.json`;
  const lifecycle = fs.existsSync(projectPath(root, lifecyclePath))
    ? readJson(root, lifecyclePath) : { generated_by: "mcpee", approvals: {} };
  if (lifecycle.generated_by !== "mcpee" || !lifecycle.approvals || typeof lifecycle.approvals !== "object") {
    throw new Error(`Invalid specification lifecycle: ${lifecyclePath}`);
  }
  if (atomic && JSON.stringify(lifecycle.proposal_lineage) !== JSON.stringify(lineage)) {
    throw new Error(`Invalid atomic specification lineage: ${slug}`);
  }
  if ((manifest.successor_of || lifecycle.successor_of) &&
      JSON.stringify(manifest.successor_of) !== JSON.stringify(lifecycle.successor_of)) {
    throw new Error(`Invalid successor lineage: ${slug}`);
  }
  if (lifecycle.bundle_state !== undefined && !STATES.includes(lifecycle.bundle_state)) {
    throw new Error(`Invalid specification bundle state: ${slug}`);
  }
  return { directory, manifest, lifecycle };
}

function replaceState(root, relative, value) {
  replaceFile(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

function replaceFile(root, relative, content) {
  const filename = projectPath(root, relative);
  const temporary = projectPath(root, `${relative}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { flag: "wx" });
    renameAtomicSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function persistDecisionRegister(root, directory, decisions) {
  const jsonPath = `${directory}/decisions.json`;
  const markdownPath = `${directory}/decisions.md`;
  const previousJson = fs.readFileSync(projectPath(root, jsonPath));
  const previousMarkdown = fs.readFileSync(projectPath(root, markdownPath));
  try {
    replaceState(root, jsonPath, decisions);
    replaceFile(root, markdownPath, renderDecisions(decisions));
  } catch (error) {
    try {
      replaceFile(root, jsonPath, previousJson);
      replaceFile(root, markdownPath, previousMarkdown);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        "Decision history update failed and rollback was incomplete; preserve both decision-register files for recovery.");
    }
    throw error;
  }
}

function migrateReviewHistory(root, slug) {
  const { directory, lifecycle } = readFeature(root, slug);
  const from = `${directory}/reviews`;
  const to = `${directory}/history`;
  const rename = fs.existsSync(projectPath(root, from));
  if (!rename && !fs.existsSync(projectPath(root, to))) return { status: "unchanged", path: to };
  const source = rename ? from : to;
  if (fs.lstatSync(projectPath(root, source)).isSymbolicLink() ||
      !fs.statSync(projectPath(root, source)).isDirectory()) {
    throw new Error(`Review history must be a real directory: ${source}`);
  }
  if (rename && fs.existsSync(projectPath(root, to))) throw new Error(`Review history migration conflicts with ${to}; no evidence was overwritten.`);
  const entries = fs.readdirSync(projectPath(root, source), { withFileTypes: true });
  if (entries.some(entry => !entry.isFile())) throw new Error(`Unsupported artifact in review history: ${from}`);
  const previous = structuredClone(lifecycle);
  let changed = false;
  const rebase = approval => {
    if (typeof approval?.snapshot !== "string") return;
    const parts = approval.snapshot.split("/");
    if (!["reviews", "history"].includes(parts.at(-2)) || parts.at(-3) !== slug) return;
    const target = `${to}/${parts.at(-1)}`;
    if (target === approval.snapshot) return;
    if (!entries.some(entry => entry.name === parts.at(-1))) {
      throw new Error(`Referenced review snapshot is missing: ${approval.snapshot}`);
    }
    approval.snapshot = target;
    changed = true;
  };
  for (const approval of Object.values(lifecycle.approvals)) rebase(approval);
  for (const approval of lifecycle.approval_history || []) rebase(approval);
  for (const approval of Object.values(lifecycle.case_approvals || {})) rebase(approval);
  for (const approval of lifecycle.case_approval_history || []) rebase(approval);
  if (!rename && !changed) return { status: "unchanged", path: to };
  const report = `.mcpee/reports/specification-history/${crypto.randomUUID()}.json`;
  const evidence = entries.map(entry => ({ name: entry.name,
    sha256: hash(fs.readFileSync(projectPath(root, `${source}/${entry.name}`))) }));
  ensureDirectory(root, ".mcpee/reports/specification-history");
  if (rename) fs.renameSync(projectPath(root, from), projectPath(root, to));
  try {
    replaceState(root, `${directory}/lifecycle.json`, lifecycle);
    replaceState(root, report, { generated_by: "mcpee", kind: "review-history-rename",
      feature: slug, from, to, at: new Date().toISOString(), files: evidence, authority_granted: false });
  } catch (error) {
    if (rename) fs.renameSync(projectPath(root, to), projectPath(root, from));
    replaceState(root, `${directory}/lifecycle.json`, previous);
    throw error;
  }
  return { status: rename ? "renamed-preserving-evidence" : "repaired-history-references", path: to, report };
}

function decisionDocument(document) {
  const questions = [
    ...document.open_questions.map((question) => ({ scope: "product", question })),
    ...document.use_cases.flatMap((useCase) => useCase.open_questions.map((question) => ({ scope: useCase.id, question }))),
  ];
  return questions.map((question, index) => ({ id: `Q-${String(index + 1).padStart(3, "0")}`, ...question, answer: null }));
}

function decisionResolved(decision) {
  if (decision.resolution !== undefined && !["resolved", "pending", "deferred"].includes(decision.resolution)) {
    throw new Error(`Invalid decision resolution: ${decision.id}`);
  }
  return Boolean(decision.answer) && !["pending", "deferred"].includes(decision.resolution);
}

function decisionAnswerDigest(decision) {
  return hash(JSON.stringify({
    id: decision.id, scope: decision.scope, question: decision.question,
    answer: decision.answer, resolution: decision.resolution ?? null,
  }));
}

function confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions) {
  const binding = lifecycle.decision_reconciliation;
  if (!binding) return new Set();
  if (typeof binding.revision !== "string" ||
      !/^\.mcpee\/reports\/specification-revisions\/[a-f0-9]{64}\.json$/.test(binding.revision) ||
      !Array.isArray(binding.ids) ||
      typeof binding.document_sha256 !== "string" ||
      typeof binding.decisions_sha256 !== "string" ||
      typeof binding.decisions_markdown_sha256 !== "string") {
    throw new Error("Invalid confirmed decision reconciliation evidence.");
  }
  if (manifest.document !== `${directory}/specification.json`) return new Set();
  const documentContent = fs.readFileSync(projectPath(root, manifest.document));
  const decisionContent = fs.readFileSync(projectPath(root, `${directory}/decisions.json`));
  const markdownContent = fs.readFileSync(projectPath(root, `${directory}/decisions.md`));
  const preservedRegister = decisions.some((_, index) => {
    const previous = decisions.slice(0, index);
    return hash(`${JSON.stringify(previous, null, 2)}\n`) === binding.decisions_sha256 &&
      hash(renderDecisions(previous)) === binding.decisions_markdown_sha256;
  });
  if (hash(documentContent) !== binding.document_sha256 || manifest.document_sha256 !== binding.document_sha256 ||
      (hash(decisionContent) !== binding.decisions_sha256 ||
      hash(markdownContent) !== binding.decisions_markdown_sha256) &&
      !(preservedRegister && markdownContent.toString("utf8") === renderDecisions(decisions))) return new Set();
  if (!(lifecycle.transitions || []).some(transition =>
    transition.reason === "specification-revised" && transition.revision === binding.revision)) return new Set();
  const archive = readJson(root, binding.revision);
  const archivedDirectory = archive.output_sha256?.find(item =>
    typeof item.path === "string" && item.path.endsWith(`/${path.posix.basename(directory)}/specification.json`))?.path
    ?.replace(/\/specification\.json$/, "");
  if (archive.generated_by !== "mcpee" || archive.kind !== "specification-revision" ||
      archive.feature !== path.posix.basename(directory) || archive.archive_path !== binding.revision ||
      !Array.isArray(archive.output_sha256) || !archivedDirectory ||
      !archive.output_sha256.some(item => item.path === `${archivedDirectory}/specification.json` && item.sha256 === binding.document_sha256) ||
      !archive.output_sha256.some(item => item.path === `${archivedDirectory}/decisions.json` && item.sha256 === binding.decisions_sha256) ||
      !archive.output_sha256.some(item => item.path === `${archivedDirectory}/decisions.md` && item.sha256 === binding.decisions_markdown_sha256)) {
    throw new Error("Confirmed decision reconciliation archive does not match the current specification.");
  }
  const document = JSON.parse(documentContent.toString("utf8"));
  if (!Array.isArray(document.decision_reconciliation) || !Array.isArray(document.use_cases)) {
    throw new Error("Invalid decision reconciliation in the current specification.");
  }
  const reconciled = new Set();
  for (const id of binding.ids) {
    const decision = decisions.find(item => item.id === id);
    const mappings = document.decision_reconciliation.filter(item => item.id === id);
    if (!decision || !decisionResolved(decision) || mappings.length !== 1 ||
        mappings[0].answer_sha256 !== decisionAnswerDigest(decision) ||
        !Array.isArray(mappings[0].targets) || !mappings[0].targets.length) continue;
    const valid = mappings[0].targets.every(target => {
      const useCase = document.use_cases.find(item => item.id === target.use_case_id);
      if (!useCase || !Array.isArray(useCase.preconditions) || !Array.isArray(useCase.main_flow) ||
          !Array.isArray(useCase.alternatives) || !Array.isArray(useCase.postconditions) ||
          !Array.isArray(useCase.rules) || !Array.isArray(useCase.acceptance_criteria)) return false;
      return [useCase.goal, useCase.trigger, ...useCase.preconditions, ...useCase.main_flow,
        ...useCase.alternatives, ...useCase.postconditions, ...useCase.rules,
        ...useCase.acceptance_criteria.flatMap(item => [item.given, item.when, item.then])]
        .includes(target.requirement);
    });
    if (valid) reconciled.add(id);
  }
  return reconciled;
}

function decisionBlocksApproval(decision) {
  return decision.historical_reason !== "reconciled-into-current-specification" &&
    decision.resolution !== "deferred" && !decisionResolved(decision);
}

function renderDecisions(decisions) {
  return [
    "<!-- MCPEE decision register; answers require an accountable owner -->",
    "# Decisions / Decisiones", "",
    "Resolve with `mcpee specs decide --slug <id> --id Q-001 --answer \"...\" --reviewer \"...\"`.",
    "Answers record owner decisions, not automatically verified facts.", "",
    ...(decisions.length ? decisions.flatMap((decision) => [
      `## ${decision.id} (${decision.scope})${decision.status === "historical"
        ? decision.historical_reason === "reconciled-into-current-specification"
          ? " - Reconciled into the current specification"
          : " - Historical, not mapped to a current question"
        : ""}`,
      "", decision.question, "",
      decision.status === "historical"
        ? decision.historical_reason === "reconciled-into-current-specification"
          ? `**Reconciled into the current specification${decision.reviewer ? ` (${decision.reviewer})` : ""}:** ${decision.answer}\n\n**Mapped requirements:**\n${(decision.reconciled_to || []).map(target =>
            `- ${target.use_case_id}: ${target.requirement}`).join("\n")}`
        : decisionResolved(decision)
          ? `**Historical answer preserved from a prior revision${decision.reviewer ? ` (${decision.reviewer})` : ""}:** ${decision.answer}`
          : `**Historical question not mapped to the current specification:** ${decision.answer || "No answer recorded."}`
        : decision.resolution === "deferred"
          ? `**Deferred to a later phase${decision.reviewer ? ` (${decision.reviewer})` : ""}:** ${decision.answer}`
        : decisionResolved(decision) ? `**Resolved by ${decision.reviewer}:** ${decision.answer}`
        : decision.answer ? `**OPEN / PENDIENTE (${decision.reviewer}):** ${decision.answer}` : "**OPEN / PENDIENTE**", "",
    ]) : ["No open questions were recorded. Validation is not proof of product acceptance.", ""]),
  ].join("\n");
}

function reviewPaths(root, slug, stage) {
  if (!stages.includes(stage)) throw new Error("Review stage must be specification, plan or tasks.");
  const { directory, manifest, lifecycle } = readFeature(root, slug);
  const paths = stage === "specification"
    ? [`${directory}/manifest.json`, manifest.index, ...manifest.cases.map((item) => item.path).filter(file => file !== manifest.index),
      `${directory}/decisions.json`, `${directory}/decisions.md`, ...(manifest.document ? [manifest.document] : [])]
    : [`${directory}/${files[stage]}`, ...(fs.existsSync(projectPath(root, `${directory}/${stage}.json`))
      ? [`${directory}/${stage}.json`] : [])];
  const external = new Set(manifest.cases.filter(item =>
    require("./storage").isOwnedNumberedCase(root, slug, item) ||
    validSharedCase(root, slug, directory, manifest, lifecycle, item))
    .map(item => item.path));
  if (paths.some((file) => !file.startsWith(`${directory}/`) && !external.has(file)) || new Set(paths).size !== paths.length) {
    throw new Error(`Invalid or duplicate specification artifact paths: ${slug}`);
  }
  return paths;
}

function validSharedCase(root, slug, directory, manifest, lifecycle, item) {
  if (item.path.startsWith(`${directory}/`)) return false;
  const lineage = lifecycle.proposal_lineage;
  if (!lineage || JSON.stringify(lineage) !== JSON.stringify(manifest.proposal_lineage) ||
      lineage.feature === slug || lineage.case_id !== item.id || manifest.cases.length !== 1) return false;
  const origin = readFeature(root, lineage.feature);
  return origin.manifest.cases.some(candidate => candidate.id === item.id && candidate.path === item.path) &&
    (item.path.startsWith(`${origin.directory}/`) ||
      require("./storage").isOwnedNumberedCase(root, lineage.feature, item));
}

function currentDigest(root, slug, stage) {
  return hash(JSON.stringify(reviewPaths(root, slug, stage).map((file) => [file, hash(fs.readFileSync(projectPath(root, file)))])));
}

function sourceDrift(root, manifest) {
  const changed = [];
  for (const source of manifest.sources) {
    for (const [file, digest] of [[source.path, source.sha256],
      ...(source.original_path ? [[source.original_path, source.original_sha256]] : [])]) {
      const filename = projectPath(root, file);
      if (!fs.existsSync(filename) || hash(fs.readFileSync(filename)) !== digest) changed.push(file);
    }
  }
  return changed;
}

function caseReviewDigestFrom(content, document, decisions, item, overviewHash = null) {
  const useCase = document ? document.use_cases?.find(candidate => candidate.id === item.id) : null;
  if (document && !useCase) throw new Error(`Structured specification is missing use case ${item.id}.`);
  const relevantDecisions = decisions.filter(decision => decision.scope === "product" || decision.scope === item.id);
  return hash(JSON.stringify({
    id: item.id,
    content: hash(content),
    use_case: useCase,
    context: document ? {
      title: document.title, summary: document.summary, scope: document.scope,
      non_goals: document.non_goals, actors: document.actors,
    } : { overview_sha256: overviewHash },
    decisions: relevantDecisions,
  }));
}

function featureStatus(root, slug, identities = require("./proposal-identities").identityIndex(root),
  { skipAtomicPublications = false, skipOriginPublication = false, ignoreSupersessions = false } = {}) {
  const { directory, manifest, lifecycle } = readFeature(root, slug);
  const predecessorArchive = lifecycle.successor_of && require("./archive").activeArchives(root)
    .find(item => item.slug === lifecycle.successor_of.feature && item.successor === slug);
  if (predecessorArchive && predecessorArchive.predecessor_sha256 !== lifecycle.successor_of.specification_sha256) {
    throw new Error(`Archived predecessor evidence changed for ${slug}.`);
  }
  const decisions = readJson(root, `${directory}/decisions.json`);
  if (!Array.isArray(decisions)) throw new Error(`Invalid decisions register: ${slug}`);
  const rawDrift = sourceDrift(root, manifest);
  const reviews = {};
  let previous = true;
  for (const stage of stages) {
    const stagePath = stage === "specification" ? manifest.index : `${directory}/${files[stage]}`;
    const present = fs.existsSync(projectPath(root, stagePath));
    const digest = present ? currentDigest(root, slug, stage) : null;
    const approval = lifecycle.approvals[stage];
    const approved = previous && Boolean(approval && approval.sha256 === digest &&
      (stage === "specification" || approval.specification_sha256 === reviews.specification.sha256) &&
      (stage !== "tasks" || approval.plan_sha256 === reviews.plan.sha256));
    reviews[stage] = { path: stagePath, present, sha256: digest, approved,
      validation: approved && approval.validation_source === "mcpee-automatic"
        ? "machine-validated" : approved ? "human-reviewed" : "pending" };
    previous = approved;
  }
  const pending = decisions.filter(decisionBlocksApproval).length;
  const confirmedReconciliations = confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions);
  const deferredDecisions = decisions.filter(decision =>
    decision.resolution === "deferred" &&
    decision.historical_reason !== "reconciled-into-current-specification").length;
  const pendingSuccessor = lifecycle.pending_successor;
  if (pendingSuccessor && (typeof pendingSuccessor.slug !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pendingSuccessor.slug) ||
      !/^[a-f0-9]{64}$/.test(pendingSuccessor.specification_sha256 || "") ||
      typeof pendingSuccessor.decision?.id !== "string" ||
      typeof pendingSuccessor.decision?.question !== "string" ||
      typeof pendingSuccessor.decision?.answer !== "string")) {
    throw new Error("Invalid pending successor evidence; preserve and reconcile it.");
  }
  let successorPublication;
  if (pendingSuccessor) {
    const successorDirectory = workspace(pendingSuccessor.slug, root);
    const hasDirectory = fs.existsSync(projectPath(root, successorDirectory));
    const complete = fs.existsSync(projectPath(root, `${successorDirectory}/manifest.json`)) &&
      fs.existsSync(projectPath(root, `${successorDirectory}/lifecycle.json`));
    if (complete) {
      const successor = readFeature(root, pendingSuccessor.slug);
      if (successor.lifecycle.successor_of?.feature !== slug ||
          successor.lifecycle.successor_of?.specification_sha256 !== pendingSuccessor.specification_sha256) {
        throw new Error("Pending successor points to an unrelated specification; preserve both bundles.");
      }
    }
    successorPublication = complete ? "created" : hasDirectory ? "incomplete" : "not-created";
  }
  const unreconciledDecisions = decisions.filter(decision =>
    decisionResolved(decision) &&
    !confirmedReconciliations.has(decision.id) &&
    (decision.status !== "historical" ||
      decision.historical_reason !== "reconciled-into-current-specification")).length + (pendingSuccessor ? 1 : 0);
  const deferred = manifest.coverage.filter((section) => section.status === "deferred").length;
  const blockedPhase = ["plan", "tasks"].find(stage => {
    if (reviews[stage].approved || !fs.existsSync(projectPath(root, `${directory}/${stage}.json`))) return false;
    const document = readJson(root, `${directory}/${stage}.json`);
    if (!Array.isArray(document.open_questions) || stage === "plan" && !Array.isArray(document.risks)) {
      throw new Error(`Invalid structured phase decision register: ${stage}`);
    }
    return document.open_questions.length || stage === "plan" && document.risks.some(risk => risk.requires_approval);
  });
  const explicitApproval = reviews.specification.approved &&
    lifecycle.approvals.specification.validation_source !== "mcpee-automatic";
  const reviewedDrift = require("./source-drift-review").reviewedSourceDrift(root, slug, rawDrift);
  const drift = rawDrift.filter(file => !reviewedDrift.some(review => review.path === file));
  const implementation = require("./verification").implementationStatus(root, directory, reviews, drift, reviewedDrift);
  const documentReviewCurrent = Boolean(lifecycle.document_review &&
    lifecycle.document_review.sha256 === reviews.specification.sha256 && !drift.length);
  const caseDocument = manifest.document ? readJson(root, manifest.document) : null;
  const caseOverviewHash = caseDocument ? null : hash(fs.readFileSync(projectPath(root, manifest.index)));
  const caseReviews = manifest.cases.map(item => {
    const sha256 = caseReviewDigestFrom(fs.readFileSync(projectPath(root, item.path)), caseDocument,
      decisions, item, caseOverviewHash);
    const review = lifecycle.case_reviews?.[item.id];
    const reviewed = Boolean(review && review.sha256 === sha256 && !drift.length || documentReviewCurrent);
    const approval = lifecycle.case_approvals?.[item.id];
    const caseApproved = Boolean(approval && approval.sha256 === sha256 && !drift.length);
    const identity = lifecycle.proposal_lineage?.case_id === item.id
      ? identities.get(`${lifecycle.proposal_lineage.feature}\0${item.id}`)
      : identities.get(`${slug}\0${item.id}`);
    const number = lifecycle.proposal_lineage?.case_id === item.id
      ? lifecycle.proposal_lineage.number : identity?.number;
    const publication = lifecycle.case_publications?.[item.id];
    const expectedId = number ? require("./proposal-identities").proposalId(number, "ESPEC") : null;
    const isPublishedPath = expectedId && path.posix.basename(item.path).startsWith(`${expectedId} - `);
    let published = Boolean(explicitApproval && implementation.established && isPublishedPath &&
      implementation.use_cases?.some(useCase => useCase.id === item.id));
    let legacyPublishedCase;
    if (publication) {
      if (typeof publication.feature !== "string" || !/^[a-f0-9]{64}$/.test(publication.specification_sha256) ||
          !/^[a-f0-9]{64}$/.test(publication.case_sha256) || publication.feature === slug) {
        throw new Error(`Invalid atomic specification publication for ${slug}/${item.id}.`);
      }
      const target = readFeature(root, publication.feature);
      const targetCase = target.manifest.cases.find(candidate => candidate.id === item.id);
      if (targetCase && targetCase.path !== item.path) legacyPublishedCase = targetCase.path;
      const targetDigest = currentDigest(root, publication.feature, "specification");
      if (!skipAtomicPublications) {
        const targetStatus = featureStatus(root, publication.feature, identities, { skipOriginPublication: true, ignoreSupersessions });
        published ||= Boolean(approval?.sha256 === sha256 && publication.case_sha256 === sha256 &&
          (targetStatus.authoritative || targetStatus.superseded) && isPublishedPath &&
          target.lifecycle.proposal_lineage?.feature === slug &&
          target.lifecycle.proposal_lineage?.case_id === item.id &&
          target.lifecycle.approvals.specification?.validation_source !== "mcpee-automatic" &&
          target.lifecycle.approvals.specification?.sha256 === targetDigest &&
          targetDigest === publication.specification_sha256);
      }
    }
    if (!published && !skipOriginPublication && lifecycle.proposal_lineage?.case_id === item.id &&
        explicitApproval && isPublishedPath) {
      const origin = featureStatus(root, lifecycle.proposal_lineage.feature, identities, { skipAtomicPublications: true, ignoreSupersessions });
      const originCase = origin.case_reviews.find(candidate => candidate.id === item.id);
      published = Boolean(originCase?.published && originCase.path === item.path &&
        originCase.publication?.feature === slug &&
        originCase.publication.case_sha256 === originCase.sha256 &&
        originCase.publication.specification_sha256 === reviews.specification.sha256);
    }
    const proposal = number ? require("./proposal-identities").proposalId(number,
      published ? "ESPEC" : explicitApproval || caseApproved ? "A" : reviewed ? "R" : "P") : null;
    return {
      id: item.id, name: item.title || item.goal, path: item.path, sha256,
      proposal_id: proposal, proposal_number: number ?? null, reviewed, approved: explicitApproval || caseApproved || published, published,
      ...(review ? { review } : {}),
      ...(approval ? { approval } : {}),
      ...(publication ? { publication } : {}),
      ...(legacyPublishedCase ? { legacy_published_case_path: legacyPublishedCase } : {}),
      ...(identity?.view ? { view: {
        ...identity.view, current: identity.view.id === proposal &&
          identity.view.case_sha256 === (lifecycle.proposal_lineage?.case_id === item.id
            ? lifecycle.proposal_lineage.case_sha256 : sha256) &&
          fs.existsSync(projectPath(root, identity.view.path)) &&
          hash(fs.readFileSync(projectPath(root, identity.view.path))) === identity.view.sha256,
      } } : {}),
    };
  });
  const next = drift.length ? "synchronize-and-review-source-drift"
    : pending ? "clarify"
    : pendingSuccessor ? (successorPublication === "created" ? "review-proposed-successor" : "resume-successor-creation")
    : unreconciledDecisions ? "reconcile-decisions"
    : !reviews.specification.approved ? (deferred ? "clarify" : "review-specification")
    : blockedPhase ? "clarify-phase"
    : !reviews.plan.approved ? (reviews.plan.present ? "review-plan" : "author-plan")
    : !explicitApproval ? "approve-specification"
    : !reviews.tasks.approved ? (reviews.tasks.present ? "review-tasks" : "author-tasks")
    : implementation.verified ? "review-product-acceptance" : "implement-and-verify";
  if (!ignoreSupersessions) {
    for (const item of caseReviews) {
      const supersession = require("./supersession").supersessionFor(root, item.proposal_number);
      if (supersession) item.superseded = supersession;
    }
  }
  for (const item of caseReviews) item.authoritative = Boolean(item.published && !item.superseded);
  const supersededCases = caseReviews.filter(item => item.superseded);
  const superseded = supersededCases.length === caseReviews.length && caseReviews.length === 1
    ? supersededCases[0].superseded : null;
  const fullySuperseded = supersededCases.length === caseReviews.length && caseReviews.length > 0;
  const authoritative = Boolean(explicitApproval && implementation.established && !supersededCases.length);
  return {
    id: slug, path: manifest.index, status: fullySuperseded ? "historical" : reviews.tasks.approved && explicitApproval ? "ready-for-implementation" : "draft",
    next: supersededCases.some(item => !item.superseded.current) ? "review-supersession-evidence"
      : fullySuperseded ? "use-successor" : supersededCases.length ? "use-current-cases" : next,
    pending_decisions: pending, unreconciled_decisions: unreconciledDecisions,
    ...(pendingSuccessor ? { pending_successor: { ...pendingSuccessor, publication: successorPublication } } : {}),
    deferred_decisions: deferredDecisions,
    deferred_sections: deferred, drift, reviews, case_reviews: caseReviews,
    document_review: lifecycle.document_review ? {
      ...lifecycle.document_review,
      current: documentReviewCurrent,
    } : null,
    ...(reviewedDrift.length ? { reviewed_source_drift: reviewedDrift } : {}),
    advancement: lifecycle.advancement || "manual",
    ...(blockedPhase ? { blocked_phase: blockedPhase } : {}),
    implementation_verified: implementation.verified, implementation,
    document_state: directory.includes("/.atomic/") ? (explicitApproval ? "approved" : "proposed")
      : lifecycle.bundle_state || (directory.startsWith(`${SPEC_ROOT}/`) ? directory.split("/")[2] : "legacy"),
    authoritative,
    ...(superseded ? { superseded } : {}),
    ...(fullySuperseded ? { fully_superseded: true } : {}),
    ...(supersededCases.length ? { superseded_cases: supersededCases.map(item => item.id) } : {}),
    authority_basis: authoritative ? "approved-and-verified-implementation" : null,
    specification_approved: Boolean(explicitApproval),
    document_approval: explicitApproval ? lifecycle.approvals.specification : null,
    ...(lifecycle.proposal_lineage ? { proposal_lineage: lifecycle.proposal_lineage } : {}),
    ...(lifecycle.successor_of ? { successor_of: lifecycle.successor_of } : {}),
    ...(predecessorArchive ? { predecessor_archive: `${predecessorArchive.base}/README.md` } : {}),
    transitions: (lifecycle.transitions || []).filter(transition => transition.reason !== "canonical-case-move"),
  };
}

function listFeatures(root) {
  const identities = require("./proposal-identities").identityIndex(root);
  return featureDirectories(root)
    .filter(({ directory }) => !directory.startsWith(`${SPEC_ROOT}/approved/`) ||
      !fs.existsSync(projectPath(root, `${directory}/evidence.json`)))
    .map(({ slug, directory }) => {
      workspace(slug, root);
      if (fs.existsSync(projectPath(root, `${directory}/manifest.json`))) return featureStatus(root, slug, identities);
      return manualDraftStatus(root, slug, directory);
    }).sort((a, b) => a.id.localeCompare(b.id));
}

function manualDraftStatus(root, slug, directory) {
  return {
    id: slug, path: `${directory}/spec.md`, status: "unvalidated-manual-draft",
    document_state: directory.startsWith(`${SPEC_ROOT}/`) ? directory.split("/")[2] : "legacy",
    authoritative: false,
    next: "author-and-review-functional-specification", pending_decisions: null,
    unreconciled_decisions: null, drift: [],
    reviews: Object.fromEntries(stages.map((stage) => [stage, {
      path: `${directory}/${files[stage]}`,
      present: fs.existsSync(projectPath(root, `${directory}/${files[stage]}`)), approved: false,
    }])),
  };
}

function singleFeatureStatus(root, slug) {
  const directory = workspace(slug, root);
  if ((directory.startsWith(`${SPEC_ROOT}/approved/`) &&
      fs.existsSync(projectPath(root, `${directory}/evidence.json`))) ||
      fs.existsSync(projectPath(root, `${directory}/manifest.json`)) ||
      !fs.existsSync(projectPath(root, `${directory}/spec.md`))) return featureStatus(root, slug);
  return manualDraftStatus(root, slug, directory);
}

function canonicalArtifacts(root) {
  const artifacts = listFeatures(root).filter((feature) => feature.status !== "unvalidated-manual-draft")
    .flatMap((feature) => {
      const { directory, manifest, lifecycle } = readFeature(root, feature.id);
      const artifacts = [
        manifest.index, ...manifest.cases.map((item) => item.path),
        `${directory}/manifest.json`, `${directory}/decisions.json`, `${directory}/decisions.md`,
        ...["specification.json", "plan.md", "plan.json", "tasks.md", "tasks.json", "verification.json"]
          .map((file) => `${directory}/${file}`)
          .filter((file) => fs.existsSync(projectPath(root, file))),
      ];
      return [...new Set(artifacts)].map((file) => {
        if (!file.startsWith(`${directory}/`) && !manifest.cases.some(item =>
          item.path === file && (require("./storage").isOwnedNumberedCase(root, feature.id, item) ||
            validSharedCase(root, feature.id, directory, manifest, lifecycle, item)))) {
          throw new Error(`Canonical artifact escapes its feature: ${file}`);
        }
        const caseStatus = feature.case_reviews.find(item => item.path === file);
        const authority = caseStatus?.superseded || feature.fully_superseded ? "historical-specification"
          : caseStatus?.authoritative || feature.authoritative ? "approved-specification"
            : feature.superseded_cases?.length ? "mixed-specification" : "draft-specification";
        return { path: file, sha256: hash(fs.readFileSync(projectPath(root, file))),
          feature: feature.id, authority,
          feature_status: feature.status, document_state: feature.document_state };
      });
    });
  const byPath = new Map();
  for (const artifact of artifacts) {
    const previous = byPath.get(artifact.path);
    if (!previous || artifact.authority === "approved-specification") byPath.set(artifact.path, artifact);
  }
  return [...byPath.values()];
}

function advanceValidatedStages(root, slug, { through = "tasks" } = {}) {
  return advanceValidatedStagesInternal(root, slug, { through }).status;
}

function advanceValidatedStagesInternal(root, slug, { through = "tasks", previousStatus } = {}) {
  if (!stages.includes(through)) throw new Error("Validation endpoint must be specification, plan or tasks.");
  const { lifecycle } = readFeature(root, slug);
  if (lifecycle.advancement !== "validated") return { status: featureStatus(root, slug), refreshed: false };
  let status = featureStatus(root, slug);
  if (status.drift.length || status.pending_decisions || status.unreconciled_decisions ||
      status.deferred_sections) return { status, refreshed: false };
  let needsRefresh = false;
  let failure;
  try {
    for (const stage of stages.slice(0, stages.indexOf(through) + 1)) {
      const { directory, manifest } = readFeature(root, slug);
      if (status.reviews[stage].approved) continue;
      if (lifecycle.review_required?.[stage]) break;
      if (stage === "tasks" && !status.specification_approved) break;
      if (!status.reviews[stage].present) break;
      if (stage === "specification") {
        if (manifest.document !== `${directory}/specification.json` ||
            hash(fs.readFileSync(projectPath(root, manifest.index))) !== manifest.index_sha256 ||
            hash(fs.readFileSync(projectPath(root, manifest.document))) !== manifest.document_sha256 ||
            manifest.cases.some(item => hash(fs.readFileSync(projectPath(root, item.path))) !== item.sha256)) {
          throw new Error("Canonical specification changed after structural validation; reconcile the revision instead of silently reauthorizing it.");
        }
        const { prepareRecordedFunctionalSources, validateFunctionalSpec } = require("./functional");
        validateFunctionalSpec(root, fs.readFileSync(projectPath(root, manifest.document), "utf8"),
          prepareRecordedFunctionalSources(root, manifest.sources),
          { allowContextCoverage: Boolean(lifecycle.proposal_lineage) });
        const decisions = readJson(root, `${directory}/decisions.json`);
        if (fs.readFileSync(projectPath(root, `${directory}/decisions.md`), "utf8") !== renderDecisions(decisions)) {
          throw new Error("Decision JSON and Markdown disagree; reconcile owner edits before advancement.");
        }
      } else {
        const phasePath = `${directory}/${stage}.json`;
        if (!fs.existsSync(projectPath(root, phasePath))) break;
        const { validatePhase, phaseMarkdownMatches } = require("./phases");
        const document = validatePhase(root, slug, stage, fs.readFileSync(projectPath(root, phasePath), "utf8"));
        if (!phaseMarkdownMatches(stage, document, fs.readFileSync(projectPath(root, `${directory}/${stage}.md`), "utf8"), manifest.cases, directory)) {
          throw new Error(`${stage} JSON and Markdown disagree; preserve and reconcile the edited artifact.`);
        }
        if (document.open_questions.length || stage === "plan" && document.risks.some(risk => risk.requires_approval)) {
          status = { ...status, next: "clarify-phase", blocked_phase: stage,
            phase_decisions: document.open_questions,
            risky_decisions: stage === "plan" ? document.risks.filter(risk => risk.requires_approval) : [] };
          break;
        }
      }
      needsRefresh = true;
      status = approveStageInternal(root, { slug, stage, reviewer: "MCPEE automated validation",
        confirmSha256: status.reviews[stage].sha256 }, { validationSource: "mcpee-automatic", deferRetrieval: true });
    }
  } catch (error) {
    failure = error;
  }
  if (needsRefresh) {
    try {
      refreshCanonicalRetrieval(root, {
        refreshNavigation: !previousStatus || !navigationUnchanged(root, previousStatus, status),
      });
    } catch (error) {
      if (failure) throw new AggregateError([failure, error],
        `${failure.message}; canonical retrieval refresh also failed: ${error.message}`);
      throw error;
    }
  }
  if (failure) throw failure;
  return { status, refreshed: needsRefresh };
}

function approveStage(root, { slug, stage = "specification", reviewer, confirmSha256 }, { validationSource = "human-review", approvalReport } = {}) {
  return approveStageInternal(root, { slug, stage, reviewer, confirmSha256 }, { validationSource, approvalReport });
}

function approveStageInternal(root, { slug, stage = "specification", reviewer, confirmSha256 },
  { validationSource = "human-review", approvalReport, approvalReason, deferRetrieval = false } = {}) {
  if (typeof reviewer !== "string" || !reviewer.trim() || /[\r\n]/.test(reviewer) || reviewer.length > 160) {
    throw new Error("An accountable --reviewer is required.");
  }
  const status = featureStatus(root, slug);
  if (!stages.includes(stage)) throw new Error("Review stage must be specification, plan or tasks.");
  if (status.drift.length) throw new Error(`Source drift blocks approval: ${status.drift.join(", ")}`);
  if (status.pending_decisions || status.unreconciled_decisions || status.deferred_sections) {
    if (status.unreconciled_decisions) {
      throw new Error("Reconcile resolved decisions in the functional specification before review or approval.");
    }
    throw new Error("Resolve open decisions and deferred requirements before approval; out-of-scope sections remain explicitly documented.");
  }
  const previous = stages[stages.indexOf(stage) - 1];
  if (previous && !status.reviews[previous].approved) throw new Error(`Approve ${previous} before ${stage}.`);
  const digest = currentDigest(root, slug, stage);
  if (confirmSha256 !== digest) throw new Error(`Review digest does not match ${stage}. Current SHA-256: ${digest}`);
  if (stage === "tasks" && !status.specification_approved) {
    throw new Error("Explicit specification approval is required before tasks; structural validation is not owner approval.");
  }
  if (stage !== "specification") {
    const structuredPath = `${workspace(slug, root)}/${stage}.json`;
    if (fs.existsSync(projectPath(root, structuredPath))) {
      const { validatePhase, phaseMarkdownMatches } = require("./phases");
      const document = validatePhase(root, slug, stage, fs.readFileSync(projectPath(root, structuredPath), "utf8"));
      if (document.open_questions.length) throw new Error(`Resolve open ${stage} questions in the canonical artifact pair before approval.`);
      if (!phaseMarkdownMatches(stage, document, fs.readFileSync(projectPath(root, status.reviews[stage].path), "utf8"), readFeature(root, slug).manifest.cases, path.posix.dirname(structuredPath))) {
        throw new Error(`${stage} JSON and Markdown disagree; reconcile the canonical pair before review.`);
      }
    } else if (status.advancement === "validated") {
      throw new Error(`Automatic workspaces require structured ${stage}.json; an empty or manual template cannot bypass phase validation.`);
    }
    const content = fs.readFileSync(projectPath(root, status.reviews[stage].path), "utf8");
    const specificationLink = path.posix.relative(workspace(slug, root), status.reviews.specification.path)
      .split("/").map(encodeURIComponent).join("/");
    if (content.trim().length < 80 || /<[^>]+>|\b(?:TODO|TBD|placeholder)\b/.test(content) ||
        !content.includes(specificationLink) || !/UC-\d{3}/.test(content) ||
        (stage === "tasks" && (!content.includes("plan.md") || !/- \[[ x]\]/.test(content)))) {
      throw new Error(`${stage} needs substantive, source-linked content and use-case references, without placeholders; tasks also require plan.md and checkable work items.`);
    }
  }
  migrateReviewHistory(root, slug);
  const { directory, lifecycle } = readFeature(root, slug);
  const previousLifecycle = structuredClone(lifecycle);
  if (validationSource !== "mcpee-automatic" && lifecycle.review_required?.[stage]) {
    delete lifecycle.review_required[stage];
  }
  const approval = {
    reviewer: reviewer.trim(), sha256: digest, approved_at: new Date().toISOString(),
    validation_source: validationSource,
    ...(approvalReport ? { instruction_report: approvalReport } : {}),
    ...(approvalReason ? { instruction: approvalReason } : {}),
    ...(stage !== "specification" ? { specification_sha256: status.reviews.specification.sha256 } : {}),
    ...(stage === "tasks" ? { plan_sha256: status.reviews.plan.sha256 } : {}),
  };
  const snapshot = {
    generated_by: "mcpee", stage, ...approval,
    artifacts: reviewPaths(root, slug, stage).map((file) => ({ path: file, content: fs.readFileSync(projectPath(root, file), "utf8") })),
  };
  if (hash(JSON.stringify(snapshot.artifacts.map((file) => [file.path, hash(file.content)]))) !== digest) {
    throw new Error("Review artifacts changed during approval; review them again before approving.");
  }
  ensureDirectory(root, `${directory}/history`);
  const snapshotPath = `${directory}/history/${stage}-${crypto.randomUUID()}.json`;
  fs.writeFileSync(projectPath(root, snapshotPath), `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx" });
  if (lifecycle.approvals[stage]) {
    lifecycle.approval_history = [...(lifecycle.approval_history || []), { stage, ...lifecycle.approvals[stage] }];
  }
  lifecycle.approvals[stage] = { ...approval, snapshot: snapshotPath };
  try {
    replaceState(root, `${directory}/lifecycle.json`, lifecycle);
  } catch (error) {
    fs.unlinkSync(projectPath(root, snapshotPath));
    throw error;
  }
  let updated;
  try {
    const current = featureStatus(root, slug);
    updated = require("./relocation").relocateFeature(root, slug,
      stage === "specification" && validationSource !== "mcpee-automatic" ? "approved"
        : current.authoritative ? "approved" : STATES.includes(current.document_state) ? current.document_state : "proposed");
  } catch (error) {
    try {
      if (!fs.existsSync(projectPath(root, `${directory}/manifest.json`))) {
        throw new Error("The original specification bundle is missing; inspect the current bundle and relocation report before retrying.");
      }
      replaceState(root, `${directory}/lifecycle.json`, previousLifecycle);
      fs.unlinkSync(projectPath(root, snapshotPath));
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError],
        `Approval failed and its previous state could not be restored: ${error.message}; ${rollbackError.message}`);
    }
    throw error;
  }
  if (!deferRetrieval) refreshCanonicalRetrieval(root);
  return updated;
}

function approvePhase(root, { slug, stage, reviewer, confirmSha256, reason }) {
  if (!["plan", "tasks"].includes(stage) || typeof reason !== "string" ||
      !reason.trim() || reason.length > 4000) {
    throw new Error("Phase approval requires plan or tasks and the explicit owner approval instruction.");
  }
  return withProjectAdmission(root, "phase approval", "phase-approval", () =>
    approveStageInternal(root, { slug, stage, reviewer, confirmSha256 }, { approvalReason: reason.trim() }));
}

function withProjectAdmission(root, label, kind, action) {
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`MCPEE run admission is busy; retry ${label} after the current operation finishes.`);
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = readJson(root, `.mcpee/state/runs/${filename}`);
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`${label} cannot run during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    return action();
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function refreshUserNavigation(root) {
  return withProjectAdmission(root, "navigation refresh", "navigation-refresh",
    () => refreshWorkspaceIndex(root, { synchronizeCases: false }));
}

function refreshCanonicalRetrieval(root, { refreshNavigation = true } = {}) {
  try {
    if (refreshNavigation) refreshWorkspaceIndex(root);
    const indexing = require("../../source-engine/src/sync").syncProject(root, {
      generateDocumentation: false, discoverSpecifications: false, tools: [],
      updateGraphify: false, renderCatalog: false,
    });
    if (indexing.counts.failed) throw new Error(`${indexing.counts.failed} sources failed indexing.`);
  } catch (error) {
    throw new Error(`Specification changes may have persisted, but canonical retrieval refresh failed: ${error.message}. Run mcpee sync and inspect its errors before relying on indexed knowledge.`, { cause: error });
  }
}

function approveSpecifications(root, { specifications, reviewer, reason }) {
  if (!Array.isArray(specifications) || !specifications.length || specifications.length > 5000 ||
      specifications.some(item => !item || typeof item.slug !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(specifications.map(item => item.slug)).size !== specifications.length) {
    throw new Error("Approval requires a nonempty, unique list of feature slugs and exact current SHA-256 digests.");
  }
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
    throw new Error("Batch approval requires an accountable reviewer and the explicit user approval instruction.");
  }
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("MCPEE run admission is busy; retry specification approval after the current operation finishes.");
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind: "specification-approval" }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = readJson(root, `.mcpee/state/runs/${filename}`);
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Specification approval cannot relocate files during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    for (const item of specifications) {
      const status = featureStatus(root, item.slug);
      if (status.drift.length || status.pending_decisions || status.unreconciled_decisions || status.deferred_sections ||
          status.reviews.specification.sha256 !== item.sha256) {
        throw new Error(`Specification ${item.slug} changed or has unresolved requirements; no batch approval was started.`);
      }
    }
    const report = `.mcpee/reports/specification-approvals/${crypto.randomUUID()}.json`;
    ensureDirectory(root, ".mcpee/reports/specification-approvals");
    const record = { generated_by: "mcpee", kind: "explicit-specification-approval", reviewer: reviewer.trim(),
      reason: reason.trim(), requested_at: new Date().toISOString(), specifications, results: [], status: "running" };
    replaceState(root, report, record);
    let needsRefresh = false;
    let refreshAttempted = false;
    try {
      for (const item of specifications) {
        needsRefresh = true;
        const approved = approveStageInternal(root, { slug: item.slug, reviewer, confirmSha256: item.sha256 },
          { approvalReport: report, deferRetrieval: true });
        record.results.push({ slug: item.slug, sha256: approved.reviews.specification.sha256, document_state: approved.document_state });
        replaceState(root, report, record);
      }
      refreshAttempted = true;
      refreshCanonicalRetrieval(root);
      needsRefresh = false;
      record.status = "completed";
    } catch (caught) {
      let error = caught;
      if (needsRefresh && !refreshAttempted) {
        try {
          refreshCanonicalRetrieval(root);
        } catch (refreshError) {
          error = new AggregateError([caught, refreshError],
            `${caught.message}; canonical retrieval refresh also failed: ${refreshError.message}`);
        }
      }
      record.status = "failed";
      record.error = error.message;
      throw new Error(`Specification approval failed; completed approvals and diagnostics are recorded at ${report}. ${error.message}`, { cause: error });
    } finally {
      record.completed_at = new Date().toISOString();
      replaceState(root, report, record);
    }
    require("../../core/src/telemetry").recordEvent(root, { event_name: "specification.approval.completed",
      attributes: { report, reviewer: record.reviewer, count: record.results.length } });
    return { ...record, report };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function reviewSpecification(root, { slug, reviewer, confirmSha256, caseIds }) {
  return reviewSpecificationInternal(root, { slug, reviewer, confirmSha256, caseIds }, false);
}

function reviewSpecificationInternal(root, { slug, reviewer, confirmSha256, caseIds }, deferRetrieval) {
  const status = featureStatus(root, slug);
  if (typeof reviewer !== "string" || !reviewer.trim() || /[\r\n]/.test(reviewer) || reviewer.length > 160) {
    throw new Error("An accountable reviewer is required.");
  }
  if (status.drift.length || confirmSha256 !== status.reviews.specification.sha256) {
    throw new Error("Review requires the exact current specification digest and unchanged sources.");
  }
  if (caseIds !== undefined && (!Array.isArray(caseIds) || !caseIds.length ||
      new Set(caseIds).size !== caseIds.length ||
      caseIds.some(id => !status.case_reviews.some(item => item.id === id)))) {
    throw new Error("Review requires a nonempty selection of unique, existing case IDs.");
  }
  const { directory, lifecycle } = readFeature(root, slug);
  const reviewedAt = new Date().toISOString();
  const selected = caseIds === undefined ? status.case_reviews : status.case_reviews.filter(item => caseIds.includes(item.id));
  lifecycle.case_reviews ||= {};
  for (const item of selected) {
    const previous = lifecycle.case_reviews[item.id];
    if (previous) lifecycle.case_review_history = [...(lifecycle.case_review_history || []), { id: item.id, ...previous }];
    lifecycle.case_reviews[item.id] = { reviewer: reviewer.trim(), sha256: item.sha256, reviewed_at: reviewedAt };
  }
  if (caseIds === undefined) {
    if (lifecycle.document_review) lifecycle.document_review_history = [...(lifecycle.document_review_history || []), lifecycle.document_review];
    lifecycle.document_review = { reviewer: reviewer.trim(), sha256: confirmSha256, reviewed_at: reviewedAt };
  }
  replaceState(root, `${directory}/lifecycle.json`, lifecycle);
  const result = caseIds === undefined
    ? require("./relocation").relocateFeature(root, slug, status.specification_approved ? "approved" : "reviewed")
    : featureStatus(root, slug);
  if (!deferRetrieval) {
    refreshCanonicalRetrieval(root);
    return featureStatus(root, slug);
  }
  return result;
}

function reviewSpecifications(root, { specifications, reviewer }) {
  if (!Array.isArray(specifications) || !specifications.length || specifications.length > 5000 ||
      specifications.some(item => !item || typeof item.slug !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(specifications.map(item => item.slug)).size !== specifications.length) {
    throw new Error("Review requires a nonempty, unique list of features and exact current specification digests.");
  }
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer)) {
    throw new Error("An accountable reviewer is required.");
  }
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("MCPEE run admission is busy; retry specification review after the current operation finishes.");
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind: "specification-review" }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = readJson(root, `.mcpee/state/runs/${filename}`);
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Specification review cannot relocate files during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    for (const item of specifications) {
      const status = featureStatus(root, item.slug);
      if (status.drift.length || status.reviews.specification.sha256 !== item.sha256 ||
          item.case_ids !== undefined && (!Array.isArray(item.case_ids) || !item.case_ids.length ||
            new Set(item.case_ids).size !== item.case_ids.length ||
            item.case_ids.some(id => !status.case_reviews.some(review => review.id === id))) ||
          item.expected_proposals?.some(expected => !status.case_reviews.some(review =>
            review.id === expected.case_id && review.proposal_id === expected.id && review.sha256 === expected.sha256))) {
        throw new Error(`Specification ${item.slug} changed or has an invalid case selection; no batch review was started.`);
      }
    }
    const results = [];
    try {
      for (const item of specifications) {
        results.push(reviewSpecificationInternal(root, {
          slug: item.slug, reviewer, confirmSha256: item.sha256, caseIds: item.case_ids,
        }, true));
      }
    } catch (error) {
      if (results.length) {
        try { refreshCanonicalRetrieval(root); }
        catch (refreshError) {
          throw new AggregateError([error, refreshError], `Batch review stopped after ${results.length} features; retrieval refresh also failed.`);
        }
      }
      throw new Error(`Batch review stopped after ${results.length} features; earlier reviews may have persisted: ${error.message}`, { cause: error });
    }
    refreshCanonicalRetrieval(root);
    return { status: "completed", results: specifications.map(item => featureStatus(root, item.slug)) };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function approveCases(root, { selections, reviewer, reason }) {
  if (!Array.isArray(selections) || !selections.length || selections.length > 5000 ||
      selections.some(item => !item || typeof item.slug !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.sha256) || !Array.isArray(item.case_ids) ||
        !item.case_ids.length || new Set(item.case_ids).size !== item.case_ids.length) ||
      new Set(selections.map(item => item.slug)).size !== selections.length) {
    throw new Error("Case approval requires unique features, exact digests and nonempty unique case selections.");
  }
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
    throw new Error("Case approval requires an accountable reviewer and an explicit approval instruction.");
  }
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try { descriptor = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("MCPEE run admission is busy; retry case approval after the current operation finishes.");
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind: "case-approval" }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = readJson(root, `.mcpee/state/runs/${filename}`);
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Case approval cannot run during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    const prepared = selections.map(selection => {
      const status = featureStatus(root, selection.slug);
      const { directory, manifest, lifecycle } = readFeature(root, selection.slug);
      const decisions = readJson(root, `${directory}/decisions.json`);
      const reconciled = confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions);
      const selected = selection.case_ids.map(id => status.case_reviews.find(item => item.id === id));
      if (status.pending_successor) {
        throw new Error(`Feature ${selection.slug} has a pending successor; review that proposal before approving further cases.`);
      }
      if (status.drift.length || status.reviews.specification.sha256 !== selection.sha256 ||
          selected.some(item => !item || !item.reviewed || !item.proposal_number) ||
          selection.expected_proposals?.some(expected => !status.case_reviews.some(review =>
            review.id === expected.case_id && review.proposal_id === expected.id && review.sha256 === expected.sha256))) {
        throw new Error(`Feature ${selection.slug} changed or has unreviewed, unnumbered or invalid cases; no batch approval was started.`);
      }
      if (manifest.document &&
          (hash(fs.readFileSync(projectPath(root, manifest.document))) !== manifest.document_sha256 ||
           hash(fs.readFileSync(projectPath(root, manifest.index))) !== manifest.index_sha256 ||
           selected.some(item => hash(fs.readFileSync(projectPath(root, item.path))) !==
             manifest.cases.find(candidate => candidate.id === item.id).sha256))) {
        throw new Error(`Feature ${selection.slug} has unvalidated edits; reconcile them before case approval.`);
      }
      for (const item of selected) {
        const deferred = manifest.coverage.filter(section => section.status === "deferred" &&
          (!Array.isArray(section.use_cases) || !section.use_cases.length || section.use_cases.includes(item.id)));
        if (deferred.length) throw new Error(`Case ${item.id} has deferred source sections; no batch approval was started.`);
        const blocking = decisions.filter(decision => decision.scope === "product" || decision.scope === item.id)
          .filter(decision => decisionBlocksApproval(decision) ||
            decisionResolved(decision) && decision.historical_reason !== "reconciled-into-current-specification" &&
            !reconciled.has(decision.id));
        if (blocking.length) throw new Error(`Case ${item.id} has unresolved or unreconciled decisions (${blocking.map(item => item.id).join(", ")}); no batch approval was started.`);
      }
      return { selection, status, directory, manifest, lifecycle, decisions, selected };
    });
    const results = [];
    try {
      for (const item of prepared) {
        if (currentDigest(root, item.selection.slug, "specification") !== item.selection.sha256) {
          throw new Error(`Feature ${item.selection.slug} changed after approval preflight.`);
        }
        const document = item.manifest.document ? readJson(root, item.manifest.document) : null;
        const created = [];
        item.lifecycle.case_approvals ||= {};
        try {
          ensureDirectory(root, `${item.directory}/history`);
          for (const selected of item.selected) {
            const old = item.lifecycle.case_approvals[selected.id];
            if (old && old.sha256 === selected.sha256 && old.reviewer === reviewer.trim() && old.reason === reason.trim()) continue;
            const snapshotPath = `${item.directory}/history/case-${crypto.randomUUID()}.json`;
            const record = {
              generated_by: "mcpee", kind: "atomic-case-approval", feature: item.selection.slug,
              case_id: selected.id, proposal_number: selected.proposal_number, sha256: selected.sha256,
              reviewer: reviewer.trim(), reason: reason.trim(), approved_at: new Date().toISOString(),
              path: selected.path, content: fs.readFileSync(projectPath(root, selected.path), "utf8"),
              use_case: document?.use_cases?.find(candidate => candidate.id === selected.id) || null,
              context: document && { title: document.title, summary: document.summary, scope: document.scope,
                non_goals: document.non_goals, actors: document.actors },
              overview: document ? null : fs.readFileSync(projectPath(root, item.manifest.index), "utf8"),
              decisions: item.decisions.filter(decision => decision.scope === "product" || decision.scope === selected.id),
              sources: item.manifest.sources,
            };
            fs.writeFileSync(projectPath(root, snapshotPath), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
            created.push(snapshotPath);
            if (old) item.lifecycle.case_approval_history = [...(item.lifecycle.case_approval_history || []), { id: selected.id, ...old }];
            item.lifecycle.case_approvals[selected.id] = { reviewer: record.reviewer, reason: record.reason,
              sha256: record.sha256, approved_at: record.approved_at, snapshot: snapshotPath };
          }
          replaceState(root, `${item.directory}/lifecycle.json`, item.lifecycle);
        } catch (error) {
          for (const snapshot of created) fs.unlinkSync(projectPath(root, snapshot));
          throw error;
        }
        results.push(featureStatus(root, item.selection.slug));
      }
    } catch (error) {
      if (results.length) {
        try { refreshCanonicalRetrieval(root); }
        catch (refreshError) {
          throw new AggregateError([error, refreshError], `Case approval stopped after ${results.length} features; retrieval refresh also failed.`);
        }
      }
      throw new Error(`Case approval stopped after ${results.length} features; earlier approvals may have persisted: ${error.message}`, { cause: error });
    }
    refreshCanonicalRetrieval(root);
    return { status: "completed", results: selections.map(item => featureStatus(root, item.slug)) };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function resolveDecision(root, { slug, id, answer, reviewer, resolution = "resolved" }) {
  if (!["resolved", "pending", "deferred"].includes(resolution)) {
    throw new Error("Decision resolution must be resolved, pending or deferred.");
  }
  if (typeof answer !== "string" || answer.trim().length < 8 || answer.length > 4000 ||
      typeof reviewer !== "string" || !reviewer.trim() || /[\r\n]/.test(reviewer) || reviewer.length > 160) {
    throw new Error("A concrete --answer (8-4000 characters) and accountable --reviewer are required.");
  }
  const { directory, lifecycle } = readFeature(root, slug);
  if (lifecycle.pending_successor) {
    throw new Error("A successor decision is pending; preserve the predecessor decision register.");
  }
  const decisions = readJson(root, `${directory}/decisions.json`);
  const filename = projectPath(root, `${directory}/decisions.md`);
  if (fs.readFileSync(filename, "utf8") !== renderDecisions(decisions)) {
    throw new Error("The readable decision register has owner edits; preserve and reconcile them before using specs decide.");
  }
  const decision = decisions.find((item) => item.id === id);
  if (!decision) throw new Error(`Unknown decision: ${id}`);
  if (decisionResolved(decision)) throw new Error(`Decision already resolved: ${id}; preserve its history and create a reviewed revision.`);
  if (decision.answer === answer.trim() && decision.reviewer === reviewer.trim() &&
      decision.resolution === resolution) {
    return featureStatus(root, slug);
  }
  if (decision.answer) {
    const { history, ...previous } = decision;
    decision.history = [...(history || []), previous];
  }
  Object.assign(decision, { answer: answer.trim(), reviewer: reviewer.trim(), resolution });
  if (resolution === "resolved") decision.resolved_at = new Date().toISOString();
  else if (resolution === "deferred") decision.deferred_at = new Date().toISOString();
  else decision.recorded_at = new Date().toISOString();
  const before = featureStatus(root, slug);
  persistDecisionRegister(root, directory, decisions);
  const advanced = advanceValidatedStagesInternal(root, slug, { previousStatus: before });
  const updated = featureStatus(root, slug);
  if (!advanced.refreshed && !navigationUnchanged(root, before, updated)) refreshWorkspaceIndex(root);
  else require("./proposal-views").syncProposalViews(root, listFeatures(root));
  return featureStatus(root, slug);
}

function addDecision(root, { slug, scope = "product", question, answer, reviewer, resolution = "resolved" }) {
  if (!["resolved", "pending", "deferred"].includes(resolution)) {
    throw new Error("Decision resolution must be resolved, pending or deferred.");
  }
  if (typeof scope !== "string" ||
      typeof question !== "string" || question.trim().length < 8 || question.length > 4000 ||
      typeof answer !== "string" || answer.trim().length < 8 || answer.length > 4000 ||
      typeof reviewer !== "string" || !reviewer.trim() || /[\r\n]/.test(reviewer) || reviewer.length > 160) {
    throw new Error("A valid product/use-case scope, question, concrete answer and accountable reviewer are required.");
  }
  const { directory, manifest, lifecycle } = readFeature(root, slug);
  if (lifecycle.bundle_state === "approved" || directory.includes("/approved/")) {
    throw new Error("Cannot add a decision to an approved specification: changing its register invalidates its approval and can move approved cases. Preserve the approved bundle and create a proposed successor; no decision or phase was generated.");
  }
  if (scope !== "product" && !manifest.cases.some(item => item.id === scope)) {
    throw new Error(`Unknown decision scope: ${scope}`);
  }
  const decisions = readJson(root, `${directory}/decisions.json`);
  const filename = projectPath(root, `${directory}/decisions.md`);
  if (fs.readFileSync(filename, "utf8") !== renderDecisions(decisions)) {
    throw new Error("The readable decision register has owner edits; preserve and reconcile them before adding a decision.");
  }
  const normalizedQuestion = question.trim().replace(/\s+/g, " ").toLowerCase();
  if (decisions.some(item => item.scope === scope &&
      item.question.trim().replace(/\s+/g, " ").toLowerCase() === normalizedQuestion)) {
    throw new Error("This decision question already exists in the register; use its current ID.");
  }
  const ids = decisions.map(item => item.id);
  if (ids.some(id => !/^Q-\d+$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error("The decision register contains invalid or duplicate IDs; reconcile it before adding a decision.");
  }
  const nextId = decisions.reduce((maximum, item) =>
    Math.max(maximum, Number(item.id?.match(/^Q-(\d+)$/)?.[1] || 0)), 0) + 1;
  const now = new Date().toISOString();
  const decision = {
    id: `Q-${String(nextId).padStart(3, "0")}`,
    scope,
    question: question.trim(),
    answer: answer.trim(),
    reviewer: reviewer.trim(),
    resolution,
    added_at: now,
    ...(resolution === "resolved" ? { resolved_at: now }
      : resolution === "deferred" ? { deferred_at: now } : { recorded_at: now }),
  };
  const before = featureStatus(root, slug);
  persistDecisionRegister(root, directory, [...decisions, decision]);
  const status = featureStatus(root, slug);
  if (!navigationUnchanged(root, before, status)) refreshWorkspaceIndex(root);
  else require("./proposal-views").syncProposalViews(root, listFeatures(root));
  return {
    decision,
    status: featureStatus(root, slug),
    successor_required: false,
    message: `Decision ${decision.id} was recorded. Its answer is not incorporated into the specification until a reviewed revision reconciles it.`,
  };
}

function reviseDecision(root, { slug, id, answer, reviewer, confirmSha256 }) {
  return reviseDecisions(root, { slug, revisions: [{ id, answer }], reviewer, confirmSha256 });
}

function reviseDecisions(root, { slug, revisions, reviewer, confirmSha256 }) {
  if (!Array.isArray(revisions) || revisions.length === 0 || revisions.length > 100 ||
      revisions.some(item => !item || typeof item.id !== "string" || !/^Q-\d+$/.test(item.id) ||
        typeof item.answer !== "string" || item.answer.trim().length < 8 || item.answer.length > 4000) ||
      new Set(revisions.map(item => item.id)).size !== revisions.length ||
      typeof reviewer !== "string" || !reviewer.trim() || /[\r\n]/.test(reviewer) || reviewer.length > 160) {
    throw new Error("Unique decision IDs, concrete answers (8-4000 characters), and an accountable reviewer are required.");
  }
  const status = featureStatus(root, slug);
  if (!/^[a-f0-9]{64}$/.test(confirmSha256 || "") ||
      confirmSha256 !== status.reviews.specification.sha256) {
    throw new Error("Decision revision requires the exact current specification SHA-256 from specs status.");
  }
  const { directory, lifecycle } = readFeature(root, slug);
  if (lifecycle.pending_successor) {
    throw new Error("A successor decision is pending; preserve the predecessor decision register.");
  }
  const decisions = readJson(root, `${directory}/decisions.json`);
  const filename = projectPath(root, `${directory}/decisions.md`);
  if (fs.readFileSync(filename, "utf8") !== renderDecisions(decisions)) {
    throw new Error("The readable decision register has owner edits; preserve and reconcile them before revising a decision.");
  }
  const targets = revisions.map(({ id, answer }) => {
    const decision = decisions.find((item) => item.id === id);
    if (!decision) throw new Error(`Unknown decision: ${id}`);
    if (!decisionResolved(decision)) {
      throw new Error(`Decision is not resolved: ${id}; use specs decide to record or settle it.`);
    }
    return { decision, answer };
  }).filter(({ decision, answer }) => decision.answer !== answer.trim() || decision.reviewer !== reviewer.trim());
  if (!targets.length) {
    return { ...status, decision_update: "unchanged",
      retrieval: { status: "not-checked", reason: "No revision was saved; run mcpee sync if an earlier indexing operation was interrupted." } };
  }
  const now = new Date().toISOString();
  for (const { decision, answer } of targets) {
    const { history, ...previous } = decision;
    decision.history = [...(history || []), previous];
    Object.assign(decision, {
      answer: answer.trim(),
      reviewer: reviewer.trim(),
      resolution: "resolved",
      resolved_at: now,
      revised_at: now,
    });
  }
  persistDecisionRegister(root, directory, decisions);
  const advanced = advanceValidatedStagesInternal(root, slug, { previousStatus: status });
  const updated = featureStatus(root, slug);
  if (!advanced.refreshed && !navigationUnchanged(root, status, updated)) refreshWorkspaceIndex(root);
  else require("./proposal-views").syncProposalViews(root, listFeatures(root));
  return featureStatus(root, slug);
}

function rebaseLinks(content, from, to) {
  return content.replace(/(\]\()([^)\s]+)(\))/g, (match, start, target, end) => {
    if (/^(?:[a-z]+:|#|\/)/i.test(target)) return match;
    const [file, fragment] = target.split("#", 2);
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), decodeURIComponent(file)));
    if (resolved.startsWith("../")) throw new Error(`Legacy document link escapes project: ${target}`);
    return `${start}${path.posix.relative(path.posix.dirname(to), resolved).split("/").map(encodeURIComponent).join("/")}${fragment ? `#${fragment}` : ""}${end}`;
  });
}

function migrateLegacyDrafts(root) {
  const legacy = projectPath(root, "docs/specifications");
  const results = [];
  if (!fs.existsSync(legacy)) return results;
  for (const entry of fs.readdirSync(legacy, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      if (!fs.existsSync(projectPath(root, `docs/specifications/${entry.name.slice(0, -3)}/manifest.json`))) {
        const from = `docs/specifications/${entry.name}`;
        if (["README.md", "MCPEE.md"].includes(entry.name)) continue;
        const directory = workspace(entry.name.slice(0, -3), root);
        if (fs.existsSync(projectPath(root, directory))) {
          results.push({ path: directory, status: "preserved-existing-destination" });
          continue;
        }
        const original = fs.readFileSync(projectPath(root, from), "utf8");
        const destination = `${directory}/spec.md`;
        const content = `> Imported existing draft, NOT an approved or newly generated atomic specification. Original preserved at [${from}](${path.posix.relative(directory, from)}). Decomposition and owner review remain pending.\n\n${rebaseLinks(original, from, destination)}`;
        ensureDirectory(root, directory);
        const created = [];
        try {
          fs.writeFileSync(projectPath(root, destination), content, { flag: "wx" });
          created.push(projectPath(root, destination));
          fs.writeFileSync(projectPath(root, `${directory}/migration.json`), `${JSON.stringify({
            generated_by: "mcpee", from, sha256: hash(original), status: "unvalidated-manual-draft", approval_transferred: false,
          }, null, 2)}\n`, { flag: "wx" });
        } catch (error) {
          for (const file of created) fs.unlinkSync(file);
          throw error;
        }
        results.push({ path: destination, status: "copied-unvalidated-manual-draft", reason: "No atomic manifest; decomposition and review are not inferred." });
      }
      continue;
    }
    if (!entry.isDirectory()) continue;
    const oldManifestPath = `docs/specifications/${entry.name}/manifest.json`;
    if (!fs.existsSync(projectPath(root, oldManifestPath))) continue;
    const manifest = readJson(root, oldManifestPath);
    if (manifest.generated_by !== "mcpee" || manifest.kind !== "atomic-functional-specifications" ||
        manifest.index !== `docs/specifications/${entry.name}.md` || !Array.isArray(manifest.cases)) {
      throw new Error(`Unsupported legacy atomic manifest: ${oldManifestPath}`);
    }
    const directory = workspace(entry.name, root);
    if (fs.existsSync(projectPath(root, directory))) {
      results.push({ path: directory, status: "preserved-existing-destination" });
      continue;
    }
    if (sourceDrift(root, manifest).length) throw new Error(`Legacy draft has source drift: ${oldManifestPath}; review before migration.`);
    const outputs = [];
    for (const item of manifest.cases) {
      if (!/^UC-\d{3}$/.test(item.id) || item.path !== `docs/specifications/${entry.name}/${item.id}.md`) {
        throw new Error(`Invalid legacy case path: ${oldManifestPath}`);
      }
      const content = fs.readFileSync(projectPath(root, item.path), "utf8");
      if (hash(content) !== item.sha256) throw new Error(`Edited legacy case needs explicit review: ${item.path}`);
      const canonical = `${directory}/${item.id}.md`;
      let updated = rebaseLinks(content, item.path, canonical);
      for (const other of manifest.cases) updated = updated.replaceAll(`../../docs/specifications/${entry.name}/${other.id}.md`, `${other.id}.md`);
      updated = updated.replaceAll(`../../docs/specifications/${entry.name}.md`, "spec.md");
      outputs.push({ path: canonical, content: updated });
      Object.assign(item, { path: canonical, sha256: hash(updated) });
    }
    const oldIndex = manifest.index;
    const content = fs.readFileSync(projectPath(root, oldIndex), "utf8");
    const newIndex = `${directory}/spec.md`;
    let updated = rebaseLinks(content, oldIndex, newIndex);
    for (const item of manifest.cases) updated = updated.replaceAll(`../../docs/specifications/${entry.name}/${item.id}.md`, `${item.id}.md`);
    const decisions = decisionDocument({
      open_questions: manifest.open_questions || [],
      use_cases: manifest.cases.map((item) => ({ id: item.id, open_questions: item.open_questions || [] })),
    });
    manifest.index = newIndex;
    manifest.migration = { from: oldManifestPath, sha256: hash(fs.readFileSync(projectPath(root, oldManifestPath))), approval_transferred: false };
    outputs.push({ path: newIndex, content: `${updated}\n[Decisions](decisions.md) · [Project workspace](${path.posix.relative(directory, navigationTarget(root))})\n` },
      { path: `${directory}/manifest.json`, content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: `${directory}/decisions.json`, content: `${JSON.stringify(decisions, null, 2)}\n` },
      { path: `${directory}/decisions.md`, content: renderDecisions(decisions) });
    const created = [];
    try {
      ensureDirectory(root, directory);
      for (const output of outputs) {
        const filename = projectPath(root, output.path);
        fs.writeFileSync(filename, output.content, { flag: "wx" });
        created.push(filename);
      }
    } catch (error) {
      for (const file of created.reverse()) fs.unlinkSync(file);
      if (fs.existsSync(projectPath(root, directory)) && !fs.readdirSync(projectPath(root, directory)).length) fs.rmdirSync(projectPath(root, directory));
      throw error;
    }
    results.push({ path: newIndex, status: "copied-draft-not-approved" });
  }
  refreshWorkspaceIndex(root);
  return results;
}

function navigationTarget(root) {
  const statePath = ".mcpee/state/specification-navigation.json";
  const stateFile = projectPath(root, statePath);
  const previous = fs.existsSync(stateFile) ? readJson(root, statePath) : null;
  for (const relative of [`${SPEC_ROOT}/README.md`, `${SPEC_ROOT}/MCPEE.md`]) {
    const filename = projectPath(root, relative);
    if (!fs.existsSync(filename) || previous?.generated_by === "mcpee" &&
        previous.path === relative && previous.sha256 === hash(fs.readFileSync(filename))) return relative;
  }
  throw new Error("Both docs/specifications/README.md and docs/specifications/MCPEE.md contain owner content. Preserve them and choose an entry-point filename before regenerating navigation.");
}

function featureNavigationLine(feature) {
  const { nextAction, phaseState } = require("./status-presentation");
  const phase = (stage, label) => {
    const review = feature.reviews[stage];
    if (!review.present) return `${label}: not created / no creado`;
    return `[${label}](${path.posix.relative(SPEC_ROOT, review.path).split("/").map(encodeURIComponent).join("/")}): ${phaseState(review)}`;
  };
  return [
    `### [${feature.id}](${path.posix.relative(SPEC_ROOT, feature.path).split("/").map(encodeURIComponent).join("/")})`,
    `- Specification / Especificacion: **${feature.document_state}**; source of truth: ${feature.authoritative ? "yes" : feature.case_reviews?.some(item => item.authoritative) ? "partial (see cases)" : "no"}${feature.superseded ? `; historical, superseded by ${feature.superseded.successor.feature}${feature.superseded.current ? "" : " (evidence stale)"}` : ""}.`,
    ...(feature.successor_of ? [`- Relationship / Relacion: successor of / sucesora de: \`${feature.successor_of.feature}\`${feature.predecessor_archive ? ` ([history / historial](${path.posix.relative(SPEC_ROOT, feature.predecessor_archive)}))` : ""}.`] : []),
    ...(feature.pending_successor ? [`- Relationship / Relacion: successor / sucesora: \`${feature.pending_successor.slug}\` (${feature.pending_successor.publication}).`] : []),
    `- Cases / Casos: ${feature.case_reviews?.length ?? "not inventoried"}.`,
    `- ${phase("plan", "Plan")}.`,
    `- ${phase("tasks", "Tasks / Tareas")}.`,
    `- **Next / Siguiente:** ${nextAction(feature)}.`,
    `- Open decisions: ${feature.pending_decisions ?? "not inventoried"}; unreconciled: ${feature.unreconciled_decisions ?? "not inventoried"}; blocking source drift: ${feature.drift.length}; reviewed out-of-scope drift: ${feature.reviewed_source_drift?.length || 0}.${feature.status !== "unvalidated-manual-draft" ? ` [Decisions](${path.posix.relative(SPEC_ROOT, path.posix.join(path.posix.dirname(feature.path), "decisions.md"))})` : ""}`,
    "",
  ].join("\n");
}

function navigationUnchanged(root, before, after) {
  const line = featureNavigationLine(before);
  if (line !== featureNavigationLine(after) || !caseNavigationUnchanged(before, after)) return false;
  const statePath = ".mcpee/state/specification-navigation.json";
  if (!fs.existsSync(projectPath(root, statePath))) return false;
  const state = readJson(root, statePath);
  if (state.generated_by !== "mcpee" ||
      ![`${SPEC_ROOT}/README.md`, `${SPEC_ROOT}/MCPEE.md`].includes(state.path)) return false;
  const filename = projectPath(root, state.path);
  if (!fs.existsSync(filename)) return false;
  const content = fs.readFileSync(filename, "utf8");
  return content.startsWith(MARKER) && hash(content) === state.sha256 &&
    content.split(line).length === 2;
}

function caseNavigationUnchanged(before, after) {
  const labels = feature => ({ cases: (feature.case_reviews || []).map(item => [item.id, item.proposal_id]),
    pending_successor: feature.pending_successor, successor_of: feature.successor_of });
  return JSON.stringify(labels(before)) === JSON.stringify(labels(after));
}

function refreshFeatureNavigation(root, before, after) {
  const statePath = ".mcpee/state/specification-navigation.json";
  if (!fs.existsSync(projectPath(root, statePath))) {
    return { path: null, status: "not-refreshed", reason: "Navigation state is missing." };
  }
  let state;
  try {
    state = readJson(root, statePath);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { path: null, status: "not-refreshed", reason: "Navigation state is invalid and was preserved." };
  }
  if (state.generated_by !== "mcpee" ||
      ![`${SPEC_ROOT}/README.md`, `${SPEC_ROOT}/MCPEE.md`].includes(state.path)) {
    return { path: null, status: "not-refreshed", reason: "Navigation state is invalid and was preserved." };
  }
  const filename = projectPath(root, state.path);
  if (!fs.existsSync(filename)) {
    return { path: state.path, status: "not-refreshed", reason: "Navigation file is missing." };
  }
  const content = fs.readFileSync(filename, "utf8");
  const oldLine = featureNavigationLine(before), newLine = featureNavigationLine(after);
  if (!content.startsWith(MARKER) || hash(content) !== state.sha256 ||
      content.split(oldLine).length !== 2) {
    return { path: state.path, status: "not-refreshed", reason: "Navigation was edited or is stale; it was preserved." };
  }
  if (!caseNavigationUnchanged(before, after)) return refreshWorkspaceIndex(root);
  require("./proposal-views").syncProposalViews(root, listFeatures(root));
  if (oldLine === newLine) return { path: state.path, status: "unchanged" };
  const updated = content.replace(oldLine, () => newLine);
  try {
    replaceFile(root, state.path, updated);
    replaceState(root, statePath, { ...state, sha256: hash(updated) });
  } catch (error) {
    try {
      replaceFile(root, state.path, content);
      replaceState(root, statePath, state);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Specification navigation update failed and rollback was incomplete.");
    }
    throw error;
  }
  return { path: state.path, status: "updated" };
}

function refreshWorkspaceIndex(root, { synchronizeCases = true } = {}) {
  const views = synchronizeCases
    ? require("./proposal-views").syncProposalViews(root, listFeatures(root)) : new Map();
  const features = listFeatures(root);
  const legacyApprovals = require("./brownfield").listLegacyApprovals(root);
  const caseCandidates = features.filter((feature) => feature.status !== "unvalidated-manual-draft")
    .flatMap((feature) => readFeature(root, feature.id).manifest.cases.filter(item =>
      feature.proposal_lineage || feature.authoritative ||
      !feature.case_reviews.find(review => review.id === item.id)?.published).map((item) => ({
      name: `${feature.case_reviews.find(review => review.id === item.id)?.proposal_id || "Unnumbered"} - ${item.name || path.posix.basename(item.path, ".md")}`,
      title: item.title || item.goal,
      path: views.get(`${feature.proposal_lineage?.feature || feature.id}\0${item.id}`)?.path || item.path,
      feature: feature.id,
      publication: Boolean(feature.proposal_lineage),
      status: feature.case_reviews.find(review => review.id === item.id)?.superseded ? "historical"
        : feature.authoritative || feature.case_reviews.find(review => review.id === item.id)?.approved ? "approved"
        : feature.case_reviews.find(review => review.id === item.id)?.reviewed ? "reviewed" : "proposed",
      authoritative: feature.case_reviews.find(review => review.id === item.id)?.authoritative || false,
      implemented: feature.implementation_verified,
    })));
  const uniqueCases = new Map();
  for (const item of caseCandidates) {
    const previous = uniqueCases.get(item.path);
    if (!previous || item.authoritative && !previous.authoritative ||
        item.authoritative === previous.authoritative && !item.publication && previous.publication) {
      uniqueCases.set(item.path, item);
    }
  }
  const atomicCases = [...uniqueCases.values()]
    .sort((left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
  const groups = require("./status-presentation").groupFeatures(features.filter(feature => !feature.proposal_lineage));
  const previousIds = new Set(groups.previous.map(feature => feature.id));
  const focusCases = atomicCases.filter(item => !previousIds.has(item.feature));
  const previousCases = atomicCases.filter(item => previousIds.has(item.feature));
  const caseTable = items => [
    "| Case / Caso | Feature / Funcionalidad | State / Estado | Implementation / Implementacion |",
    "| --- | --- | --- | --- |",
    ...items.map((item) => `| [${item.title.replace(/[|\r\n\[\]]/g, " ")}](${path.posix.relative(SPEC_ROOT, item.path).split("/").map(encodeURIComponent).join("/")}) (${item.name.split(" - ")[0]}) | ${item.feature} | ${item.status} | ${item.implemented ? "verified / verificada" : "not verified / no verificada"} |`),
  ];
  const relative = navigationTarget(root);
  const filename = projectPath(root, relative);
  const statePath = ".mcpee/state/specification-navigation.json";
  const content = [
    MARKER, "# Project specifications / Especificaciones del proyecto", "",
    "**Start here / Empieza aqui.** The same product workspace for greenfield and brownfield. Internal extraction inventories are not functional specifications.", "",
    "## Features and next steps / Funcionalidades y siguientes pasos", "",
    ...(groups.focus.length ? groups.focus.map(featureNavigationLine)
      : ["No canonical specifications yet. Request functional authoring from product sources; the origin does not change the workspace or naming."]),
    ...(groups.previous.length ? [
      "<details>", "<summary>Previous related specifications / Especificaciones anteriores relacionadas</summary>", "",
      "These remain available and are not automatically replaced / Se conservan y no se sustituyen automaticamente.", "",
      ...groups.previous.map(featureNavigationLine), "</details>", "",
    ] : []),
    "",
    "## Atomic specifications / Especificaciones atomicas", "",
    ...(focusCases.length ? [
      "Cases with the same capability can belong to different features or a successor; they are not automatically interchangeable or superseded.", "",
      ...caseTable(focusCases),
    ] : [
      "No atomic functional specifications have been authored yet. Internal extraction inventories do not count as completed specs.",
      "Ask MCPEE to draft specifications from the product documents and/or existing application. Prepared scopes are batches of evidence, not atomic business capabilities.",
    ]),
    ...(previousCases.length ? [
      "", "<details>", "<summary>Cases from previous related specifications / Casos de especificaciones anteriores relacionadas</summary>", "",
      "These cases are preserved; their relationship is not an automatic supersession / Se conservan; su relacion no implica sustitucion automatica.", "",
      ...caseTable(previousCases), "", "</details>",
    ] : []),
    "",
    ...(legacyApprovals.length ? [
      "## Previously ratified contracts / Contratos ratificados", "",
      ...legacyApprovals.map(item => `- [${item.slug}](${path.posix.relative(SPEC_ROOT, item.path)}) - approved historical proposal; implementation not verified; not yet a source of truth.`), "",
    ] : []),
    "<details>", "<summary>Technical information / Informacion tecnica</summary>", "",
    "## Workflow / Flujo", "",
    "A whole feature may move after explicit human review or approval. Once it contains atomic publications, its recorded state changes without moving the bundle. Individual cases move independently when selected.",
    "Proposed, reviewed and approved-for-implementation documents are not yet authoritative. An explicitly approved proposal becomes a source of truth only after its implementation passes the recorded verification checks. Passing checks do not themselves approve requirements.",
    "Implementation verification covers the recorded checks, not untested behavior, visual acceptance or production deployment. Source drift and stale checks remain visible.",
    "Run `mcpee specs status` for review hashes and the next step. No model is invoked by status or approval.", "",
    "## Where things belong / Donde esta cada cosa", "",
    "- docs/: all project-facing documentation. Start here for questions about the product, not in hidden MCPEE state.",
    "- docs/specifications/{proposed,reviewed,approved}/: one canonical case file per proposal, renamed P/R/A as it progresses. After implementation verification, ESPEC cases move to docs/specifications/current/.",
    "- Published ESPEC phase records live under the original bundle's .atomic/ directory and reference the same case file. Move reports retain transition history. UC IDs are internal references, not public filenames.",
    "- spec.md is the feature overview; decisions.md, plan.md and tasks.md track its decisions and delivery. JSON records keep the structured contract and provenance with the documents.",
    "- [Generated documentation](../generated/): source-backed extraction inventories and maps, NOT approved requirements.",
    "- [knowledge/sources](../../knowledge/sources/): original knowledge supplied by the project owners. Existing project-specific input locations remain valid.",
    "- knowledge/normalized, extracted and traceability: derived local retrieval material, converted text and source hashes; embeddings/indexes remain engine-managed.",
    "- .mcpee/: MCPEE tools, state, caches, execution and migration evidence ONLY. Agent/IDE integrations remain in their standard project locations.",
    "", "Use `mcpee specs migrate` to relocate existing workspaces. Original review evidence is retained and relocation never grants authority.",
    "", "## Validation evidence / Evidencia de validacion", "",
    ...[".mcpee/reports/workflows", ".mcpee/reports/runs"].filter((file) => fs.existsSync(projectPath(root, file)))
      .map((file) => `- [${file}](../../${file}/): recorded execution evidence; inspect status and scope, not just file existence.`),
    "Requirement approval and task readiness do not replace passing project checks or human product/visual acceptance.",
    "", "## Automatic phases", "",
    "Runtime-authored features retain their actual transition evidence; automatic validation is not human review. Validation permits technical planning, but tasks and implementation require explicit specification approval. A user instruction to approve selected specifications or a batch is sufficient; no per-proposal confirmation is required. Generating or implementing is not an approval instruction.",
    "Use mcpee_specs_status to inspect current digests, then mcpee_specs_approve or mcpee_specs_approve_phase only when the user explicitly requests approval. Plan/task validation can advance automatically after requirement approval, except when an explicit human-review hold is recorded.",
    "Open decisions or risky actions remain explicit blockers. Read the structured JSON and Markdown together before changing a phase.", "",
    "## Review and approval commands", "",
    "1. `mcpee specs status --slug <id>` — inspect decisions, source drift, per-stage digest and next action.",
    "   For incremental work, register existing proposals with `mcpee specs register-proposals`, then explicitly review P IDs, approve R IDs and publish A IDs with the numbered proposal tools and their current case hashes.",
    "   `mcpee specs review --slug <id> --reviewer \"owner\" --confirm-sha256 <digest>` records review without approval.",
    "   Add `--case UC-001` (repeatable) to record review of selected cases without moving the whole feature.",
    "2. `mcpee specs decide --slug <id> --id Q-001 --answer \"owner decision\" --reviewer \"owner\"`.",
    "3. `mcpee specs approve --slug <id> --stage specification --reviewer \"owner\" --confirm-sha256 <reviewed-digest>`.",
    "   `mcpee specs approve --all-current --reviewer \"owner\" --reason \"explicit user approval instruction\"` approves the current canonical batch, without additional prompts. Unknown/stale digests, open requirements and active runs block batch approval.",
    "4. Author plan.md against spec.md and UC IDs, then approve with `--stage plan`.",
    "5. Author tasks.md against spec.md, plan.md and UC IDs, then approve with `--stage tasks`.",
    "6. Implement and run the project's real validation checks. Ready-for-implementation is NOT verified or delivered.", "",
    "</details>", "",
  ].join("\n");
  ensureDirectory(root, SPEC_ROOT);
  for (const state of STATES) ensureDirectory(root, `${SPEC_ROOT}/${state}`);
  ensureDirectory(root, "docs/generated");
  ensureDirectory(root, ".mcpee/state");
  fs.writeFileSync(filename, content);
  replaceState(root, statePath, { generated_by: "mcpee", path: relative, sha256: hash(content) });
  refreshDocsIndex(root, relative);
  return { path: relative, status: relative === `${SPEC_ROOT}/README.md` ? "updated" : "updated-preserving-owner-readme" };
}

function refreshDocsIndex(root, specificationIndex) {
  const statePath = ".mcpee/state/documentation-navigation.json";
  const previous = fs.existsSync(projectPath(root, statePath)) ? readJson(root, statePath) : null;
  const relative = ["docs/README.md", "docs/MCPEE.md"].find(file =>
    !fs.existsSync(projectPath(root, file)) || previous?.generated_by === "mcpee" &&
    previous.path === file && previous.sha256 === hash(fs.readFileSync(projectPath(root, file))));
  if (!relative) throw new Error("docs/README.md and docs/MCPEE.md both contain owner edits; preserve them and reconcile the documentation entry point.");
  const content = [
    MARKER, "# Project documentation / Documentacion del proyecto", "",
    "Start here for product questions. All user-facing project documentation belongs under docs/.", "",
    `- [Specifications: proposed, reviewed and approved](${path.posix.relative("docs", specificationIndex)}).`,
    "- [Generated documentation and source inventories](generated/): evidence and maps, not automatic product approval.",
    "- [Owner-supplied knowledge](../knowledge/sources/): original inputs; normalized/extracted knowledge supports local retrieval.",
    "", "Only explicitly approved specifications with verified implementation are sources of truth. Passing implementation checks does not approve requirements.",
    "Reviewed proposals are not approved. Verification is bounded to its recorded checks; stale evidence is shown in specification status.",
    "MCPEE's tools, execution state and evidence live under .mcpee/; IDE integrations use standard project locations.", "",
  ].join("\n");
  fs.writeFileSync(projectPath(root, relative), content);
  replaceState(root, statePath, { generated_by: "mcpee", path: relative, sha256: hash(content) });
}

function migrateDrafts(root) {
  const results = [];
  const navigationState = ".mcpee/state/specification-navigation.json";
  const previousNavigation = fs.existsSync(projectPath(root, navigationState)) ? readJson(root, navigationState) : null;
  const latestPath = ".mcpee/specs/latest.json";
  const hasLatest = fs.existsSync(projectPath(root, latestPath));
  const latest = hasLatest ? readJson(root, latestPath) : null;
  if (hasLatest && (!latest || latest.generated_by !== "mcpee" || !Array.isArray(latest.proposals))) {
    throw new Error(`Refusing to overwrite user-owned review state: ${latestPath}`);
  }
  for (const feature of listFeatures(root).filter(item => item.status !== "unvalidated-manual-draft")) {
    const migrated = migrateReviewHistory(root, feature.id);
    if (migrated.status !== "unchanged") results.push(migrated);
  }
  for (const feature of listFeatures(root).filter(item => item.document_state === "legacy")) {
    if (feature.status === "unvalidated-manual-draft") {
      const from = path.posix.dirname(feature.path);
      const to = `${SPEC_ROOT}/proposed/${feature.id}`;
      if (fs.existsSync(projectPath(root, to))) throw new Error(`Migration destination already exists: ${to}`);
      require("./relocation").relocateDocuments(root, from, to);
      results.push({ path: `${to}/spec.md`, status: "moved-unvalidated-manual-draft" });
      continue;
    }
    const updated = require("./relocation").relocateFeature(root, feature.id,
      feature.specification_approved ? "approved" : feature.document_review?.current ? "reviewed" : "proposed");
    results.push({ path: updated.path, status: "moved-preserving-review-evidence" });
  }
  const legacyApproved = "specs/approved";
  if (fs.existsSync(projectPath(root, legacyApproved))) {
    results.push(require("./relocation").relocateDocuments(root, legacyApproved, `${SPEC_ROOT}/approved`, { rewriteJson: true }));
  }
  const legacyEvidence = ".mcpee/specs/proposed";
  const legacyReviews = ".mcpee/specs/reviews";
  const evidenceDestinations = [[legacyEvidence, "docs/generated/specification-evidence"],
    [legacyReviews, "docs/generated/specification-evidence/reviews"]];
  if (fs.existsSync(projectPath(root, legacyEvidence))) {
    results.push(require("./relocation").relocateDocuments(root, legacyEvidence, evidenceDestinations[0][1],
      { destinations: evidenceDestinations, rewriteJson: true }));
  }
  if (fs.existsSync(projectPath(root, legacyReviews))) {
    results.push(require("./relocation").relocateDocuments(root, legacyReviews, evidenceDestinations[1][1],
      { destinations: evidenceDestinations, rewriteJson: true }));
  }
  if (latest) {
      const rewrite = value => {
        if (typeof value === "string") {
          const mapping = evidenceDestinations.find(([from]) => value.startsWith(`${from}/`));
          return mapping ? `${mapping[1]}${value.slice(mapping[0].length)}` : value;
        }
        if (Array.isArray(value)) return value.map(rewrite);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
        return value;
      };
      const updated = rewrite(latest);
      if (JSON.stringify(updated) !== JSON.stringify(latest)) replaceState(root, latestPath, updated);
  }
  results.push(...migrateLegacyDrafts(root));
  refreshWorkspaceIndex(root);
  if (previousNavigation?.generated_by === "mcpee" &&
      ["specs/README.md", "specs/MCPEE.md"].includes(previousNavigation.path)) {
    const filename = projectPath(root, previousNavigation.path);
    if (fs.existsSync(filename) && hash(fs.readFileSync(filename)) === previousNavigation.sha256) fs.unlinkSync(filename);
  }
  if (fs.existsSync(projectPath(root, "specs")) && !fs.readdirSync(projectPath(root, "specs")).length) {
    fs.rmdirSync(projectPath(root, "specs"));
  }
  return results;
}

module.exports = {
  workspace, readFeature, currentDigest, sourceDrift, featureStatus, listFeatures, approveStage,
  decisionDocument, decisionAnswerDigest, confirmedDecisionReconciliations, renderDecisions, resolveDecision, addDecision, reviseDecision, reviseDecisions, refreshWorkspaceIndex, refreshUserNavigation, refreshCanonicalRetrieval, refreshFeatureNavigation, migrateDrafts, navigationTarget, approvePhase, withProjectAdmission,
  canonicalArtifacts, reviewPaths, singleFeatureStatus, caseReviewDigestFrom,
  advanceValidatedStages, reviewSpecification, reviewSpecifications, approveCases, approveSpecifications, migrateReviewHistory,
};
