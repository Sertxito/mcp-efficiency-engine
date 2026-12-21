"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");
const { initializeProject } = require("../packages/core/src/project");
const { prepareFunctionalSources, publishFunctionalSpec } = require("../packages/spec-engine/src/functional");
const {
  featureStatus, currentDigest, approveStage, resolveDecision, refreshWorkspaceIndex, migrateDrafts, listFeatures, workspace,
} = require("../packages/spec-engine/src/lifecycle");
const { listBrownfieldSpecs, prepareApprovedSpecContext, checkSpecDrift } = require("../packages/spec-engine/src/brownfield");
const { createPlan } = require("../packages/planning-engine/src/planning");
const { runCopilotTask } = require("../packages/execution-engine/src/copilot");
const { routeTask } = require("../packages/routing-engine/src/route");
const { syncProject } = require("../packages/source-engine/src/sync");

const digest = (content) => crypto.createHash("sha256").update(content).digest("hex");
function fixture(t, { question = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-canonical-spec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const file = "knowledge/sources/business/library.md";
  fs.writeFileSync(path.join(root, file), "# Library\n\nReaders may search the public catalog without signing in.\n");
  const document = {
    language: "en", title: "Public library catalog", slug: "public-catalog",
    summary: "Help readers find books through an anonymous public catalog.",
    scope: ["Search the public book catalog without authentication."],
    non_goals: ["Borrowing and member administration are not included."],
    actors: [{ id: "ACT-001", name: "Library reader", goal: "Discover a book in the public catalog." }],
    use_cases: [{
      id: "UC-001", slug: "catalog-search", title: "Search the public library catalog", actor: "ACT-001",
      goal: "Find a book without registering for a member account.",
      dependencies: [], open_questions: [], basis: "documented",
      trigger: "The reader submits a catalog search.",
      preconditions: ["The public catalog is available."],
      main_flow: ["The reader supplies a book title.", "The catalog returns matching public books."],
      alternatives: ["No matching title produces a visible no-results state."],
      postconditions: ["The reader sees matching book information."],
      rules: ["The public search must not require authentication."],
      acceptance_criteria: [{ given: "An anonymous reader visits the catalog.", when: "They search for a title.", then: "They see public results without signing in." }],
      evidence: [{ path: file, line: 3, quote: "Readers may search the public catalog without signing in." }],
    }],
    open_questions: question ? ["Which book metadata must be displayed with each search result?"] : [],
    coverage: [{ path: file, line: 1, status: "covered", use_cases: ["UC-001"], reason: "The anonymous public search is specified in UC-001." }],
  };
  const sources = prepareFunctionalSources(root, [file]);
  const result = publishFunctionalSpec(root, JSON.stringify(document), sources);
  return { root, file, document, sources, result, slug: document.slug };
}
function approve(root, slug, stage) {
  return approveStage(root, { slug, stage, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, stage) });
}
function resolve(root, slug) {
  return resolveDecision(root, { slug, id: "Q-001", answer: "Display the title and author for every catalog result.", reviewer: "Product owner" });
}

test("scoped CLI status does not rewrite generated navigation", t => {
  const { root, slug } = fixture(t);
  const navigation = path.join(root, "docs/specifications/README.md");
  const before = fs.readFileSync(navigation);
  const modified = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(navigation, modified, modified);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const result = JSON.parse(execFileSync(process.execPath, [
    cli, "specs", "status", "--project", root, "--slug", slug, "--json",
  ], { encoding: "utf8" }));
  assert.equal(result.id, slug);
  assert.deepEqual(fs.readFileSync(navigation), before);
  assert.equal(fs.statSync(navigation).mtimeMs, modified.getTime());
});

