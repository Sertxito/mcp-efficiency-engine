"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { syncProject, searchKnowledge, searchKnowledgeVector } = require("../packages/source-engine/src/sync");
const { buildEmbeddingIndex, searchGroundedContext } = require("../packages/source-engine/src/embeddings");

test("incremental planning excludes generated harness documents after repeated sync", t => {
  const root = path.join(__dirname, `../.sync-test-${crypto.randomUUID()}`);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.writeFileSync(path.join(root, "requirements.md"), "# Orders\nVisitors can list orders.\n");
  const options = { tools: [], graphify: { installed: false } };
  syncProject(root, options);
  syncProject(root, options);
  const { buildSpecificationScopes, withSpecificationScopePlanning } = require("../packages/spec-engine/src/scopes");
  const plan = withSpecificationScopePlanning(root, () => buildSpecificationScopes(root), { incremental: true });
  assert.deepEqual(plan.scopes.flatMap(scope => scope.sources.map(source => source.path)), ["requirements.md"]);
});

test("sync indexes changes and creates non-authoritative evidence regardless of startup mode", t => {
  const root = path.join(__dirname, `../.sync-test-${crypto.randomUUID()}`);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const approved = path.join(root, "docs", "specifications", "approved");
  const approvedBefore = fs.existsSync(approved) ? fs.readdirSync(approved, { recursive: true }).sort() : null;
  fs.writeFileSync(path.join(root, "mcpee.config.yml"), "project:\n  mode: greenfield\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "orders.js"), "function listOrders() { return []; }\n");
  const options = { tools: [], graphify: { installed: false }, generateDocumentation: false };
  const result = syncProject(root, options);
  assert.equal(result.specifications.status, "created");
  assert.ok(result.sources.some(source => source.path === "src/orders.js"));
  const evidence = path.join(root, "docs", "generated", "specification-evidence");
  assert.equal(fs.existsSync(evidence), true);
  fs.mkdirSync(evidence, { recursive: true });
  const legacy = path.join(evidence, "existing.md");
  fs.writeFileSync(legacy, "Earlier evidence\n");
  fs.writeFileSync(path.join(root, "src", "orders.js"), "function listOrders() { return ['new']; }\n");
  const changed = syncProject(root, options);
  assert.equal(changed.specifications.status, "created");
  assert.notEqual(changed.specifications.indexPath, result.specifications.indexPath);
  assert.equal(fs.readFileSync(legacy, "utf8"), "Earlier evidence\n");
  assert.deepEqual(fs.existsSync(approved) ? fs.readdirSync(approved, { recursive: true }).sort() : null, approvedBefore);
  fs.writeFileSync(path.join(root, "mcpee.config.yml"), "project:\n  mode: brownfield\n");
  assert.ok(["created", "preserved"].includes(syncProject(root, options).specifications.status));
  fs.writeFileSync(path.join(root, "mcpee.config.yml"), "project:\n  mode: invalid\n");
  assert.throws(() => syncProject(root, options), /project\.mode must be greenfield or brownfield/);
});

test("sync preserves exact lexical postings, freshness, ignore rules and artifact ownership", (t) => {
  const root = path.join(__dirname, `../.sync-test-${crypto.randomUUID()}`);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.writeFileSync(path.join(root, "mcpee.config.yml"), [
    "knowledge:", "  sourceRoots:", "    - fixture", "  ignore:",
    "    - fixture/skip-*", "    - ignored", "",
  ].join("\n"));
  fs.mkdirSync(path.join(root, "fixture", "ignored"), { recursive: true });
  fs.mkdirSync(path.join(root, "fixture", ".next", "dev"), { recursive: true });
  fs.writeFileSync(path.join(root, "fixture", ".next", "dev", "chunk.js"), "generated");
  fs.writeFileSync(path.join(root, "fixture", "skip-me.md"), "excluded");
  fs.writeFileSync(path.join(root, "fixture", "ignored", "ignored.md"), "excluded");
  fs.writeFileSync(path.join(root, "fixture", ".env"), "excluded secret");
  const a = path.join(root, "fixture", "a.md");
  fs.writeFileSync(a, "# Alpha\n\nzebra zebra __proto__ éléphant\n");
  fs.writeFileSync(path.join(root, "fixture", "b.md"), "# Beta\n\nzebra other\n");
  const options = { tools: [], graphify: { installed: false }, generateDocumentation: false, discoverSpecifications: false };
  const first = syncProject(root, options);
  assert.deepEqual(first.sources.map((source) => source.path), ["fixture/a.md", "fixture/b.md"]);
  const indexPath = path.join(root, ".mcpee", "indexes", "knowledge-index.json");
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const aId = crypto.createHash("sha256").update("fixture/a.md").digest("hex").slice(0, 24);
  const bId = crypto.createHash("sha256").update("fixture/b.md").digest("hex").slice(0, 24);
  assert.deepEqual(index.postings.zebra, [{ source_id: aId, frequency: 2 }, { source_id: bId, frequency: 1 }]);
  assert.deepEqual(index.postings.__proto__, [{ source_id: aId, frequency: 1 }]);
  assert.deepEqual(index.postings["éléphant"], [{ source_id: aId, frequency: 1 }]);
  const again = syncProject(root, options);
  assert.equal(again.counts.unchanged, 2);
  const warmIndex = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  delete index.generated_at;
  delete warmIndex.generated_at;
  assert.deepEqual(warmIndex, index);

  const originalTime = fs.statSync(a);
  fs.writeFileSync(a, "# Alpha\n\nupdated evidence\n");
  fs.utimesSync(a, originalTime.atime, originalTime.mtime);
  const changed = syncProject(root, options);
  assert.equal(changed.counts.processed, 1);
  assert.deepEqual(searchKnowledge(root, "updated").map((item) => item.source_path), ["fixture/a.md"]);
  const source = changed.sources.find((item) => item.path === "fixture/a.md");
  const normalizedPath = path.join(root, source.normalized_path);
  fs.appendFileSync(normalizedPath, "\ntampered\n");
  assert.equal(syncProject(root, options).counts.processed, 1);
  assert.equal(searchKnowledge(root, "tampered").length, 0);

  const tracePath = path.join(root, source.traceability_path);
  const trace = JSON.parse(fs.readFileSync(tracePath, "utf8"));
  trace.derived.extracted_sha256 = "tampered";
  fs.writeFileSync(tracePath, JSON.stringify(trace));
  assert.equal(syncProject(root, options).counts.processed, 1);
  const rebuiltTrace = JSON.parse(fs.readFileSync(tracePath, "utf8"));
  assert.equal(rebuiltTrace.derived.extracted_sha256,
    crypto.createHash("sha256").update(fs.readFileSync(path.join(root, source.extracted_path))).digest("hex"));

  const extractedPath = path.join(root, source.extracted_path);
  fs.writeFileSync(extractedPath, '{"generated_by":"someone-else"}');
  const failed = syncProject(root, options);
  assert.equal(failed.counts.failed, 1);
  assert.match(failed.sources.find((item) => item.path === "fixture/a.md").error, /non-MCPEE/);
  assert.equal(fs.readFileSync(extractedPath, "utf8"), '{"generated_by":"someone-else"}');
  assert.equal(searchKnowledge(root, "updated").length, 0);
  const state = JSON.parse(fs.readFileSync(path.join(root, ".mcpee", "state", "project.json"), "utf8"));
  assert.equal(state.inventory.status, "completed-with-errors");
});

test("knowledge retrieval excludes changed or deleted sources before the next sync", async (t) => {
  const root = path.join(__dirname, `../.sync-test-${crypto.randomUUID()}`);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const source = path.join(root, "knowledge/sources/business/freshness.md");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "# Risk signals\n\nThe amber signal identifies delayed settlement.\n");
  syncProject(root, { tools: [], graphify: { installed: false }, generateDocumentation: false });

  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.method === "GET" && request.url === "/api/tags") {
        response.end(JSON.stringify({ models: [{ name: "embeddinggemma:latest" }] }));
        return;
      }
      if (request.method === "POST" && request.url === "/api/embed") {
        const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.end(JSON.stringify({
          embeddings: input.map((text) => /amber/i.test(text) ? [1, 0, 0] : [0, 1, 0]),
        }));
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const originalHost = process.env.MCPEE_OLLAMA_HOST;
  process.env.MCPEE_OLLAMA_HOST = `http://127.0.0.1:${server.address().port}`;
  try {
    await buildEmbeddingIndex(root);
    const initialContext = await searchGroundedContext(root, "amber signal", { maxTokens: 512 });
    assert.equal(initialContext.vector_search_performed, true);
    assert.ok(initialContext.evidence.length > 0);

    const original = fs.statSync(source);
    fs.writeFileSync(source, "# Risk signals\n\nThe azure signal identifies delayed settlement.\n");
    fs.utimesSync(source, original.atime, original.mtime);
    assert.equal(searchKnowledge(root, "amber signal").length, 0);
    assert.equal(searchKnowledgeVector(root, "amber signal").length, 0);
    const changedContext = await searchGroundedContext(root, "amber signal", { maxTokens: 512 });
    assert.equal(changedContext.evidence.length, 0, JSON.stringify(changedContext.evidence));
    assert.doesNotMatch(changedContext.context, /amber signal identifies delayed settlement/);

    fs.unlinkSync(source);
    assert.equal(searchKnowledge(root, "amber signal").length, 0);
    assert.equal(searchKnowledgeVector(root, "amber signal").length, 0);
    const deletedContext = await searchGroundedContext(root, "amber signal", { maxTokens: 512 });
    assert.equal(deletedContext.evidence.length, 0);
    assert.doesNotMatch(deletedContext.context, /amber signal identifies delayed settlement/);
  } finally {
    if (originalHost === undefined) delete process.env.MCPEE_OLLAMA_HOST;
    else process.env.MCPEE_OLLAMA_HOST = originalHost;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
