"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { readCatalog } = require("../packages/copilot-renderer/src/render");
const { routeTask } = require("../packages/routing-engine/src/route");
const { readEvents } = require("../packages/core/src/telemetry");
const { createPrompt, runCopilotTask } = require("../packages/execution-engine/src/copilot");
const { syncProject } = require("../packages/source-engine/src/sync");
const { analyzeImpact, analyzeImpacts } = require("../packages/knowledge-engine/src/unified");

const requests = {
  "analyze-business-rules": "Analyze business rules",
  "deliver-frontend-change": "Review a frontend change",
  "deliver-data-pipeline": "Review a data pipeline",
  "evaluate-ai-feature": "Review an AI feature",
  "understand-project": "Understand the project",
  "ingest-knowledge": "Ingest knowledge",
  "deliver-feature": "Deliver a feature",
  "repository-maintenance": "Prepare a contextual commit",
  "refine-backlog": "Refine the backlog",
  "resolve-bug": "Fix a bug",
  "refactor-code": "Refactor code",
  "change-architecture": "Review architecture",
  "review-security": "Review security",
  "modernize-legacy": "Modernize legacy",
  "synchronize-documentation": "Synchronize documentation",
  "diagnose-operation": "Diagnose operation",
  "evaluate-execution": "Evaluate execution",
  "architecture-challenge": "Challenge architecture",
  "technical-debt-assessment": "Assess technical debt",
  "technical-due-diligence": "Perform technical due diligence",
  "performance-forensics": "Perform performance forensics",
  "create-or-update-work-items": "Update work item",
  "cross-stack-feature-review": "Perform cross-stack review",
  "database-change-with-baseline": "Review a database baseline",
  "design-and-accessibility-gate": "Perform accessibility review",
  "build-and-promote": "Build and promote",
  "deploy-with-approval": "Deploy with approval",
  "respond-to-incident": "Coordinate incident response",
  "close-loop-and-learn": "Close the loop",
  "forensic-assessment": "Perform forensic assessment",
  "validate-change": "Validate change",
  "evaluate-agent-assets": "Evaluate agent assets",
};