test("scoped status retains manual-draft and duplicate-state handling", t => {
  const { root } = fixture(t);
  const lifecycle = require("../packages/spec-engine/src/lifecycle");
  const relative = "docs/specifications/proposed/owner-draft";
  fs.mkdirSync(path.join(root, relative), { recursive: true });
  fs.writeFileSync(path.join(root, relative, "spec.md"), "# Owner draft\n");
  assert.deepEqual(lifecycle.singleFeatureStatus(root, "owner-draft"),
    listFeatures(root).find(item => item.id === "owner-draft"));
  const duplicate = "docs/specifications/reviewed/owner-draft";
  fs.mkdirSync(path.join(root, duplicate), { recursive: true });
  fs.writeFileSync(path.join(root, duplicate, "spec.md"), "# Duplicate\n");
  assert.throws(() => lifecycle.singleFeatureStatus(root, "owner-draft"), /multiple states/);
});

test("revising a decision avoids global navigation work only while the generated view remains current", t => {
  const { root, slug } = fixture(t);
  resolve(root, slug);
  const lifecycle = require("../packages/spec-engine/src/lifecycle");
  const navigation = path.join(root, "docs/specifications/README.md");
  const modified = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(navigation, modified, modified);
  lifecycle.reviseDecision(root, { slug, id: "Q-001", reviewer: "Product owner",
    answer: "Display title, author and format for every catalog result.",
    confirmSha256: currentDigest(root, slug, "specification") });
  assert.equal(fs.statSync(navigation).mtimeMs, modified.getTime());
  fs.appendFileSync(navigation, "\nOwner notes must be preserved.\n");
  lifecycle.reviseDecision(root, { slug, id: "Q-001", reviewer: "Product owner",
    answer: "Display title, author and publication year for each result.",
    confirmSha256: currentDigest(root, slug, "specification") });
  assert.match(fs.readFileSync(navigation, "utf8"), /Owner notes must be preserved/);
  assert.ok(fs.existsSync(path.join(root, "docs/specifications/MCPEE.md")));
});

