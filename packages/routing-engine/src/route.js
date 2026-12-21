"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { searchMemory } = require("../../memory-engine/src/memory");
const { searchKnowledge } = require("../../source-engine/src/sync");
const { discoverTools } = require("../../tool-manager/src/tools");
const { readCodeGraphState, searchCodeGraph } = require("../../knowledge-engine/src/codegraph");
const { analyzeImpacts, searchUnifiedGraph, GRAPH_PATH } = require("../../knowledge-engine/src/unified");
const { readGraphifyState, searchGraphify } = require("../../knowledge-engine/src/graphify");
const { recordEvent, observeLayer } = require("../../core/src/telemetry");
const { readInstalledCatalog, sourceBody } = require("../../copilot-renderer/src/render");
const { isScaffolding } = require("../../spec-engine/src/brownfield");
const { listProjectSpecifications } = require("../../spec-engine/src/contracts");
const { isSpecificationTask } = require("../../spec-engine/src/functional");
const { affirmativeSentences, affirmativeText, isReadOnlyTask, requestsArtifact } = require("../../spec-engine/src/intent");
const { listFeatures } = require("../../spec-engine/src/lifecycle");

const RULES_PATH = path.resolve(__dirname, "../../../catalog/routing/routing-rules.json");
const rules = JSON.parse(fs.readFileSync(RULES_PATH, "utf8"));
const EXECUTION_STAGES = [
  "understand",
  "analyze",
  "plan",
  "execute",
  "validate",
  "document",
  "observe",
  "learn",
];
const CODEGRAPH_OPTIONAL_WORKFLOWS = new Set([
  "close-loop-and-learn",
  "evaluate-agent-assets",
  "evaluate-execution",
  "ingest-knowledge",
]);

function normalize(text) {
  return text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}
function validateTask(task) {
  if (typeof task !== "string" || task.trim().length < 3 || task.length > 10_000) {
    throw new Error("Routing task must be between 3 and 10000 characters");
  }
  return normalize(task.trim());
}

function scoreKeywords(text, keywords) {
  let score = 0;
  const matches = [];
  for (const keyword of keywords) {
    const normalized = normalize(keyword);
    const keywordMatches = /^[a-z]{1,2}$/.test(normalized)
      ? new RegExp(`(^|[^a-z0-9_])${normalized}(?=$|[^a-z0-9_])`).test(text)
      : text.includes(normalized);
    if (keywordMatches) {
      score += normalized.includes(" ") ? 3 : 1;
      matches.push(keyword);
    }
  }
  return { score, matches };
}

function taskNamesSource(task, sourcePath) {
  const escaped = sourcePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s\`"'([{])(?:\\./)?${escaped}(?=$|[\\s\`"'\\])},;:!?]|\\.(?=$|\\s))`,
    process.platform === "win32" ? "i" : "").test(task.replace(/\\/g, "/"));
}

function selectTaskKnowledge(projectRoot, task, limit, specificationTask = isSpecificationTask(task), explicitOnly = false) {
  const index = JSON.parse(fs.readFileSync(path.join(projectRoot, ".mcpee/indexes/knowledge-index.json"), "utf8"));
  const text = task.replace(/\\/g, "/");
  const explicit = index.documents.filter(document => taskNamesSource(text, document.source_path))
    .map(document => ({ ...document, selection: "explicit-task-path" }));
  if (specificationTask) {
    const manifestPath = path.join(projectRoot, "knowledge/traceability/source-manifest.json");
    const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
    if (!manifest || manifest.generated_by !== "mcpee" || !Array.isArray(manifest.sources)) {
      throw new Error("Specification authoring requires a current source inventory. Run mcpee sync before requesting the greenfield specification.");
    }
    const namedSources = manifest.sources.filter(source => taskNamesSource(text, source.path));
    const candidates = namedSources.length ? namedSources : manifest.sources.filter((source) =>
      source.category !== "logs" &&
      !source.path.startsWith("docs/specifications/") &&
      !source.path.startsWith("specs/approved/") &&
      !isScaffolding(projectRoot, source.path));
    const unavailable = candidates.filter((source) => !["processed", "unchanged"].includes(source.status) ||
      !index.documents.some((document) => document.source_path === source.path));
    if (unavailable.length) {
      throw new Error(`Specification authoring blocked: product documents are not ready: ${unavailable.map((source) => `${source.path} (${source.status})`).join(", ")}. Resolve processing/conversion and synchronize; no paid authoring attempt was started.`);
    }
    const selected = namedSources.length ? index.documents
      .filter((document) => namedSources.some((source) => source.path === document.source_path))
      .map((document) => ({ ...document, selection: "explicit-task-path" }))
      : index.documents.filter((document) =>
      candidates.some((source) => source.path === document.source_path) &&
      !document.source_path.startsWith("docs/specifications/") &&
      !document.source_path.startsWith("specs/approved/") &&
      !isScaffolding(projectRoot, document.source_path))
      .map((document) => ({ ...document, selection: "product-documentation" }));
    if (selected.length > 100) {
      throw new Error("Specification authoring found more than 100 product documents. Name the source paths for one product scope; no documents were silently discarded.");
    }
    return selected;
  }
  if (explicit.length > 10) throw new Error("Task names more than 10 indexed source files; narrow the task before impact analysis.");
  if (explicitOnly) return explicit;
  const matches = searchKnowledge(projectRoot, task, limit);
  return [...explicit, ...matches.filter(match => !explicit.some(item => item.source_path === match.source_path))]
    .slice(0, Math.max(limit, explicit.length));
}