test("routing reports obsolete automatic evidence while retaining strict explicit impact checks", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-stale-routing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.mkdirSync(path.join(root, "fixture"));
  const source = "fixture/launch.md";
  fs.writeFileSync(path.join(root, source), "# Launch application\n\nLaunch application locally.\n");
  fs.writeFileSync(path.join(root, "fixture", "guide.md"), "# Launch guide\n\nLaunch application locally.\n");
  syncProject(root, { tools: [], graphify: { installed: false }, generateDocumentation: false, discoverSpecifications: false });
  fs.unlinkSync(path.join(root, source));

  const plan = routeTask(root, "Launch the application locally");
  const incidentalErrors = routeTask(root, "Launch the application locally and report any startup errors");
  assert.equal(incidentalErrors.workflow.id, plan.workflow.id);
  assert.equal(plan.impact_preflight.status, "partial");
  assert.match(plan.impact_preflight.reason, /stale|obsolete/i);
  assert.ok(plan.impact_preflight.targets.some(target => target.target === "fixture/guide.md"));
  assert.equal(plan.knowledge.some(item => item.source_path === source), false);
  assert.equal(plan.knowledge_graph.some(item => item.source_path === source), false);
  assert.match(createPrompt("Launch the application locally", plan), /Automatic impact evidence is stale/);
  assert.ok(readEvents(root).some(event => event.event_name === "context.layer.completed" &&
    event.attributes.layer === "impact.preflight" && event.attributes.outcome === "stale"));
  assert.throws(() => routeTask(root, `Review ${source}`), /does not exist/);
  assert.throws(() => analyzeImpact(root, source), /does not exist/);
  assert.throws(() => analyzeImpacts(root, [source]), /does not exist/);
  assert.equal(analyzeImpacts(root, [source], { optionalPaths: [source] }).status, "unavailable");
  const env = { ...process.env };
  delete env.MCPEE_APPROVAL_BROKER_URL;
  delete env.MCPEE_APPROVAL_BROKER_TOKEN;
  delete env.MCPEE_MCP_TASK_AUTHORIZED;
  const cli = spawnSync(process.execPath, [
    path.join(__dirname, "../packages/cli/bin/mcpee.js"),
    "run", "--project", root, "--task", "Launch the application locally",
  ], { encoding: "utf8", env, timeout: 60000 });
  assert.ifError(cli.error);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /Stale automatic evidence: fixture\/launch\.md/);
  assert.match(cli.stderr, /Grounded retrieval skipped.*stale/);
  assert.match(cli.stderr, /non-interactive approval is denied/);
  assert.doesNotMatch(cli.stdout, /Starting Copilot session/);
  assert.equal(readEvents(root).findLast(event => event.event_name === "mcpee.cli.run.started").attributes.context_mode,
    "grounded-local-evidence");

  const invalid = spawnSync(process.execPath, [
    path.join(__dirname, "../packages/cli/bin/mcpee.js"),
    "run", "--project", root, "--task", "Launch the application locally",
    "--ground-context", "--no-ground-context",
  ], { encoding: "utf8", env, timeout: 60000 });
  assert.equal(invalid.status, 2);
  assert.equal(readEvents(root).findLast(event => event.event_name === "mcpee.cli.run.started").attributes.context_mode,
    "invalid");

  fs.writeFileSync(path.join(root, source), "# Launch application\n\nChanged after synchronization.\n");
  const changed = routeTask(root, "Launch the application locally");
  assert.match(changed.impact_preflight.reason, /stale/);
  assert.equal(changed.knowledge.some(item => item.source_path === source), false);
  assert.throws(() => routeTask(root, `Review ${source}`), /changed after sync/);
  assert.throws(() => routeTask(root, "Draft functional specifications"), /changed after sync/);
  const indexPath = path.join(root, ".mcpee", "indexes", "knowledge-index.json");
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  index.documents = index.documents.filter(document => document.source_path !== source);
  fs.writeFileSync(indexPath, JSON.stringify(index));
  assert.throws(() => routeTask(root, `Review ${source}`), /changed after sync/);
});

test("all catalogue workflows route with their declared skills, guidance and observable selection", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-catalog-routing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const { catalog } = readCatalog();
  assert.deepEqual(Object.keys(requests).sort(), catalog.workflows.map(item => item.id).sort(),
    "new catalogue workflows require an independent request fixture");
  for (const workflow of catalog.workflows) {
    await t.test(workflow.id, () => {
      const plan = routeTask(root, requests[workflow.id]);
      assert.equal(plan.workflow.id, workflow.id);
      assert.ok(plan.workflow.guidance?.trim());
      assert.equal(plan.agent.id, workflow.agent, "ordinary requests retain the workflow's intended role");
      const agent = catalog.agents.find(item => item.id === plan.agent.id);
      if (agent.source_path) assert.ok(plan.agent.guidance?.trim());
      assert.deepEqual(plan.agent.focus, agent.focus);
      const selected = new Set(plan.skills.map(item => item.id));
      for (const id of workflow.skills) assert.ok(selected.has(id), `missing workflow skill: ${id}`);
      for (const skill of plan.skills) {
        const declared = catalog.skills.find(item => item.id === skill.id);
        if (declared.source_path) assert.ok(skill.guidance?.trim(), `missing guidance: ${skill.id}`);
        assert.deepEqual(skill.procedure, declared.procedure || [], `missing procedure: ${skill.id}`);
      }
      assert.equal(plan.execution, "plan-only; no agent or tool was invoked");
      const event = readEvents(root).findLast(item => item.event_name === "routing.plan.created");
      assert.equal(event.attributes.workflow, workflow.id);
      assert.equal(event.attributes.agent, plan.agent.id);
      assert.equal(event.attributes.task_sha256, plan.task_sha256);
      assert.deepEqual(event.payload.selected.skill_ids, plan.skills.map(item => item.id));
    });

  }
  await t.test("asset evaluation uses QA even when the asset's domain names another specialist", () => {
    for (const request of ["Evaluate agent assets", "Evaluate skill quality",
      "Evaluate workflow quality", "Evaluate agent assets for an AI model", "Evaluate agent assets for frontend"]) {
      const plan = routeTask(root, request);
      assert.equal(plan.workflow.id, "evaluate-agent-assets");
      assert.equal(plan.agent.id, "qa");
    }
  });
  await t.test("skill procedures reach the executor prompt, not just the routing report", async () => {
    const request = requests["deliver-feature"];
    const plan = routeTask(root, request);
    let prompt;
    await runCopilotTask(root, request, plan, {
      approved: true,
      clientFactory: () => ({
        async start() {},
        async createSession() {
          return {
            sessionId: "20000000-0000-4000-8000-000000000008",
            on() {},
            async sendAndWait(message) {
              prompt = message.prompt;
              return { data: { content: "Fixture response; no implementation performed." } };
            },
            async disconnect() {},
          };
        },
        async stop() {},
      }),
    });
    for (const skill of plan.skills) {
      for (const step of skill.procedure) assert.ok(prompt.includes(step), `undelivered step: ${skill.id}`);
    }
  });
});