test("pending owner answers remain open through CLI and MCP until explicitly settled", async t => {
  const { root, slug } = fixture(t);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const missingResolution = require("node:child_process").spawnSync(process.execPath, [
    cli, "specs", "decide", "--project", root, "--slug", slug, "--id", "Q-001",
    "--answer", "The display choice is pending confirmation.", "--reviewer", "Product owner", "--json",
  ], { encoding: "utf8" });
  assert.notEqual(missingResolution.status, 0);
  assert.match(missingResolution.stderr, /requires explicit --resolution/);
  assert.equal(featureStatus(root, slug).pending_decisions, 1);
  const pending = JSON.parse(execFileSync(process.execPath, [
    cli, "specs", "decide", "--project", root, "--slug", slug, "--id", "Q-001",
    "--answer", "The displayed metadata is still pending owner confirmation.",
    "--reviewer", "Product owner", "--resolution", "pending", "--json",
  ], { encoding: "utf8" }));
  assert.equal(pending.pending_decisions, 1);
  assert.equal(pending.next, "clarify");
  assert.throws(() => require("../packages/spec-engine/src/phases").validatePhase(root, slug, "plan", "{}"),
    /pending.*block this phase.*No plan draft was generated/);
  assert.equal(fs.existsSync(path.join(root, workspace(slug, root), "plan.json")), false);
  assert.throws(() => approve(root, slug, "specification"), /Resolve open decisions/);
  const register = path.join(root, workspace(slug, root), "decisions.json");
  const before = fs.readFileSync(register);
  assert.throws(() => resolveDecision(root, { slug, id: "Q-001", answer: "Not yet confirmed by the owner.",
    reviewer: "Product owner", resolution: "anything" }), /resolved, pending or deferred/);
  assert.deepEqual(fs.readFileSync(register), before);
  assert.match(fs.readFileSync(path.join(root, workspace(slug, root), "decisions.md"), "utf8"),
    /OPEN \/ PENDIENTE \(Product owner\)/);
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => assert.fail("Clarification must not create a model process.") });
  const client = new Client({ name: "clarification-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const lifecycle = require("../packages/spec-engine/src/lifecycle");
  const originalList = lifecycle.listFeatures;
  lifecycle.listFeatures = () => { assert.fail("A scoped status request must not scan all specifications."); };
  try {
    const scoped = await client.callTool({ name: "mcpee_specs_status", arguments: { slug } });
    assert.ok(!scoped.isError, scoped.content[0].text);
    assert.equal(JSON.parse(scoped.content[0].text)[0].id, slug);
  } finally {
    lifecycle.listFeatures = originalList;
  }
  const input = { slug, id: "Q-001", answer: "Display the title and author for every catalog result.",
    reviewer: "Product owner", resolution: "resolved" };
  const settled = await client.callTool({ name: "mcpee_specs_decide", arguments: input });
  assert.ok(!settled.isError, settled.content[0].text);
  const state = JSON.parse(settled.content[0].text);
  assert.equal(state.pending_decisions, 0);
  assert.equal(state.unreconciled_decisions, 1);
  assert.equal(state.next, "reconcile-decisions");
  assert.equal(state.specification_approved, false);
  const revised = await client.callTool({ name: "mcpee_specs_revise_decision", arguments: {
    slug, id: "Q-001", answer: "The owner publishes the validated title and author for catalog results.",
    reviewer: "Product owner", confirm_sha256: state.reviews.specification.sha256,
  } });
  assert.ok(!revised.isError, revised.content[0].text);
  const revisedState = JSON.parse(revised.content[0].text);
  const cliRevision = require("node:child_process").spawnSync(process.execPath, [
    cli, "specs", "revise-decision", "--project", root, "--slug", slug, "--id", "Q-001",
    "--answer", "The owner publishes the validated title, author and format for catalog results.",
    "--reviewer", "Product owner", "--confirm-sha256", revisedState.reviews.specification.sha256,
  ], { encoding: "utf8" });
  assert.equal(cliRevision.status, 0, cliRevision.stderr);
  const [decision] = JSON.parse(fs.readFileSync(register, "utf8"));
  assert.equal(decision.resolution, "resolved");
  assert.equal(decision.history[0].resolution, "pending");
  assert.equal(decision.history[0].answer, JSON.parse(before)[0].answer);
  assert.equal(decision.history[1].answer, input.answer);
  assert.equal(decision.history.at(-1).answer, "The owner publishes the validated title and author for catalog results.");
  assert.equal(decision.answer, "The owner publishes the validated title, author and format for catalog results.");
  const duplicate = await client.callTool({ name: "mcpee_specs_decide", arguments: input });
  assert.equal(duplicate.isError, true);
  assert.match(duplicate.content[0].text, /already resolved/);
  const batched = await client.callTool({ name: "mcpee_specs_revise_decisions", arguments: {
    slug, revisions: [{ id: "Q-001", answer: "The library displays the validated title, author and format." }],
    reviewer: "Product owner", confirm_sha256: featureStatus(root, slug).reviews.specification.sha256,
  } });
  assert.ok(!batched.isError, batched.content[0].text);
  const batchDecision = JSON.parse(fs.readFileSync(register, "utf8"))[0];
  assert.equal(batchDecision.history.at(-1).answer, decision.answer);
  assert.equal(batchDecision.answer, "The library displays the validated title, author and format.");
});

test("new owner decisions are blocked on approved bundles without changing cases", async t => {
  const { root, slug } = fixture(t, { question: false });
  approve(root, slug, "specification");
  const before = featureStatus(root, slug);
  const directory = workspace(slug, root);
  const registerBefore = fs.readFileSync(path.join(root, directory, "decisions.json"));
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, "..") });
  const client = new Client({ name: "add-decision-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const input = {
    slug, scope: "UC-001", question: "Which metadata format should catalog results use?",
    answer: "Catalog results use a concise title and author display.", reviewer: "Product owner",
  };
  const added = await client.callTool({ name: "mcpee_specs_add_decision", arguments: input });
  assert.equal(added.isError, true);
  assert.match(added.content[0].text, /Cannot add a decision to an approved specification/);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const cliResult = require("node:child_process").spawnSync(process.execPath, [
    cli, "specs", "add-decision", "--project", root, "--slug", slug, "--scope", "product",
    "--question", "Which team owns catalog availability?", "--answer", "The catalog product team owns availability.",
    "--reviewer", "Product owner", "--resolution", "pending", "--json",
  ], { encoding: "utf8" });
  assert.notEqual(cliResult.status, 0);
  assert.match(cliResult.stderr, /Cannot add a decision to an approved specification/);
  const after = featureStatus(root, slug);
  assert.equal(after.reviews.specification.sha256, before.reviews.specification.sha256);
  assert.deepEqual(after.case_reviews.map(item => [item.proposal_id, item.path]),
    before.case_reviews.map(item => [item.proposal_id, item.path]));
  assert.deepEqual(fs.readFileSync(path.join(root, directory, "decisions.json")), registerBefore);
});