function routeTask(projectRoot, task, options = {}) {
  const normalizedTask = validateTask(task);
  const authoringScope = require("../../spec-engine/src/scopes").validateSpecificationScopeTask(projectRoot, task);
  const limit = options.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Route context limit must be between 1 and 20");
  const catalog = observeLayer(projectRoot, "catalog", () => readInstalledCatalog(projectRoot),
    result => ({ consulted: true, agent_count: result.agents.length, skill_count: result.skills.length, workflow_count: result.workflows.length }));
  const detectedTechnologyIds = new Set(
    (catalog.project_stack?.detected_technologies || []).map(({ id }) => id),
  );
  const intentText = affirmativeText(task);
  const startupRequest = /^(?:(?:please|por favor)\s+)?(?:start|launch|run|arranca\w*|inicia\w*|ejecuta\w*|levanta\w*)\b.{0,100}\b(?:app|application|server|service|aplicacion|servidor|servicio)\b/.test(intentText) &&
    !/\b(?:fix|debug|diagnose|repair|arregla\w*|corrige\w*|depura\w*|diagnostica\w*|implement\w*|modifica\w*)\b/.test(intentText);
  const workflowScores = rules.routes.map((route, index) => ({
    ...route,
    ...scoreKeywords(startupRequest && route.workflow === "resolve-bug"
      ? intentText.replace(/\b(?:errors?|failures?|issues?|fallos?|errores?|problemas?)\b/g, "") : intentText, route.keywords),
    order: index,
  })).filter((route) => catalog.workflows.some((workflow) => workflow.id === route.workflow))
    .sort((left, right) => right.score - left.score || left.order - right.order);
  let selected = workflowScores[0]?.score > 0
    ? workflowScores[0]
    : workflowScores.find((route) => route.workflow === rules.fallback_workflow) || workflowScores[0];
  if (!selected) throw new Error("No installed MCPEE workflows are available; install a workflow with 'mcpee capabilities install <id>'.");
  const databaseRecoveryRoute = selected.workflow === "diagnose-operation" &&
    detectedTechnologyIds.has("sql") && !["azure", "aws"].some((id) => detectedTechnologyIds.has(id))
    ? workflowScores.find((route) => route.workflow === "database-change-with-baseline" && route.score > 0 && route.score === selected.score)
    : null;
  if (databaseRecoveryRoute) selected = databaseRecoveryRoute;
  const specificationIntent = isSpecificationTask(task);
  const readOnly = isReadOnlyTask(task);
  const actionable = readOnly ? "" : intentText;
  const phaseIntent = requestsArtifact(task, /\b(?:plan|tasks|tareas)\b/) ||
    /\b(?:planifica\w*|implement|implementa|implementar|implementad|implementes|programa|programar)\b|\bbuild\s+(?:a|an|the|this)\b|^plan\b/.test(actionable);
  const productIntent = affirmativeSentences(task).some(sentence =>
    /\b(?:add|develop|desarrolla\w*|anade|agrega|change|modify|cambia|modifica)\b/.test(sentence) &&
    /\b(?:feature|funcionalidad|product behavior|contract|contrato|endpoint)\b/.test(sentence));
  const maintenanceRoute = workflowScores.find(route => route.workflow === "repository-maintenance");
  const gitHygiene = /\b(?:git[- ]hygiene|git status|repository (?:maintenance|hygiene)|contextual commit|higiene (?:de |del )?(?:git|repositorio))\b/.test(intentText) ||
    /\bgitignore\b/.test(intentText) && /\b(?:tracked|untracked|ignore|ignorar|versionar|sin seguimiento)\b/.test(intentText);
  const reconciliationRequest = !readOnly
    ? require("../../spec-engine/src/decision-reconciliation").reconciliationRequest(task, projectRoot) : null;
  const repositoryMaintenance = Boolean(maintenanceRoute && !reconciliationRequest && !specificationIntent && !phaseIntent && !productIntent &&
    (gitHygiene || selected.workflow === maintenanceRoute.workflow));
  if (repositoryMaintenance) selected = maintenanceRoute;
  else if (selected === maintenanceRoute) {
    selected = workflowScores.find(route => route !== maintenanceRoute && route.score > 0) ||
      workflowScores.find(route => route.workflow === rules.fallback_workflow) || selected;
  }
  const features = repositoryMaintenance ? [] : reconciliationRequest
    ? [require("../../spec-engine/src/lifecycle").featureStatus(projectRoot, reconciliationRequest.feature)]
    : listFeatures(projectRoot);
  const namedFeatures = features.filter((feature) => new RegExp(`(^|[^a-z0-9-])${feature.id}(?=$|[^a-z0-9-])`, "i").test(task));
  const boundedRepair = selected.workflow === "resolve-bug" && !namedFeatures.length &&
    !specificationIntent && !productIntent &&
    /\b(?:fix|repair|correct|correction|correccion|corrige\w*|corregir|arregla\w*|arreglar)\b/.test(actionable) &&
    !/\b(?:feature|funcionalidad|capacidad|endpoint|contract|contrato)\b/.test(actionable) &&
    !/\b(?:add|create|develop|build|anade\w*|agrega\w*|crea\w*|desarrolla\w*)\b/.test(actionable) &&
    !/\b(?:and|then|also|y|luego|tambien)\s+(?:implement\w*|programa\w*|update\w*|change|modify|actualiza\w*|cambia\w*|modifica\w*)\b/.test(actionable) &&
    /(?:^|[\s([{])(?:\.\/)?[a-z0-9_.-]+[\\/][a-z0-9_./\\-]+/i.test(actionable);
  let activeFeatures = namedFeatures.length ? namedFeatures
    : !startupRequest && !boundedRepair && features.length === 1 ? features : [];
  const explicitPhase = actionable.match(/\b(?:please\s+)?(?:create|generate|write|crea\w*|genera\w*|prepara\w*)(?:\s*\/\s*(?:create|generate|write|crea\w*|genera\w*|prepara\w*))*\s+(?:(?:only|solo|unicamente)\s+)?(?:(?:el|la|un|una|the|a|an)\s+)?(?:(?:borrador\s+de(?:l)?|draft\s+of(?:\s+the)?)\s+)?(?:(?:technical|tecnico|tecnica)\s+)?(plan|tasks|tareas)(?:\s+(?:technical|tecnico|tecnica))?\b/)?.[1] || null;
  const explicitImplementation = activeFeatures.length && /^\s*(?:please\s+)?(?:implement\w*|programa\w*|build)\b/.test(actionable);
  const unscopedFeatureRequest = features.length === 0 && selected.workflow === "deliver-feature" &&
    /\b(?:implement\w*|programa\w*|build|create|add|develop|desarroll\w*|crear|añadir|agregar)\b/.test(actionable) &&
    /\b(?:feature|funcionalidad|capacidad)\b/.test(actionable);
  const specificationTask = Boolean(reconciliationRequest) || unscopedFeatureRequest || (
    specificationIntent && !explicitPhase && !explicitImplementation
  );
  const reconciliation = reconciliationRequest && specificationTask
    ? require("../../spec-engine/src/decision-reconciliation").prepareReconciliation(projectRoot, task, reconciliationRequest)
    : null;
  const requestedStage = readOnly || repositoryMaintenance || boundedRepair ? "review"
    : unscopedFeatureRequest ? "specification"
    : explicitPhase ? (explicitPhase === "tareas" ? "tasks" : explicitPhase)
    : explicitImplementation ? "implementation" : specificationTask ? "specification"
    : requestsArtifact(task, /\b(?:tasks|tareas)\b/) ? "tasks"
    : requestsArtifact(task, /\bplan\b/) || /\bplanifica\w*\b/.test(actionable) || /^(?:please\s+)?plan\b/.test(actionable) ? "plan"
    : /\b(?:implement|implementa|implementar|implementad|implementes|programa|programar)\b|\bbuild\s+(?:a|an|the|this)\b/.test(actionable) ? "implementation"
    : "review";
  if (["plan", "tasks", "implementation"].includes(requestedStage)) {
    activeFeatures = activeFeatures.map(feature => feature.advancement === "validated"
      ? require("../../spec-engine/src/lifecycle").advanceValidatedStages(projectRoot, feature.id,
        { through: { plan: "specification", tasks: "plan", implementation: "tasks" }[requestedStage] }) : feature);
  }
  if (specificationTask) {
    const specificationRoute = workflowScores.find((route) => route.workflow === "refine-backlog") ||
      workflowScores.find((route) => route.workflow === "understand-project");
    if (!specificationRoute) throw new Error("Specification authoring requires the refine-backlog or understand-project workflow.");
    selected = { ...specificationRoute, score: 1, matches: ["functional-specification-authoring"] };
  } else if (activeFeatures.length && ["plan", "tasks"].includes(requestedStage)) {
    const phaseWorkflow = requestedStage === "plan" ? "change-architecture" : "refine-backlog";
    const phaseRoute = workflowScores.find((route) => route.workflow === phaseWorkflow);
    if (phaseRoute) selected = { ...phaseRoute, score: 1, matches: [`specification-phase-${requestedStage}`] };
  } else if (activeFeatures.length && requestedStage === "implementation") {
    const deliveryRoute = workflowScores.find(route => route.workflow === "deliver-feature");
    if (!deliveryRoute) throw new Error("Canonical implementation requires the deliver-feature workflow.");
    selected = { ...deliveryRoute, score: 1, matches: ["specification-phase-implementation"] };
  }
  const projectSpecs = repositoryMaintenance || reconciliation ? [] : listProjectSpecifications(projectRoot);
  const allApprovedSpecs = projectSpecs.filter(spec => spec.status === "approved");
  const historicalPaths = new Set(require("../../spec-engine/src/supersession").readSupersessions(projectRoot).length
    ? require("../../spec-engine/src/lifecycle").canonicalArtifacts(projectRoot)
      .filter(item => ["historical-specification", "mixed-specification"].includes(item.authority)).map(item => item.path)
    : []);
  const applicableHistoricalSource = sourcePath => !historicalPaths.has(sourcePath) || taskNamesSource(task, sourcePath);
  const startupExcludedPrefixes = startupRequest ? projectSpecs
    .filter(spec => ["approved", "ready-for-implementation", "approved-unverified", "approval-stale"].includes(spec.status))
    .filter(spec => !new RegExp(`(^|[^a-z0-9-])${spec.slug}(?=$|[^a-z0-9-])`, "i").test(task) &&
      ![spec.atomic_case ? spec.path : `${path.posix.dirname(spec.path)}/`,
        ...(features.find(feature => feature.id === spec.slug)?.case_reviews || []).map(item => item.path)]
        .some(file => task.replace(/\\/g, "/").includes(file)))
    .flatMap(spec => [spec.atomic_case ? spec.path : `${path.posix.dirname(spec.path)}/`,
      ...(features.find(feature => feature.id === spec.slug)?.case_reviews || []).map(item => item.path)]) : [];
  const excludedStartupSource = sourcePath => startupExcludedPrefixes.some(prefix => sourcePath.startsWith(prefix));
  const applicableStartupSource = sourcePath => !excludedStartupSource(sourcePath);
  const specialistScores = rules.specialists.map((specialist, index) => ({
    ...specialist,
    ...scoreKeywords(normalizedTask, specialist.keywords),
    order: index,
  })).filter((specialist) => catalog.agents.some((agent) => agent.id === specialist.agent))
    .sort((left, right) => right.score - left.score || left.order - right.order);
  const projectAgentId = detectedTechnologyIds.has("angular") ||
    detectedTechnologyIds.has("react") || detectedTechnologyIds.has("vue")
    ? "frontend"
    : catalog.project_stack?.has_code_signals ? "backend" : null;
  const preferredProjectAgent = selected.workflow === "deliver-feature" &&
    catalog.agents.some((agent) => agent.id === projectAgentId)
    ? projectAgentId
    : null;
  const agentId = specificationTask && catalog.agents.some((agent) => agent.id === "product") ? "product"
    : specificationTask ? "orchestrator"
    : databaseRecoveryRoute ? "database"
    : repositoryMaintenance || selected.workflow === "evaluate-agent-assets" ? selected.agent
    : specialistScores[0]?.score > 0
    ? specialistScores[0].agent
    : preferredProjectAgent ||
      (catalog.agents.some((agent) => agent.id === selected.agent)
        ? selected.agent
        : catalog.agents[0]?.id);
  const agent = catalog.agents.find((item) => item.id === agentId);
  const workflow = catalog.workflows.find((item) => item.id === selected.workflow);
  if (!agent || !workflow) throw new Error(`Catalog is missing route target '${agentId}' or '${selected.workflow}'`);
  const supportingGuidance = (agent.supporting_source_paths ?? []).map((sourcePath) => ({
    source_path: sourcePath,
    guidance: sourceBody(sourcePath, `agents/${agent.id}`),
  }));
  const skillIds = [...new Set([...selected.skills, ...workflow.skills, ...agent.skills,
    ...(specificationTask ? ["requirements-discovery"] : [])])];
  const skills = skillIds.map((id) => {
    const skill = catalog.skills.find((item) => item.id === id);
    if (!skill) throw new Error(`Catalog is missing routed skill '${id}'`);
    return {
      id: skill.id,
      description: skill.description,
      procedure: skill.procedure || [],
      guidance: skill.source_path ? sourceBody(skill.source_path, `skills/${skill.id}`) : null,
    };
  });
  const normalizedTaskTerms = new Set(normalizedTask.split(/[^a-z0-9+#.]+/).filter(Boolean));
  const matchesTechnology = (keywords = []) => keywords.some((keyword) => {
    const normalizedKeyword = normalize(keyword);
    return normalizedTask.includes(normalizedKeyword) || normalizedTaskTerms.has(normalizedKeyword);
  });
  const contextualPatternIds = catalog.patterns
    .filter((pattern) => matchesTechnology(pattern.technology_keywords ?? []))
    .map((pattern) => pattern.id);
  const patternIds = [...new Set([
    ...(workflow.patterns || []),
    ...(agent.patterns || []),
    ...contextualPatternIds,
  ])];
  const patterns = patternIds.map((id) => {
    const pattern = catalog.patterns.find((item) => item.id === id);
    if (!pattern) throw new Error(`Catalog is missing workflow pattern '${id}'`);
    return {
      id: pattern.id,
      description: pattern.description,
      guidance: pattern.source_path ? sourceBody(pattern.source_path, `patterns/${pattern.id}`) : null,
    };
  });
  const playbooks = catalog.playbooks
    .filter((item) => item.workflows.includes(workflow.id) && matchesTechnology(item.technology_keywords))
    .map((item) => ({
      id: item.id,
      description: item.description,
      path: item.path,
      workflows: item.workflows,
      guidance: sourceBody(item.path, `playbooks/${item.id}`),
    }));
  const scorecards = catalog.scorecards
    .filter((item) => item.id === "engineering-response-quality" ||
      matchesTechnology(item.technology_keywords))
    .map(({ id, description, criteria }) => ({ id, description, criteria }));
  const evalCases = catalog.eval_cases
    .filter((item) => item.id === "evidence-grounding" ||
      matchesTechnology(item.technology_keywords))
    .map(({ id, description, scorecard, asset_ids, expected_behaviors, forbidden_behaviors }) => ({
      id,
      description,
      scorecard,
      ...(asset_ids ? { asset_ids } : {}),
      expected_behaviors,
      forbidden_behaviors,
    }));
  const promptExamples = catalog.prompt_examples
    .filter((item) => matchesTechnology(item.technology_keywords))
    .map((item) => ({
      id: item.id,
      description: item.description,
      source_path: item.path,
      example: sourceBody(item.path, `prompt_examples/${item.id}`),
    }));
  const memories = reconciliation ? [] : observeLayer(projectRoot, "memory", () => {
    const matches = searchMemory(projectRoot, task, limit);
    const current = matches.filter(entry => entry.evidence_status.some(evidence => evidence.status === "current"));
    return { matches, current };
  }, result => ({
    consulted: true, retrieval: "local-memory-search", candidate_count: result.matches.length,
    selected_count: result.current.length, excluded_stale_count: result.matches.length - result.current.length,
    selected_ids: result.current.map(entry => entry.id),
  })).current;
  if (reconciliation) recordEvent(projectRoot, { event_name: "context.layer.completed",
    attributes: { layer: "memory", consulted: false, outcome: "not-applicable",
      reason: "Bounded decision reconciliation uses only the explicitly selected specification artifacts." } });
  let knowledge = [];
  const knowledgeIndex = path.join(projectRoot, ".mcpee/indexes/knowledge-index.json");
  if (reconciliation) {
    knowledge = reconciliation.files.map(file => ({
      source_path: file.path, sha256: file.sha256, selection: "explicit-task-path",
    }));
  } else if (fs.existsSync(knowledgeIndex)) {
    knowledge = observeLayer(projectRoot, "knowledge.lexical", () => selectTaskKnowledge(projectRoot, task, limit, specificationTask, repositoryMaintenance)
      .filter(source => (!startupRequest || applicableStartupSource(source.source_path) || source.selection === "explicit-task-path") &&
        applicableHistoricalSource(source.source_path)),
      result => ({ consulted: true, retrieval: "lexical", selected_count: result.length,
        explicit_source_count: result.filter(item => item.selection === "explicit-task-path").length,
        selected_sources: result.map(item => item.source_path) })).map((result) => ({
      source_path: result.source_path,
      normalized_path: result.normalized_path,
      sha256: result.sha256,
      score: result.score,
      ...(result.selection ? { selection: result.selection } : {}),
    }));
  } else {
    recordEvent(projectRoot, { event_name: "context.layer.completed",
      attributes: { layer: "knowledge.lexical", consulted: false, outcome: "unavailable", reason: "Local knowledge index is missing." } });
  }
  const explicitSources = knowledge.filter(item => item.selection === "explicit-task-path");
  const matchingGuidance = catalog.technical_guidance.filter(item =>
    item.technology_keywords.some(keyword => {
      const escaped = normalize(keyword).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const prefix = keyword.startsWith(".") ? "" : "(^|[^a-z0-9_])";
      return new RegExp(`${prefix}${escaped}(?=$|[^a-z0-9_])`).test(normalizedTask);
    }) || explicitSources.some(source =>
      item.apply_to.some(glob => path.posix.matchesGlob(source.source_path.replace(/\\/g, "/"), glob))));
  const detectedGuidance = new Set(catalog.project_stack?.assets?.technical_guidance || []);
  const technicalGuidance = (repositoryMaintenance ? matchingGuidance : matchingGuidance.length ? matchingGuidance
    : catalog.technical_guidance.filter((item) => detectedGuidance.has(item.id)))
    .map(item => ({
      id: item.id,
      description: item.description,
      technologies: item.technologies,
      apply_to: item.apply_to,
      source_path: item.source_path,
      guidance: sourceBody(item.source_path, `technical_guidance/${item.id}`),
    }));
  const unifiedGraphPath = path.join(projectRoot, GRAPH_PATH);
  const unifiedGraphStatus = fs.existsSync(unifiedGraphPath) ? "ready" : "not-synchronized";
  const unifiedMatches = !repositoryMaintenance && !authoringScope && !reconciliation && fs.existsSync(unifiedGraphPath)
    ? observeLayer(projectRoot, "graph.unified", () => searchUnifiedGraph(projectRoot, task, limit),
      result => ({ consulted: true, selected_count: result.length })).map((match) => ({ ...match, graph: "unified" }))
    : [];
  const documentationOnly = catalog.project_stack?.has_code_signals === false;
  const structuredAuthoring = specificationTask || activeFeatures.length > 0 && ["plan", "tasks"].includes(requestedStage);
  const workflowDoesNotRequireCodeGraph = CODEGRAPH_OPTIONAL_WORKFLOWS.has(selected.workflow);
  const codeGraphSearchRequested = /\b(?:search|query|explore|trace|busca\w*|consulta\w*|explora\w*|traza\w*)\b.{0,40}\b(?:codegraph|code graph)\b|\b(?:codegraph|code graph)\b.{0,40}\b(?:search|query|explore|trace|busca\w*|consulta\w*|explora\w*|traza\w*)\b|\b(?:search|query|explore|trace|find|busca\w*|consulta\w*|explora\w*|traza\w*)\b.{0,40}\b(?:symbols?|call graph|class hierarchy|references?|simbolos?|grafo de llamadas|jerarquia de clases|referencias?)\b|\b(?:symbol search|symbol references|call graph|class hierarchy|grafo de llamadas|jerarquia de clases)\b/i
    .test(intentText);
  const codeGraphNotApplicable = repositoryMaintenance || documentationOnly || structuredAuthoring ||
    workflowDoesNotRequireCodeGraph;
  const skipCodeGraph = codeGraphNotApplicable && !codeGraphSearchRequested;
  const codeGraphState = skipCodeGraph ? null : readCodeGraphState(projectRoot);
  const codeGraphReady = codeGraphState?.status === "ready";
  if (!codeGraphReady && !skipCodeGraph) {
    recordEvent(projectRoot, { event_name: "context.layer.completed",
      attributes: { layer: "graph.codegraph", consulted: false,
        outcome: codeGraphSearchRequested ? "failure" : "unavailable",
        reason: codeGraphSearchRequested ? "This task explicitly requires CodeGraph symbol search, but its local index is not ready."
          : "CodeGraph is unavailable; routing continues with local lexical and unified evidence." } });
    if (codeGraphSearchRequested) {
      throw new Error("This task requires CodeGraph symbol search, but its local index is not ready; run mcpee init or mcpee sync.");
    }
  }
  const codeGraphMatches = codeGraphReady
    ? observeLayer(projectRoot, "graph.codegraph", () => searchCodeGraph(projectRoot, task, limit),
      result => ({ consulted: true, selected_count: result.length })) : [];
  if (repositoryMaintenance && !codeGraphSearchRequested) recordEvent(projectRoot, { event_name: "context.layer.completed",
    attributes: { layer: "graph.codegraph", consulted: false, outcome: "not-applicable", reason: "Repository-only maintenance uses direct repository evidence, not application code search." } });
  else if (documentationOnly && !codeGraphSearchRequested) recordEvent(projectRoot, { event_name: "context.layer.completed",
    attributes: { layer: "graph.codegraph", consulted: false, outcome: "not-applicable", reason: "This project has no application code to search; documentation-only discovery and architecture do not require a code index." } });
  else if (structuredAuthoring && !codeGraphSearchRequested) recordEvent(projectRoot, { event_name: "context.layer.completed",
    attributes: { layer: "graph.codegraph", consulted: false, outcome: "not-applicable",
      reason: "Read-only specification/plan/task authoring uses the current source inventory and unified evidence graph." } });
  else if (workflowDoesNotRequireCodeGraph && !codeGraphSearchRequested) recordEvent(projectRoot, { event_name: "context.layer.completed",
    attributes: { layer: "graph.codegraph", consulted: false, outcome: "not-applicable",
      reason: `The ${selected.workflow} workflow does not require source-code search.` } });
  const graphifyState = reconciliation ? null : readGraphifyState(projectRoot);
  const graphifyMatches = !repositoryMaintenance && !authoringScope && !reconciliation && graphifyState?.status === "ready"
    ? observeLayer(projectRoot, "graph.graphify", () => searchGraphify(projectRoot, task, limit),
      result => ({ consulted: true, selected_count: result.length }))
    : [];
  for (const [layer, ready] of [
    ["graph.unified", unifiedGraphStatus === "ready"],
    ["graph.graphify", graphifyState?.status === "ready"],
  ]) {
    if (repositoryMaintenance || authoringScope || reconciliation) recordEvent(projectRoot, { event_name: "context.layer.completed",
      attributes: { layer, consulted: false, outcome: "not-applicable",
        reason: repositoryMaintenance ? "Repository-only maintenance excludes ranked graph context."
          : reconciliation ? "Bounded decision reconciliation excludes unrelated graph context."
            : "Exact source-bound specification scopes exclude unrelated ranked graph context; graphs remain available for reconciliation and implementation." } });
    else if (!ready) recordEvent(projectRoot, { event_name: "context.layer.completed",
      attributes: { layer, consulted: false, outcome: "unavailable", reason: "Local graph is not ready." } });
  }
  const knowledgeGraph = [
    ...unifiedMatches,
    ...codeGraphMatches.map((match) => ({ ...match, graph: "codegraph" })),
    ...graphifyMatches.map((match) => ({ ...match, graph: "graphify" })),
  ].filter(source => (!startupRequest || applicableStartupSource(source.source_path) || taskNamesSource(task, source.source_path)) &&
    applicableHistoricalSource(source.source_path))
    .sort((left, right) => (right.score || 0) - (left.score || 0) ||
      left.source_path.localeCompare(right.source_path) || left.symbol.localeCompare(right.symbol))
    .slice(0, limit);
  const impactPaths = [...new Set([
    ...knowledge.map((source) => source.source_path),
    ...knowledgeGraph.filter((source) => source.graph === "unified").map((source) => source.source_path),
  ])].filter((sourcePath) => !documentationOnly || !isScaffolding(projectRoot, sourcePath)).slice(0, 10);
  const impactPreflight = reconciliation
    ? { status: "not-required", reason: "Bounded specification reconciliation changes no application code.", targets: [], unindexed: [] }
    : repositoryMaintenance && !impactPaths.length
    ? { status: "not-required", reason: "No indexed files were explicitly named; file mutations still receive target-level impact checks.", targets: [], unindexed: [] }
    : analyzeImpacts(projectRoot, impactPaths, { optionalPaths: specificationTask ? [] : impactPaths.filter(sourcePath =>
      !taskNamesSource(task, sourcePath)) });
  if (impactPreflight.stale_sources?.length) {
    const stalePaths = new Set(impactPreflight.stale_sources.flatMap(item => [item.target, item.source_path]));
    for (let index = knowledge.length - 1; index >= 0; index--) {
      if (stalePaths.has(knowledge[index].source_path)) knowledge.splice(index, 1);
    }
    for (let index = knowledgeGraph.length - 1; index >= 0; index--) {
      if (stalePaths.has(knowledgeGraph[index].source_path)) knowledgeGraph.splice(index, 1);
    }
    recordEvent(projectRoot, { event_name: "context.layer.completed",
      attributes: { layer: "impact.preflight", consulted: true, outcome: "stale",
        reason: impactPreflight.reason, stale_source_count: impactPreflight.stale_sources.length } });
  }
  const phaseScoped = ["plan", "tasks", "implementation"].includes(requestedStage);
  const selectedFeatureIds = new Set(activeFeatures.map(feature => feature.id));
  const availableTools = discoverTools(projectRoot).tools
    .filter((tool) => tool.invokable)
    .map((tool) => tool.id);
  const plan = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    task_sha256: crypto.createHash("sha256").update(task).digest("hex"),
    strategy: "deterministic-local-keyword-routing",
    workflow: {
      id: workflow.id,
      description: workflow.description,
      guidance: workflow.source_path ? sourceBody(workflow.source_path, `workflows/${workflow.id}`) : null,
      matched_keywords: selected.matches || [],
      execution_stages: EXECUTION_STAGES,
    },
    project_stack: catalog.project_stack,
    specification_workspace: { ...(repositoryMaintenance || reconciliation ? {} : { path: require("../../spec-engine/src/lifecycle").navigationTarget(projectRoot) }), requested_stage: requestedStage,
      features: activeFeatures, requires_feature_selection: phaseScoped && !startupRequest && features.length > 1 && !namedFeatures.length },
    ...(startupRequest ? { context_excluded_source_prefixes: startupExcludedPrefixes } : {}),
    ...(authoringScope ? { authoring_scope: authoringScope } : {}),
    ...(specificationTask ? { functional_specification: {
      mode: "source-based",
      status: "authoring-required; static discovery is not the deliverable",
      ...(reconciliation ? { reconciliation: {
        feature: reconciliation.feature, decision_id: reconciliation.decision_id,
        case_id: reconciliation.case_id, files: reconciliation.files,
      } } : {}),
    } } : {}),
    agent: {
      id: agent.id,
      description: agent.description,
      guidance: agent.source_path ? sourceBody(agent.source_path, `agents/${agent.id}`) : null,
      supporting_guidance: supportingGuidance,
      focus: agent.focus,
      skills: agent.skills,
      preferred_knowledge: agent.preferred_knowledge,
      tools: agent.tools,
      tool_capabilities: agent.tool_capabilities ?? [],
      collaborates_with: agent.collaborates_with,
      evidence: agent.evidence,
    },
    agent_tools: agent.tools.map((id) => ({ id, available: availableTools.includes(id) })),
    skills,
    patterns,
    playbooks,
    technical_guidance: technicalGuidance,
    scorecards,
    eval_cases: evalCases,
    prompt_examples: promptExamples,
    policies: catalog.policies.map((policy) => policy.id),
    policy_controls: catalog.policies.map(({ id, description, enforcement, evidence }) =>
      ({ id, description, enforcement, evidence })),
    memory: memories.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      evaluation_id: entry.evaluation_id || null,
      evidence: entry.evidence_status.filter((item) => item.status === "current"),
      score: entry.score,
    })),
    knowledge,
    knowledge_graph: knowledgeGraph,
    ...(historicalPaths.size ? { historical_specification_sources: [...new Set([...knowledge, ...knowledgeGraph]
      .map(item => item.source_path).filter(file => historicalPaths.has(file)))] } : {}),
    approved_specs: allApprovedSpecs
      .filter(spec => !startupRequest || !excludedStartupSource(spec.path))
      .filter((spec) => !phaseScoped || features.length <= 1 ||
        activeFeatures.length > 0 && selectedFeatureIds.has(spec.slug))
      .map(({ slug, path: specPath, sha256, bundle_sha256, case_selections }) => ({ slug, path: specPath, sha256,
        ...(bundle_sha256 ? { bundle_sha256 } : {}), ...(case_selections ? { case_selections } : {}) })),
    knowledge_graph_status: {
      unified: unifiedGraphStatus,
      codegraph: repositoryMaintenance && !codeGraphSearchRequested ? "not-applicable-repository-maintenance"
        : documentationOnly && !codeGraphSearchRequested ? "not-applicable-documentation-only"
        : structuredAuthoring && !codeGraphSearchRequested ? "not-applicable-structured-authoring"
        : workflowDoesNotRequireCodeGraph && !codeGraphSearchRequested ? "not-applicable-workflow"
        : codeGraphReady ? codeGraphState.status : "unavailable",
      graphify: graphifyState?.status || "not-synchronized",
    },
    impact_preflight: impactPreflight,
    local_tools: availableTools,
    fallback: selected.score ? null : "No route keyword matched; selected understand-project.",
    execution: "plan-only; no agent or tool was invoked",
  };
  recordEvent(projectRoot, {
    event_name: "routing.plan.created",
    attributes: {
      workflow: workflow.id,
      agent: agent.id,
      task_sha256: plan.task_sha256,
      memory_candidates: memories.length,
      knowledge_candidates: knowledge.length,
      knowledge_graph_candidates: knowledgeGraph.length,
      unified_graph_candidates: unifiedMatches.length,
      codegraph_candidates: codeGraphMatches.length,
      graphify_candidates: graphifyMatches.length,
      impact_targets: impactPreflight.targets.length,
      impact_preflight_status: impactPreflight.status,
      available_tools: availableTools.length,
      fallback: Boolean(plan.fallback),
    },
    payload: {
      task,
      selected: {
        workflow_id: workflow.id,
        agent_id: agent.id,
        skill_ids: skills.map((item) => item.id),
        pattern_ids: patterns.map((item) => item.id),
        knowledge_sources: knowledge.map((item) => item.source_path).filter(Boolean),
        knowledge_graph_sources: knowledgeGraph.map((item) => item.source_path).filter(Boolean),
        memory_ids: memories.map((item) => item.id).filter(Boolean),
        tools: availableTools,
      },
    },
  });
  return plan;
}

module.exports = { routeTask, validateTask, scoreKeywords };