test("repository-only maintenance bypasses product-spec selection and explains the safe commit boundary", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-repository-maintenance-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const featureDirectory = path.join(root, "docs/specifications/proposed/existing-feature");
  fs.mkdirSync(featureDirectory, { recursive: true });
  fs.writeFileSync(path.join(featureDirectory, "spec.md"), "# Existing feature\n");
  const request = "Prepare a contextual commit for the repository cleanup.";
  const plan = routeTask(root, request);
  assert.equal(plan.workflow.id, "repository-maintenance");
  assert.equal(plan.specification_workspace.requested_stage, "review");
  assert.deepEqual(plan.specification_workspace.features, []);
  assert.equal(plan.specification_workspace.requires_feature_selection, false);
  assert.deepEqual(plan.approved_specs, []);
  assert.equal(plan.functional_specification, undefined);
  const prompt = createPrompt(request, plan);
  assert.match(prompt, /does not require a product specification/);
  assert.match(prompt, /never stage the whole worktree/);
  assert.doesNotMatch(prompt, /Start with docs\/README\.md/);

  const retry = routeTask(root, "Feature: repo-operations. This is repository Git-hygiene work, not a product behavior change. Inspect tracked/untracked inventory. Do not fetch, commit, push, or move files. Only edit .gitignore for local operational artifacts. Preserve docs/generated as canonical for generated documentation and approved specs. Report ambiguous new files and deletions.");
  assert.equal(retry.workflow.id, "repository-maintenance");
  assert.equal(retry.agent.id, "orchestrator");
  assert.deepEqual(retry.knowledge_graph, []);
  assert.equal(retry.impact_preflight.status, "not-required");
  for (const task of [
    "Implement existing-feature, then prepare a contextual commit for repository hygiene.",
    "Draft functional specifications for a product change, then prepare a contextual commit for repository hygiene.",
  ]) {
    const mixed = routeTask(root, task);
    assert.notEqual(mixed.workflow.id, "repository-maintenance", task);
    assert.notEqual(mixed.specification_workspace.requested_stage, "review", task);
  }
});