test("decision revisions validate the whole batch and preserve each previous answer", t => {
  const { root, document, sources } = fixture(t);
  document.slug = "batch-catalog";
  document.open_questions.push("Who maintains the catalog metadata?");
  publishFunctionalSpec(root, JSON.stringify(document), sources, { automatic: true });
  const slug = document.slug;
  for (const [id, answer] of [["Q-001", "Show the title and author for catalog results."],
    ["Q-002", "The catalog team maintains the displayed metadata."]]) {
    resolveDecision(root, { slug, id, answer, reviewer: "Product owner" });
  }
  const directory = workspace(slug, root);
  const jsonPath = path.join(root, directory, "decisions.json");
  const mdPath = path.join(root, directory, "decisions.md");
  const before = fs.readFileSync(jsonPath);
  const digestBefore = currentDigest(root, slug, "specification");
  const lifecycle = require("../packages/spec-engine/src/lifecycle");
  const input = { slug, reviewer: "Product owner", confirmSha256: digestBefore,
    revisions: [{ id: "Q-001", answer: "Show title, author and format for every result." },
      { id: "Q-002", answer: "The library team maintains the displayed metadata." }] };
  assert.throws(() => lifecycle.reviseDecisions(root, { ...input,
    revisions: [input.revisions[0], { id: "Q-999", answer: "This decision does not exist." }] }), /Unknown decision/);
  assert.deepEqual(fs.readFileSync(jsonPath), before);
  assert.throws(() => lifecycle.reviseDecisions(root, { ...input,
    revisions: [input.revisions[0], input.revisions[0]] }), /Unique decision IDs/);
  assert.deepEqual(fs.readFileSync(jsonPath), before);
  assert.throws(() => lifecycle.reviseDecisions(root, { ...input, confirmSha256: "0".repeat(64) }), /exact current/);
  assert.deepEqual(fs.readFileSync(jsonPath), before);
  const sync = require("../packages/source-engine/src/sync");
  const original = sync.syncProject;
  let calls = 0;
  const navigation = path.join(root, "docs/specifications/README.md");
  const modified = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(navigation, modified, modified);
  sync.syncProject = (...args) => { calls += 1; return original(...args); };
  let status;
  try {
    status = lifecycle.reviseDecisions(root, input);
  } finally {
    sync.syncProject = original;
  }
  const decisions = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  assert.equal(calls, 0, "Answer revisions must not refresh retrieval before specification reconciliation.");
  assert.equal(fs.statSync(navigation).mtimeMs, modified.getTime());
  assert.equal(status.specification_approved, false);
  assert.notEqual(status.reviews.specification.sha256, digestBefore);
  assert.deepEqual(decisions.map(item => item.answer), input.revisions.map(item => item.answer));
  assert.deepEqual(decisions.map(item => item.history.at(-1).answer),
    ["Show the title and author for catalog results.", "The catalog team maintains the displayed metadata."]);
  assert.equal(fs.readFileSync(mdPath, "utf8"), lifecycle.renderDecisions(decisions));
  const repeated = lifecycle.reviseDecisions(root, { ...input, confirmSha256: status.reviews.specification.sha256 });
  assert.equal(repeated.decision_update, "unchanged");
  assert.equal(repeated.retrieval.status, "not-checked");
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, "utf8")), decisions);
  assert.equal(currentDigest(root, slug, "specification"), status.reviews.specification.sha256);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const invalid = require("node:child_process").spawnSync(process.execPath, [
    cli, "specs", "revise-decision", "--project", root, "--slug", slug,
    "--revisions-json", "not-json", "--reviewer", "Product owner", "--confirm-sha256", status.reviews.specification.sha256,
  ], { encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /must be a JSON array/);
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, "utf8")), decisions);
});

