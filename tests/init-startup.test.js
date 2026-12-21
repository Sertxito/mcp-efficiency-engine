"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

test("startup recognizes application and infrastructure code without treating a package manifest as code", t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mcpee-startup-code-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { detectProjectCapabilities } = require("../packages/copilot-renderer/src/project-capabilities");
  const { catalog } = require("../packages/copilot-renderer/src/render").readCatalog();
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { express: "*" } }));
  assert.deepEqual(detectProjectCapabilities(root, catalog).startup_code_evidence_files, []);
  for (const file of ["main.tf", "main.bicep", "query.sql", "script.ps1", "index.html", "style.css", "app.m"]) {
    fs.writeFileSync(path.join(root, file), "");
  }
  assert.deepEqual(detectProjectCapabilities(root, catalog).startup_code_evidence_files,
    ["app.m", "index.html", "main.bicep", "main.tf", "query.sql", "script.ps1", "style.css"]);
});

test("startup is fixed across retries and completed init; local indexing creates evidence", async t => {
  const root = path.join(__dirname, "..", `.startup-test-${crypto.randomUUID()}`);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tools = require("../packages/tool-manager/src/tools");
  const graph = require("../packages/knowledge-engine/src/codegraph");
  const authoring = require("../packages/spec-engine/src/brownfield-authoring");
  tools.installCatalogTools = async () => ({ results: [] });
  graph.updateCodeGraph = () => ({
    status: "ready", operation: "fixture", summary: {}, mcp: { status: "unchanged" },
  });
  let calls = 0;
  let fail = false;
  authoring.authorBrownfield = async () => {
    calls += 1;
    return { status: fail ? "blocked" : "completed", exitCode: fail ? 1 : 0,
      scopes: [{ id: "orders" }], report: "fixture" };
  };
  const { run } = require("../packages/cli/src/cli");
  const { syncProject, searchKnowledge } = require("../packages/source-engine/src/sync");
  const args = project => ["init", "--project", project, "--skip-tool-install", "--embeddings", "none"];
  const state = project => JSON.parse(fs.readFileSync(path.join(project, ".mcpee", "state", "project.json")));
  const makeProject = name => { const project = path.join(root, name); fs.mkdirSync(project); return project; };
  const addCode = project => {
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(project, "src", "orders.js"), "function listOrders() { return 'fresh evidence'; }\n");
  };

  const green = makeProject("green");
  fs.writeFileSync(path.join(green, "package.json"), JSON.stringify({ name: "no-code", dependencies: { express: "*" } }));
  assert.equal(await run(args(green)), 0);
  assert.deepEqual([state(green).startup.mode, state(green).startup.status], ["greenfield", "completed"]);
  addCode(green);
  fs.writeFileSync(path.join(green, "mcpee.config.yml"), "project:\n  mode: greenfield\n");
  const sync = syncProject(green, { tools: [], graphify: { installed: false } });
  assert.equal(sync.specifications.status, "created");
  assert.ok(searchKnowledge(green, "fresh evidence").some(item => item.source_path === "src/orders.js"));
  assert.equal(await run(args(green)), 0);
  assert.equal(calls, 0);
  assert.equal(state(green).startup.mode, "greenfield");

  const brown = makeProject("brown");
  addCode(brown);
  fail = true;
  assert.equal(await run(args(brown)), 1);
  assert.deepEqual([state(brown).startup.mode, state(brown).startup.status], ["brownfield", "pending"]);
  fs.writeFileSync(path.join(brown, "mcpee.config.yml"), "project:\n  mode: greenfield\n");
  fail = false;
  assert.equal(await run(args(brown)), 0);
  assert.equal(state(brown).startup.status, "completed");
  assert.equal(calls, 2);
  assert.equal(await run(args(brown)), 0);
  assert.equal(calls, 2);

  const configuredGreen = makeProject("configured-green");
  fs.writeFileSync(path.join(configuredGreen, "main.tf"), "resource \"example\" \"orders\" {}\n");
  fs.writeFileSync(path.join(configuredGreen, "mcpee.config.yml"), "project:\n  mode: greenfield\n");
  assert.equal(await run(args(configuredGreen)), 0);
  assert.equal(state(configuredGreen).startup.mode, "brownfield");
  assert.equal(calls, 3);

  const configuredBrown = makeProject("configured-brown");
  fs.writeFileSync(path.join(configuredBrown, "mcpee.config.yml"), "project:\n  mode: brownfield\n");
  fs.writeFileSync(path.join(configuredBrown, "requirements.md"), "# Orders\n\nUsers can submit orders.\n");
  assert.equal(await run(args(configuredBrown)), 0);
  assert.equal(state(configuredBrown).startup.mode, "greenfield");
  assert.equal(calls, 3);

  const preparedBrown = makeProject("prepared-brown");
  addCode(preparedBrown);
  assert.equal(await run([...args(preparedBrown), "--prepare-only"]), 0);
  assert.deepEqual([state(preparedBrown).startup.mode, state(preparedBrown).startup.status], ["brownfield", "pending"]);
  assert.equal(calls, 3);
  assert.equal(await run(args(preparedBrown)), 0);
  assert.equal(state(preparedBrown).startup.status, "completed");
  assert.equal(calls, 4);

  const legacy = makeProject("legacy");
  addCode(legacy);
  require("../packages/core/src/project").initializeProject(legacy);
  assert.equal(await run(args(legacy)), 0);
  assert.equal(calls, 4);
});

test("sync requests incremental proposals and denies unattended source transfer", async t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mcpee-sync-approval-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  require("../packages/core/src/project").initializeProject(root);
  fs.writeFileSync(path.join(root, "requirements.md"), "# Orders\nVisitors can list orders.\n");
  const authoring = require("../packages/spec-engine/src/brownfield-authoring");
  const original = authoring.authorBrownfield;
  t.after(() => { authoring.authorBrownfield = original; });
  let called = false;
  authoring.authorBrownfield = async (project, options) => {
    called = true;
    assert.equal(project, root);
    assert.equal(options.incremental, true);
    assert.equal(await options.authorizeScope({
      sources: [{ path: "requirements.md", bytes: 42 }], context_sources: [],
    }, { workflow: { id: "refine-backlog" }, agent: { id: "product" }, memory: [],
      knowledge: [], knowledge_graph: [] }, null), false);
    return { status: "partial", exitCode: 1, scopes: [], report: "fixture" };
  };
  assert.equal(await require("../packages/cli/src/cli").run(["sync", "--index-only", "--project", root]), 0);
  assert.equal(called, false);
  assert.equal(await require("../packages/cli/src/cli").run(["sync", "--project", root]), 1);
  assert.equal(called, true);
});