test("bounded defect repairs do not select unrelated feature phases", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-bounded-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.js"), "old content\n");
  for (const slug of ["existing-feature", "another-feature"]) {
    const directory = path.join(root, "docs/specifications/proposed", slug);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "spec.md"), "# Draft\n");
    for (const task of [
      "Implement a fix for the bug in src/app.js",
      "Implementa una corrección del fallo en src/app.js",
    ]) {
      const plan = routeTask(root, task);
      assert.equal(plan.workflow.id, "resolve-bug", task);
      assert.equal(plan.specification_workspace.requested_stage, "review", task);
      assert.deepEqual(plan.specification_workspace.features, [], task);
      assert.equal(plan.specification_workspace.requires_feature_selection, false, task);
      assert.match(createPrompt(task, plan), /bounded defect correction/);
    }
  }
  const task = "Implement a fix for the bug in src/app.js";
  const routed = routeTask(root, task);
  let decision;
  const sessionId = "20000000-0000-4000-8000-000000000009";
  const result = await runCopilotTask(root, task, routed, {
    approved: true,
    interactive: true,
    clientFactory: () => ({
      async start() {},
      async createSession(config) {
        return {
          sessionId,
          async sendAndWait() {
            const input = { toolName: "edit_file", toolArgs: { fileName: "src/app.js" } };
            decision = await config.hooks.onPreToolUse(input, { sessionId });
            assert.equal(decision.permissionDecision, "allow");
            fs.writeFileSync(path.join(root, "src", "app.js"), "fixed content\n");
            await config.hooks.onPostToolUse(input, { sessionId });
            return { data: { content: "Bounded repair completed." } };
          },
          async disconnect() {},
        };
      },
      async stop() {},
    }),
  });
  assert.equal(decision.permissionDecision, "allow");
  assert.deepEqual(result.changedPaths, ["src/app.js"]);
  assert.equal(fs.readFileSync(path.join(root, "src", "app.js"), "utf8"), "fixed content\n");
  const featureRequest = routeTask(root, "Implement existing-feature and fix its bug in src/app.js");
  assert.equal(featureRequest.specification_workspace.requested_stage, "implementation");
  assert.deepEqual(featureRequest.specification_workspace.features.map(feature => feature.id), ["existing-feature"]);
  await assert.rejects(runCopilotTask(root, "Implement existing-feature and fix its bug in src/app.js", featureRequest, {
    approved: true,
  }), /unvalidated manual draft/);
  for (const productTask of [
    "Implement a fix for the endpoint bug in src/app.js",
    "Implement a fix for the bug in src/app.js and add authentication",
    "Implement a fix for the bug in src/app.js and update security policy",
  ]) {
    const productRequest = routeTask(root, productTask);
    assert.equal(productRequest.specification_workspace.requested_stage, "implementation", productTask);
    assert.equal(productRequest.specification_workspace.requires_feature_selection, true, productTask);
  }
});

test("knowledge ingestion works without CodeGraph in projects that contain application code", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-ingest-without-codegraph-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/app.js"), "export const app = true;\n");
  syncProject(root, { tools: [], graphify: { installed: false },
    generateDocumentation: false, discoverSpecifications: false });

  const plan = routeTask(root, "Index local knowledge sources");

  assert.equal(plan.workflow.id, "ingest-knowledge");
  assert.equal(plan.project_stack.has_code_signals, true);
  assert.equal(plan.knowledge_graph_status.codegraph, "not-applicable-workflow");
  assert.ok(readEvents(root).some(event => event.event_name === "context.layer.completed" &&
    event.attributes.layer === "graph.codegraph" &&
    event.attributes.outcome === "not-applicable" &&
    /does not require source-code search/.test(event.attributes.reason)));
  const bugFix = routeTask(root, "Fix bug in src/app.js");
  assert.equal(bugFix.workflow.id, "resolve-bug");
  assert.equal(bugFix.knowledge_graph_status.codegraph, "unavailable");
  assert.equal(bugFix.impact_preflight.status, "ready");
  assert.ok(readEvents(root).some(event => event.event_name === "context.layer.completed" &&
    event.attributes.layer === "graph.codegraph" &&
    event.attributes.outcome === "unavailable" &&
    /routing continues with local lexical and unified evidence/.test(event.attributes.reason)));
  const startup = routeTask(root, "Launch the application locally and report any startup errors");
  assert.notEqual(startup.workflow.id, "resolve-bug");
  assert.equal(startup.knowledge_graph_status.codegraph, "unavailable");
  assert.equal(startup.impact_preflight.status, "ready");
  assert.throws(() => routeTask(root, "Search CodeGraph for files in src/app.js"),
    /requires CodeGraph symbol search/);
  assert.throws(() => routeTask(root, "Busca los símbolos de src/app.js"),
    /requires CodeGraph symbol search/);
});