test("decisions explicitly deferred to a later phase do not block current approval", t => {
  const { root, slug } = fixture(t);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const deferred = JSON.parse(execFileSync(process.execPath, [
    cli, "specs", "decide", "--project", root, "--slug", slug, "--id", "Q-001",
    "--answer", "Defer choosing the displayed metadata until the next product phase.",
    "--reviewer", "Product owner", "--resolution", "deferred", "--json",
  ], { encoding: "utf8" }));
  assert.equal(deferred.pending_decisions, 0);
  assert.equal(deferred.deferred_decisions, 1);
  assert.equal(deferred.next, "review-specification");
  assert.match(fs.readFileSync(path.join(root, workspace(slug, root), "decisions.md"), "utf8"),
    /Deferred to a later phase \(Product owner\)/);

  const approved = approve(root, slug, "specification");
  assert.equal(approved.specification_approved, true);
  assert.equal(approved.deferred_decisions, 1);

  const reopened = resolveDecision(root, { slug, id: "Q-001",
    answer: "The metadata is still awaiting a product decision.", reviewer: "Product owner", resolution: "pending" });
  assert.equal(reopened.pending_decisions, 1);
  assert.equal(reopened.deferred_decisions, 0);
  const [decision] = JSON.parse(fs.readFileSync(path.join(root, workspace(slug, root), "decisions.json"), "utf8"));
  assert.equal(decision.history[0].resolution, "deferred");
});

for (const resolution of ["pending", "deferred"]) test(`repeated ${resolution} answers preserve decision bytes, history and specification digest`, t => {
  const { root, slug } = fixture(t);
  const input = { slug, id: "Q-001", answer: "Keep the metadata choice for a later owner decision.",
    reviewer: "Product owner", resolution };
  resolveDecision(root, input);
  if (resolution === "deferred") approve(root, slug, "specification");
  const directory = workspace(slug, root);
  const files = ["decisions.json", "decisions.md", "lifecycle.json"];
  const before = files.map(file => fs.readFileSync(path.join(root, directory, file)));
  const status = featureStatus(root, slug);
  const repeated = resolveDecision(root, { ...input, answer: ` ${input.answer} `, reviewer: ` ${input.reviewer} ` });
  assert.deepEqual(repeated, status);
  assert.equal(currentDigest(root, slug, "specification"), status.reviews.specification.sha256);
  for (const [index, file] of files.entries()) {
    assert.deepEqual(fs.readFileSync(path.join(root, directory, file)), before[index], file);
  }
  assert.equal(JSON.parse(before[0])[0].history, undefined);
});

test("MCP decision tool accepts explicit deferral without resolving or approving it", async t => {
  const { root, slug } = fixture(t);
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => assert.fail("Deferring a decision must not create a model process.") });
  const client = new Client({ name: "deferred-decision-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({ name: "mcpee_specs_decide", arguments: {
    slug, id: "Q-001", answer: "Handle this decision in the next product phase.",
    reviewer: "Product owner", resolution: "deferred",
  } });
  assert.ok(!result.isError, result.content[0].text);
  const status = JSON.parse(result.content[0].text);
  assert.equal(status.pending_decisions, 0);
  assert.equal(status.deferred_decisions, 1);
  assert.equal(status.specification_approved, false);
  assert.equal(status.reviews.specification.approved, false);
  const before = fs.readFileSync(path.join(root, workspace(slug, root), "decisions.json"));
  const repeated = await client.callTool({ name: "mcpee_specs_decide", arguments: {
    slug, id: "Q-001", answer: "Handle this decision in the next product phase.",
    reviewer: "Product owner", resolution: "deferred",
  } });
  assert.ok(!repeated.isError, repeated.content[0].text);
  assert.deepEqual(JSON.parse(repeated.content[0].text), status);
  assert.deepEqual(fs.readFileSync(path.join(root, workspace(slug, root), "decisions.json")), before);
});

test("one workspace links real artifacts and requires reconciliation before approval", async (t) => {
  const { root, slug, result, document, sources } = fixture(t);
  assert.equal(result.path, `docs/specifications/proposed/${slug}/spec.md`);
  assert.equal(result.workspacePath, "docs/specifications/README.md");
  assert.equal(featureStatus(root, slug).next, "clarify");
  assert.throws(() => approve(root, slug, "specification"), /Resolve open decisions/);
  const next = resolve(root, slug);
  assert.equal(next.next, "reconcile-decisions");
  const revised = structuredClone(document);
  revised.open_questions = [];
  revised.scope.push("Search results display the title and author.");
  revised.use_cases[0].rules.push("Each search result displays its title and author.");
  revised.decision_reconciliation = [{
    id: "Q-001",
    targets: [{ use_case_id: "UC-001", requirement: "Each search result displays its title and author." }],
  }];
  await require("../packages/spec-engine/src/functional").publishFunctionalSpecWithApproval(
    root, JSON.stringify(revised), sources, {}, async () => true);
  assert.equal(featureStatus(root, slug).unreconciled_decisions, 0);
  assert.equal(featureStatus(root, slug).next, "review-specification");
  assert.throws(() => approveStage(root, { slug, reviewer: "Owner", confirmSha256: "0".repeat(64) }), /digest does not match/);
  assert.throws(() => approveStage(root, { slug, stage: "plan", reviewer: "Owner", confirmSha256: "0".repeat(64) }), /Approve specification/);
  assert.equal(approve(root, slug, "specification").next, "author-plan");
  const created = createPlan(root, { slug, title: "Public catalog architecture" });
  assert.deepEqual(created.files, [`${workspace(slug, root)}/plan.md`]);
  assert.throws(() => approve(root, slug, "plan"), /substantive.*without placeholders/);
  fs.writeFileSync(path.join(root, `${workspace(slug, root)}/plan.md`),
    "# Catalog design\n\nImplement [the behavior](spec.md), specifically UC-001, with an anonymous local catalog search. Keep member administration excluded. Validate public access with an automated request test.\n");
  assert.equal(approve(root, slug, "plan").next, "author-tasks");
  fs.writeFileSync(path.join(root, `${workspace(slug, root)}/tasks.md`),
    "# Catalog tasks\n\nFollow [the specification](spec.md) and [the technical plan](plan.md).\n\n- [ ] T1: Implement the anonymous UC-001 search handler; no prerequisites.\n- [ ] T2: Test anonymous UC-001 access and no-results behavior; depends on T1.\n");
  const ready = approve(root, slug, "tasks");
  assert.equal(ready.status, "ready-for-implementation");
  assert.equal(ready.implementation_verified, false);
  const history = path.join(root, `${workspace(slug, root)}/history`);
  assert.equal(fs.readdirSync(history).length, 3);
  const snapshots = fs.readdirSync(history).map((name) => fs.readFileSync(path.join(history, name), "utf8"));
  assert.ok(snapshots.some((content) => content.includes("Display the title and author")));
  fs.appendFileSync(path.join(root, `${workspace(slug, root)}/plan.md`), "\nChange the storage decision after review.\n");
  assert.equal(featureStatus(root, slug).reviews.plan.approved, false);
  assert.equal(featureStatus(root, slug).reviews.tasks.approved, false);
  assert.equal(featureStatus(root, slug).reviews.specification.approved, true);
  assert.deepEqual(fs.readdirSync(history).map((name) => fs.readFileSync(path.join(history, name), "utf8")), snapshots);
  const index = fs.readFileSync(path.join(root, "docs/specifications/README.md"), "utf8");
  assert.match(index, /public-catalog\/spec\.md/);
  assert.match(index, /NOT verified or delivered/);
});

test("canonical approvals bind cases and decisions without making unverified behavior normative", async (t) => {
  const { root, slug, file, document, sources } = fixture(t);
  resolve(root, slug);
  const revised = structuredClone(document);
  revised.open_questions = [];
  revised.scope.push("Search results display the title and author.");
  revised.use_cases[0].rules.push("Each search result displays its title and author.");
  revised.decision_reconciliation = [{
    id: "Q-001",
    targets: [{ use_case_id: "UC-001", requirement: "Each search result displays its title and author." }],
  }];
  await require("../packages/spec-engine/src/functional").publishFunctionalSpecWithApproval(
    root, JSON.stringify(revised), sources, {}, async () => true);
  approve(root, slug, "specification");
  const approved = listBrownfieldSpecs(root).filter((entry) => entry.kind === "canonical-functional");
  assert.equal(approved.length, 1);
  assert.equal(approved[0].status, "ready-for-implementation");
  assert.equal(featureStatus(root, slug).authoritative, false);
  assert.throws(() => prepareApprovedSpecContext(root, { approved_specs: approved }), /approval changed/);
  fs.appendFileSync(path.join(root, file), "\nNew source information requiring review.\n");
  assert.equal(featureStatus(root, slug).next, "synchronize-and-review-source-drift");
  assert.equal(listBrownfieldSpecs(root).filter((entry) => entry.kind === "canonical-functional").length, 1);
  assert.equal(featureStatus(root, slug).specification_approved, true);
  assert.equal(checkSpecDrift(root).drifted, 1);
  fs.appendFileSync(path.join(root, featureStatus(root, slug).case_reviews[0].path), "\nOwner changes after review.\n");
  assert.equal(listBrownfieldSpecs(root).find(item => item.slug === slug).status, "approval-stale");
  assert.ok(!routeTask(root, `Review ${slug}`).approved_specs.some(item => item.slug === slug));
  assert.throws(() => prepareApprovedSpecContext(root, { approved_specs: approved }), /approval changed/);
});

test("missing canonical approval blocks planning and execution before SDK construction", async (t) => {
  const { root, slug } = fixture(t);
  let started = false;
  for (const stage of ["plan", "tasks", "implementation"]) {
    await assert.rejects(runCopilotTask(root, "Execute the requested phase", {
      workflow: { id: "refine-backlog" }, agent: { id: "product" },
      specification_workspace: { requested_stage: stage, features: [{ id: slug }] },
    }, { approved: true, clientFactory: () => { started = true; } }), /Specification phase blocked/);
  }
  assert.equal(started, false);
  assert.throws(() => createPlan(root, { slug, title: "An unauthorized plan" }), /Approve the functional specification/);
  syncProject(root);
  const authored = routeTask(root, "Haz el greenfield con la documentación, sin implementar");
  assert.equal(authored.specification_workspace.requested_stage, "specification");
  assert.deepEqual(authored.knowledge.map((item) => item.source_path), ["knowledge/sources/business/library.md"]);
  const planning = routeTask(root, "Plan public-catalog");
  assert.equal(planning.specification_workspace.requested_stage, "plan");
  assert.equal(planning.workflow.id, "change-architecture");
  assert.equal(planning.knowledge_graph_status.codegraph, "not-applicable-documentation-only");
  await assert.rejects(runCopilotTask(root, "Plan public-catalog", planning,
    { approved: true, clientFactory: () => { started = true; } }), /Specification phase blocked/);
  assert.equal(started, false);
});

test("navigation preserves owner edits and manual drafts stay visibly unvalidated", (t) => {
  const { root } = fixture(t);
  const index = path.join(root, "docs/specifications/README.md");
  fs.appendFileSync(index, "\nOwner-maintained links.\n");
  assert.equal(refreshWorkspaceIndex(root).status, "updated-preserving-owner-readme");
  assert.match(fs.readFileSync(index, "utf8"), /Owner-maintained links/);
  assert.match(fs.readFileSync(path.join(root, "docs/specifications/MCPEE.md"), "utf8"), /public-catalog/);
  createPlan(root, { slug: "manual-feature", title: "Manual draft without authoring" });
  const manual = listFeatures(root).find((feature) => feature.id === "manual-feature");
  assert.equal(manual.status, "unvalidated-manual-draft");
  assert.equal(manual.reviews.specification.approved, false);
});

test("owner edits to the decision register are never overwritten by automatic resolution", (t) => {
  const { root, slug } = fixture(t);
  const file = path.join(root, `${workspace(slug, root)}/decisions.md`);
  fs.appendFileSync(file, "\nAn owner-added constraint must be preserved.\n");
  assert.throws(() => resolve(root, slug), /owner edits/);
  assert.match(fs.readFileSync(file, "utf8"), /owner-added constraint/);
  assert.equal(featureStatus(root, slug).pending_decisions, 1);
});

test("manual imports cannot bypass phase approval or start a model", async (t) => {
  const { root } = fixture(t);
  let started = false;
  await assert.rejects(runCopilotTask(root, "Implement the imported draft", {
    workflow: { id: "refine-backlog" }, agent: { id: "product" },
    specification_workspace: { requested_stage: "implementation", features: [{ id: "manual", status: "unvalidated-manual-draft" }] },
  }, { approved: true, clientFactory: () => { started = true; } }), /unvalidated manual draft/);
  assert.equal(started, false);
});

test("migration copies atomic drafts with working links, preserves originals and never transfers approval", (t) => {
  const { root, slug, result } = fixture(t);
  const canonical = path.join(root, workspace(slug, root));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, result.manifestPath)));
  const old = `docs/specifications/${slug}`;
  fs.mkdirSync(path.join(root, old), { recursive: true });
  const originalIndex = `# Existing atomic draft\n\n[UC-001](${slug}/UC-001.md)\n`;
  fs.writeFileSync(path.join(root, `${old}.md`), originalIndex);
  const caseContent = `# UC-001\n\n[Source](../../../knowledge/sources/business/library.md#L3)\n[Product index](../${slug}.md)\n`;
  fs.writeFileSync(path.join(root, old, "UC-001.md"), caseContent);
  manifest.index = `${old}.md`;
  manifest.cases[0].path = `${old}/UC-001.md`;
  manifest.cases[0].sha256 = digest(caseContent);
  fs.writeFileSync(path.join(root, old, "manifest.json"), JSON.stringify(manifest));
  fs.unlinkSync(path.join(root, featureStatus(root, slug).case_reviews[0].path));
  fs.rmSync(canonical, { recursive: true });
  fs.writeFileSync(path.join(root, "docs/specifications/manual-draft.md"), "# Existing manual specification\n\nPreserve this human draft without claiming it is approved.\n");
  const migration = migrateDrafts(root);
  assert.ok(migration.some((item) => item.status === "copied-draft-not-approved"));
  assert.ok(migration.some((item) => item.status === "copied-unvalidated-manual-draft"));
  assert.equal(fs.readFileSync(path.join(root, `${old}.md`), "utf8"), originalIndex);
  assert.equal(fs.readFileSync(path.join(root, old, "UC-001.md"), "utf8"), caseContent);
  assert.equal(featureStatus(root, slug).reviews.specification.approved, false);
  for (const file of [path.join(canonical, "spec.md"), path.join(root, featureStatus(root, slug).case_reviews[0].path)]) {
    const markdown = fs.readFileSync(file, "utf8");
    for (const match of markdown.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), decodeURIComponent(match[1]))), match[1]);
    }
  }
  assert.ok(migrateDrafts(root).every((item) => item.status === "preserved-existing-destination"));
});

test("CLI exposes one entry point and explicit phase digests without a model run", (t) => {
  const { root, slug } = fixture(t);
  const cli = path.join(__dirname, "../packages/cli/bin/mcpee.js");
  const status = JSON.parse(execFileSync(process.execPath, [cli, "specs", "status", "--slug", slug, "--json", "--project", root], { encoding: "utf8" }));
  assert.equal(status.next, "clarify");
  assert.match(status.reviews.specification.sha256, /^[a-f0-9]{64}$/);
});
