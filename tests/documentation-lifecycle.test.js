"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { prepareFunctionalSources, publishFunctionalSpec } = require("../packages/spec-engine/src/functional");
const { featureStatus, currentDigest, approveStage, approveSpecifications, reviewSpecification, reviewSpecifications, readFeature, migrateDrafts, migrateReviewHistory } = require("../packages/spec-engine/src/lifecycle");
const { publishPhase, validatePhase } = require("../packages/spec-engine/src/phases");
const { listBrownfieldSpecs, prepareApprovedSpecContext } = require("../packages/spec-engine/src/brownfield");
const { analyzeImpacts } = require("../packages/knowledge-engine/src/unified");
const { relocateFeature, relocateDocuments } = require("../packages/spec-engine/src/relocation");
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function fixture(t, automatic = false, twoCases = false, firstCaseQuestion = false, dependent = false, splitCoverage = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-docs-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  const source = "knowledge/sources/business/about.md";
  fs.writeFileSync(path.join(root, source), `# Staff\nVisitors can read staff profiles.\n${splitCoverage && splitCoverage !== "separate" ? "# Details\nVisitors can read staff details.\n" : ""}`);
  const document = {
    language: "en", title: "About the organization", slug: "about-us",
    summary: "Visitors discover the staff of the organization.",
    scope: ["Display the public staff profiles."], non_goals: ["Editing private staff records is not included."],
    actors: [{ id: "ACT-001", name: "Visitor", goal: "Discover the people in the organization." }],
    use_cases: [{
      id: "UC-001", slug: "about-us-staff", title: "Browse the public staff profiles",
      actor: "ACT-001", goal: "Read the published profiles of the staff.", basis: "documented",
      dependencies: [], open_questions: [], trigger: "The visitor opens the staff page.",
      preconditions: ["Staff profiles have been published."],
      main_flow: ["The visitor opens the staff page.", "The page displays published staff profiles."],
      alternatives: ["No staff profiles produces an explicit empty state."],
      postconditions: ["The visitor sees the published staff information."],
      rules: ["Only public staff profiles are displayed."],
      acceptance_criteria: [{ given: "Staff profiles have been published.", when: "The visitor opens the page.", then: "Published staff profiles are displayed." }],
      evidence: [{ path: source, line: 2, quote: "Visitors can read staff profiles." }],
    }],
    open_questions: [], coverage: [{ path: source, line: 1, status: "covered", use_cases: ["UC-001"], reason: "The staff profile capability implements this source requirement." }],
  };
  if (twoCases) {
    document.use_cases.push({ ...structuredClone(document.use_cases[0]), id: "UC-002",
      slug: "staff-profile-details", title: "Read a staff profile", goal: "Read details of one staff profile.",
      dependencies: dependent ? ["UC-001"] : [] });
    document.coverage[0].use_cases.push("UC-002");
  }
  if (splitCoverage) {
    document.language = "es";
    const detailSource = splitCoverage === "separate" ? "knowledge/sources/business/staff-details.md" : source;
    if (splitCoverage === "separate") {
      fs.writeFileSync(path.join(root, detailSource), "# Details\nVisitors can read staff details.\n");
    }
    document.use_cases[1].evidence = [{ path: detailSource, line: splitCoverage === "separate" ? 2 : 4, quote: "Visitors can read staff details." }];
    document.coverage[0].use_cases = ["UC-001"];
    document.coverage.push({ path: detailSource, line: splitCoverage === "separate" ? 1 : 3, status: splitCoverage === "deferred" ? "deferred" : "covered", use_cases: ["UC-002"],
      reason: "The staff detail capability implements this source requirement." });
  }
  if (firstCaseQuestion) document.use_cases[0].open_questions.push("Which profile details should be displayed?");
  const sources = prepareFunctionalSources(root, splitCoverage === "separate"
    ? [source, "knowledge/sources/business/staff-details.md"] : [source]);
  const published = publishFunctionalSpec(root, JSON.stringify(document), sources, { automatic });
  return { root, document, sources, published, slug: document.slug };
}

function approve(root, slug, stage = "specification") {
  return approveStage(root, { slug, stage, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, stage) });
}

async function prepareStaffVerification(root, slug, caseIds, { beforeValidation } = {}) {
  const paths = ["src/staff.js", "tests/staff.test.js"];
  publishPhase(root, slug, "plan", JSON.stringify({
    title: "Staff implementation", specification_sha256: currentDigest(root, slug, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff information.", use_cases: caseIds, paths }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff profiles are available." }],
    risks: [], open_questions: [],
  }));
  publishPhase(root, slug, "tasks", JSON.stringify({
    title: "Deliver staff information", specification_sha256: currentDigest(root, slug, "specification"),
    plan_sha256: currentDigest(root, slug, "plan"),
    tasks: [{ id: "TASK-001", description: "Implement and validate staff information.", use_cases: caseIds,
      paths, depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  }));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "staff.js"), "module.exports = ['staff'];\n");
  fs.writeFileSync(path.join(root, "tests", "staff.test.js"),
    "require('node:test')('staff', () => require('node:assert/strict').deepEqual(require('../src/staff'), ['staff']));\n");
  if (beforeValidation) beforeValidation();
  const canonical = require("../packages/spec-engine/src/phases").prepareImplementationValidation(root, slug);
  const runFile = `.mcpee/${slug}-check.json`;
  fs.writeFileSync(path.join(root, runFile), JSON.stringify(canonical.spec));
  const { executeRunSpec, loadRunSpec } = require("../packages/evaluation-engine/src/evaluate");
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let report;
  try {
    report = await executeRunSpec(root, loadRunSpec(root, runFile), {
      approveStep: async () => true, impactPreflight: { status: "ready" },
    });
  } finally {
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
  }
  assert.equal(report.status, "passed");
  return { canonical, report };
}

test("incremental sync uses verified implementation evidence and includes the current specification", async t => {
  const { root, slug } = fixture(t, true);
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  approve(root, slug);
  const { canonical, report } = await prepareStaffVerification(root, slug, ["UC-001"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, canonical, report.file);
  const { syncProject } = require("../packages/source-engine/src/sync");
  syncProject(root, { tools: [], graphify: { installed: false } });
  const authorBrownfield = require("../packages/spec-engine/src/brownfield-authoring").authorBrownfield;
  const unchanged = await authorBrownfield(root, {
    authorized: true, incremental: true, authorizeScope: () => assert.fail("Unchanged verified files need no transfer."),
  });
  assert.equal(unchanged.status, "completed");
  assert.equal(unchanged.scopes.length, 0);
  const implementation = fs.readFileSync(path.join(root, "src", "staff.js"));
  fs.appendFileSync(path.join(root, "src", "staff.js"), "// Changed after verification.\n");
  syncProject(root, { tools: [], graphify: { installed: false } });
  let requests = 0;
  const changed = await authorBrownfield(root, {
    authorized: true, incremental: true, concurrency: 1,
    authorizeScope: async (scope, plan, context) => {
      requests++;
      assert.ok(scope.sources.some(source => source.path === "src/staff.js"));
      assert.ok(scope.predecessors.includes(slug));
      assert.ok(plan.approved_specs.some(spec => spec.slug === slug));
      assert.match(context.content, /Browse the public staff profiles/);
      return false;
    },
    execute: () => assert.fail("Denied transfer must not start a model session."),
  });
  assert.equal(requests, 1);
  assert.equal(changed.status, "partial");
  assert.equal(featureStatus(root, slug).authoritative, true);
  fs.writeFileSync(path.join(root, "src", "staff.js"), implementation);
  fs.appendFileSync(path.join(root, "knowledge", "sources", "business", "about.md"), "\nStaff details may change.\n");
  syncProject(root, { tools: [], graphify: { installed: false } });
  const documentationChange = await authorBrownfield(root, {
    authorized: true, incremental: true, concurrency: 1,
    authorizeScope: async (scope, plan, context) => {
      assert.ok(scope.sources.some(source => source.path === "knowledge/sources/business/about.md"));
      assert.ok(scope.context_sources.some(source => source.path === "src/staff.js"));
      assert.ok(plan.approved_specs.some(spec => spec.slug === slug));
      assert.match(context.content, /Browse the public staff profiles/);
      return false;
    },
    execute: () => assert.fail("Denied transfer must not start a model session."),
  });
  assert.equal(documentationChange.status, "partial");
  fs.unlinkSync(path.join(root, "src", "staff.js"));
  syncProject(root, { tools: [], graphify: { installed: false } });
  const reconciliation = require("../packages/spec-engine/src/reconciliation").buildSpecificationReconciliation(root);
  const removed = reconciliation.removed_sources.find(item => item.path === "src/staff.js");
  assert.ok(removed.specifications.some(item => item.feature === slug &&
    item.recorded_evidence.some(evidence => evidence.kind === "implementation-verification")));
  assert.equal(reconciliation.status, "blocked");
});

test("docs is the entry point; review and approval do not establish authority without verification", t => {
  const { root, slug, published } = fixture(t);
  const { syncProject } = require("../packages/source-engine/src/sync");
  const discovery = syncProject(root, { generateDocumentation: false, tools: [], graphify: { installed: false } });
  const unrelatedEvidencePath = path.join(root, discovery.specifications.proposals[0].evidencePath);
  const unrelatedEvidence = JSON.parse(fs.readFileSync(unrelatedEvidencePath, "utf8"));
  unrelatedEvidence.proposal_sha256 = "0".repeat(64);
  fs.writeFileSync(unrelatedEvidencePath, JSON.stringify(unrelatedEvidence));
  const unrelatedBefore = fs.readFileSync(unrelatedEvidencePath);
  assert.equal(published.path, "docs/specifications/proposed/about-us/spec.md");
  assert.equal(featureStatus(root, slug).authoritative, false);
  assert.equal(listBrownfieldSpecs(root).find(item => item.slug === slug).status, "proposed");
  const reviewed = reviewSpecification(root, { slug, reviewer: "Reviewer", confirmSha256: currentDigest(root, slug, "specification") });
  assert.equal(reviewed.document_state, "reviewed");
  assert.equal(reviewed.authoritative, false);
  const indexedPaths = () => JSON.parse(fs.readFileSync(path.join(root, ".mcpee/indexes/source-inventory.json"), "utf8"))
    .sources.map(source => source.path);
  assert.ok(indexedPaths().includes(`docs/specifications/reviewed/${slug}/spec.md`));
  assert.ok(!indexedPaths().includes(published.path));
  assert.equal(fs.existsSync(path.join(root, published.path)), false);
  const approved = approve(root, slug);
  assert.equal(approved.document_state, "approved");
  assert.equal(approved.authoritative, false);
  assert.equal(approved.authority_basis, null);
  const graph = JSON.parse(fs.readFileSync(path.join(root, ".mcpee/graphs/unified/graph.json"), "utf8"));
  const approvedCase = readFeature(root, slug).manifest.cases[0];
  assert.ok(graph.nodes.some(node => node.type === "source" && node.source_path === approvedCase.path));
  assert.ok(!graph.nodes.some(node => node.type === "source" &&
    node.source_path === `docs/specifications/reviewed/${slug}/${path.posix.basename(approvedCase.path)}`));
  assert.equal(analyzeImpacts(root, [approvedCase.path]).status, "ready");
  assert.ok(indexedPaths().includes(approved.path));
  assert.ok(!indexedPaths().some(file => file.startsWith(`docs/specifications/reviewed/${slug}/`)));
  assert.ok(fs.readFileSync(unrelatedEvidencePath).equals(unrelatedBefore));
  const spec = listBrownfieldSpecs(root).find(item => item.slug === slug);
  assert.throws(() => prepareApprovedSpecContext(root, { approved_specs: [spec] }), /no longer current/i);
  const entry = fs.readFileSync(path.join(root, "docs/README.md"), "utf8");
  assert.match(entry, /specifications\/README.md/);
  const index = fs.readFileSync(path.join(root, "docs/specifications/README.md"), "utf8");
  assert.match(index, /approved\/A01%20-%20about-us-staff\.md/);
  for (const file of [approved.path, approvedCase.path]) {
    const markdown = fs.readFileSync(path.join(root, file), "utf8");
    for (const match of markdown.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(path.resolve(root, path.dirname(file), decodeURIComponent(match[1]))), match[1]);
    }
  }
});

test("automatic validation leaves proposals unreviewed; explicit batch approval is required before tasks", t => {
  const { root, slug } = fixture(t, true);
  assert.equal(featureStatus(root, slug).document_state, "proposed");
  assert.equal(featureStatus(root, slug).authoritative, false);
  assert.equal(featureStatus(root, slug).document_review, null);
  assert.equal(listBrownfieldSpecs(root).find(item => item.slug === slug).status, "proposed");
  publishPhase(root, slug, "plan", JSON.stringify({
    title: "Staff profile presentation", specification_sha256: currentDigest(root, slug, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff information in the application.", use_cases: ["UC-001"], paths: ["src/staff.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Only published staff profiles are displayed." }],
    risks: [], open_questions: [],
  }));
  const tasks = {
    title: "Deliver public staff profiles", specification_sha256: currentDigest(root, slug, "specification"),
    plan_sha256: currentDigest(root, slug, "plan"),
    tasks: [{ id: "TASK-001", description: "Implement and validate public staff profiles.", use_cases: ["UC-001"],
      paths: ["src/staff.js"], depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  };
  assert.equal(featureStatus(root, slug).next, "approve-specification");
  assert.throws(() => validatePhase(root, slug, "tasks", JSON.stringify(tasks)), /Explicit specification approval/);
  const digest = currentDigest(root, slug, "specification");
  assert.throws(() => approveSpecifications(root, { specifications: [{ slug, sha256: "0".repeat(64) }],
    reviewer: "Product owner", reason: "Approve the current specifications." }), /no batch approval was started/);
  assert.equal(featureStatus(root, slug).authoritative, false);
  const result = approveSpecifications(root, { specifications: [{ slug, sha256: digest }],
    reviewer: "Product owner", reason: "Approve the current specifications." });
  const approved = featureStatus(root, slug);
  assert.equal(approved.specification_approved, true);
  assert.equal(approved.authoritative, false);
  assert.equal(result.status, "completed");
  assert.deepEqual(approved.transitions.map(item => item.to), ["proposed", "approved"]);
  assert.equal(approved.document_approval.instruction_report, result.report);
  assert.equal(readFeature(root, slug).lifecycle.approval_history[0].validation_source, "mcpee-automatic");
  tasks.specification_sha256 = approved.reviews.specification.sha256;
  tasks.plan_sha256 = approved.reviews.plan.sha256;
  publishPhase(root, slug, "tasks", JSON.stringify(tasks));
  assert.equal(featureStatus(root, slug).reviews.tasks.approved, true);
  const { directory } = readFeature(root, slug);
  const plan = JSON.parse(fs.readFileSync(path.join(root, directory, "plan.json"), "utf8"));
  assert.equal(plan.specification_sha256, approved.reviews.specification.sha256);
  assert.match(fs.readFileSync(path.join(root, directory, "plan.md"), "utf8"), /\[UC-001\]\(\.\.\/A01%20-%20about-us-staff\.md\)/);
});

test("batch approval preflights all digests and refuses to relocate an active run", t => {
  const { root, slug, document, sources } = fixture(t, true);
  const second = { ...document, slug: "other-staff" };
  publishFunctionalSpec(root, JSON.stringify(second), sources, { automatic: true });
  const specifications = [{ slug, sha256: currentDigest(root, slug, "specification") }];
  const input = { specifications, reviewer: "Product owner", reason: "Approve this batch." };
  assert.throws(() => approveSpecifications(root, { ...input,
    specifications: [...specifications, { slug: second.slug, sha256: "0".repeat(64) }] }), /no batch approval was started/);
  assert.equal(featureStatus(root, slug).authoritative, false);
  assert.throws(() => approveSpecifications(root, { ...input, specifications: [...specifications, ...specifications] }), /unique list/);
  assert.throws(() => approveSpecifications(root, { ...input, reason: "" }), /explicit user approval instruction/);
  const runs = path.join(root, ".mcpee/state/runs");
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, "active.json"), JSON.stringify({ run_id: "active-fixture", status: "running", owner_pid: process.pid }));
  assert.throws(() => approveSpecifications(root, input), /during active run active-fixture/);
  assert.equal(featureStatus(root, slug).document_state, "proposed");
  assert.equal(fs.existsSync(path.join(runs, "admission.lock")), false);
  fs.unlinkSync(path.join(runs, "active.json"));
  const lock = path.join(runs, "admission.lock");
  fs.writeFileSync(lock, "{}");
  assert.throws(() => approveSpecifications(root, input), /run admission is busy/);
  assert.equal(fs.existsSync(lock), true);
  fs.unlinkSync(lock);
  const result = JSON.parse(execFileSync(process.execPath, [
    path.resolve(__dirname, "../packages/cli/bin/mcpee.js"), "specs", "approve", "--all-current",
    "--reviewer", input.reviewer, "--reason", input.reason, "--project", root, "--json",
  ], { encoding: "utf8" }));
  assert.equal(result.results.length, 2);
  assert.equal(featureStatus(root, slug).specification_approved, true);
  assert.equal(featureStatus(root, second.slug).specification_approved, true);
  assert.equal(fs.existsSync(lock), false);
});

test("batch approval refreshes retrieval once after all proposed and reviewed features move", t => {
  const { root, slug, document, sources } = fixture(t);
  const second = { ...document, slug: "other-staff" };
  publishFunctionalSpec(root, JSON.stringify(second), sources);
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  const specifications = [slug, second.slug].map(id => ({ slug: id, sha256: currentDigest(root, id, "specification") }));
  const sync = require("../packages/source-engine/src/sync");
  const original = sync.syncProject;
  let calls = 0;
  sync.syncProject = (...args) => { calls += 1; return original(...args); };
  let result;
  try {
    result = approveSpecifications(root, { specifications, reviewer: "Product owner", reason: "Approve this batch." });
  } finally {
    sync.syncProject = original;
  }
  assert.equal(calls, 1);
  assert.equal(result.status, "completed");
  const graph = JSON.parse(fs.readFileSync(path.join(root, ".mcpee/graphs/unified/graph.json"), "utf8"));
  const index = JSON.parse(fs.readFileSync(path.join(root, ".mcpee/indexes/knowledge-index.json"), "utf8"));
  for (const id of [slug, second.slug]) {
    const status = featureStatus(root, id);
    assert.equal(status.specification_approved, true);
    assert.equal(status.authoritative, false);
    assert.ok(graph.nodes.some(node => node.source_path === status.path && node.authority === "draft-specification"));
    assert.ok(index.documents.some(item => item.source_path === status.path && item.authority === "draft-specification"));
    assert.ok(!index.documents.some(item => item.source_path.includes(`/reviewed/${id}/`) ||
      item.source_path.includes(`/proposed/${id}/`)));
  }
});

test("batch approval records failure when the final retrieval refresh fails", t => {
  const { root, slug } = fixture(t, true);
  const sync = require("../packages/source-engine/src/sync");
  const original = sync.syncProject;
  sync.syncProject = () => { throw new Error("index refresh failed"); };
  try {
    assert.throws(() => approveSpecifications(root, {
      specifications: [{ slug, sha256: currentDigest(root, slug, "specification") }],
      reviewer: "Product owner", reason: "Approve this batch.",
    }), /index refresh failed/);
  } finally {
    sync.syncProject = original;
  }
  const reports = path.join(root, ".mcpee/reports/specification-approvals");
  const report = JSON.parse(fs.readFileSync(path.join(reports, fs.readdirSync(reports)[0]), "utf8"));
  assert.equal(report.status, "failed");
  assert.match(report.error, /index refresh failed/);
  assert.equal(report.results.length, 1);
  assert.equal(featureStatus(root, slug).specification_approved, true);
});

test("MCP records only selected case reviews and detects subsequent changes", async t => {
  const { root, slug, document, sources } = fixture(t, true, true);
  const other = { ...document, slug: "other-staff" };
  publishFunctionalSpec(root, JSON.stringify(other), sources, { automatic: true });
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => { assert.fail("Review must not start a model."); } });
  const client = new Client({ name: "review-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const digest = currentDigest(root, slug, "specification");
  const invalid = await client.callTool({ name: "mcpee_specs_review", arguments: {
    reviewer: "Product owner", specifications: [
      { slug, sha256: digest, case_ids: ["UC-001"] },
      { slug: other.slug, sha256: "0".repeat(64), case_ids: ["UC-001"] },
    ],
  } });
  assert.equal(invalid.isError, true);
  assert.equal(featureStatus(root, slug).case_reviews[0].reviewed, false);
  const result = await client.callTool({ name: "mcpee_specs_review", arguments: {
    reviewer: "Product owner", specifications: [{ slug, sha256: digest, case_ids: ["UC-001"] }],
  } });
  assert.ok(!result.isError, result.content[0].text);
  assert.ok(JSON.parse(result.content[0].text).results[0].case_reviews.every(item => fs.existsSync(path.join(root, item.path))));
  let status = featureStatus(root, slug);
  assert.equal(status.document_state, "proposed");
  assert.deepEqual(status.case_reviews.map(item => item.reviewed), [true, false]);
  assert.equal(status.specification_approved, false);
  assert.equal(featureStatus(root, other.slug).case_reviews[0].reviewed, false);
  fs.appendFileSync(path.join(root, status.case_reviews[1].path), "\nChanged second case.\n");
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.reviewed), [true, false]);
  fs.appendFileSync(path.join(root, status.case_reviews[0].path), "\nChanged first case.\n");
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.reviewed), [false, false]);
  assert.equal(status.case_reviews[0].review.reviewer, "Product owner");
});

test("legacy nested proposed cases move without inventing review or approval", t => {
  const { root, slug } = fixture(t, true);
  const { directory, manifest } = readFeature(root, slug);
  const item = manifest.cases[0];
  const source = item.path;
  const legacy = `${directory}/proposed/${path.posix.basename(source)}`;
  const { rebaseMarkdown } = require("../packages/spec-engine/src/relocation");
  const relocate = file => file === source ? legacy : file;
  const index = fs.readFileSync(path.join(root, manifest.index), "utf8");
  const text = fs.readFileSync(path.join(root, source), "utf8");
  fs.mkdirSync(path.join(root, directory, "proposed"));
  fs.writeFileSync(path.join(root, legacy), rebaseMarkdown(root, text, source, legacy, relocate));
  fs.writeFileSync(path.join(root, manifest.index), rebaseMarkdown(root, index, manifest.index, manifest.index, relocate));
  fs.unlinkSync(path.join(root, source));
  item.path = legacy;
  item.sha256 = hash(fs.readFileSync(path.join(root, legacy)));
  manifest.index_sha256 = hash(fs.readFileSync(path.join(root, manifest.index)));
  fs.writeFileSync(path.join(root, directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  require("../packages/spec-engine/src/lifecycle").refreshWorkspaceIndex(root);
  const status = featureStatus(root, slug);
  assert.equal(status.case_reviews[0].path, source);
  assert.equal(status.case_reviews[0].reviewed, false);
  assert.equal(status.case_reviews[0].approved, false);
  assert.equal(fs.existsSync(path.join(root, directory, "proposed")), false);
});

test("approved bundles cannot be revised in place", t => {
  const { root, slug, document, sources } = fixture(t, true);
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  approve(root, slug);
  assert.equal(featureStatus(root, slug).document_state, "approved");
  const revision = structuredClone(document);
  revision.summary = "An edited summary that would change the approved contract.";
  assert.throws(() => publishFunctionalSpec(root, JSON.stringify(revision), sources, { automatic: true, prepareOnly: true }),
    /Approved specifications cannot be revised/i);
});

test("moving a feature preserves an independently approved case for implementation", t => {
  const { root, slug } = fixture(t, true, true);
  const api = require("../packages/spec-engine/src/proposal-identities");
  let selected = featureStatus(root, slug).case_reviews[0];
  api.reviewProposals(root, { proposals: [{ id: selected.proposal_id, sha256: selected.sha256 }], reviewer: "Product owner" });
  selected = featureStatus(root, slug).case_reviews[0];
  api.approveProposals(root, { proposals: [{ id: selected.proposal_id, sha256: selected.sha256 }],
    reviewer: "Product owner", reason: "Approve this case for implementation." });
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  selected = featureStatus(root, slug).case_reviews[0];
  assert.equal(selected.proposal_id, "A01");
  const prepared = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, { proposals: [{ id: selected.proposal_id, sha256: selected.sha256 }],
    reviewer: "Product owner", reason: "Prepare this case for implementation." });
  assert.equal(prepared.results[0].status, "prepared");
});

test("numbered proposals review and approve selected cases independently", async t => {
  const { root, slug } = fixture(t, true, true, true);
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = require("../packages/mcp-server/src/server").createMcpServer({
    projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => { assert.fail("Proposal transitions must not start a model."); },
  });
  const client = new Client({ name: "numbered-proposal-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  let status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["P01", "P02"]);
  const originalViews = status.case_reviews.map(item => item.path);
  assert.ok(originalViews.every(file => fs.existsSync(path.join(root, file))));
  const selected = status.case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  let result = await client.callTool({ name: "mcpee_specs_review_proposals", arguments: {
    proposals: selected, reviewer: "Product owner",
  } });
  assert.ok(!result.isError, result.content[0].text);
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["R01", "R02"]);
  assert.ok(originalViews.every(file => !fs.existsSync(path.join(root, file))));
  assert.ok(status.case_reviews.every(item => fs.existsSync(path.join(root, item.path))));
  result = await client.callTool({ name: "mcpee_specs_approve_proposals", arguments: {
    proposals: status.case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 })),
    reviewer: "Product owner", reason: "Approve the selected proposals.",
  } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unresolved or unreconciled/);
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["R01", "R02"]);
  result = await client.callTool({ name: "mcpee_specs_approve_proposals", arguments: {
    proposals: [{ id: "R02", sha256: status.case_reviews[1].sha256 }],
    reviewer: "Product owner", reason: "Approve the second proposal.",
  } });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(Object.hasOwn(JSON.parse(result.content[0].text), "preparation"), false);
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["R01", "A02"]);
  assert.equal(status.specification_approved, false);
  assert.deepEqual(status.case_reviews.map(item => path.posix.dirname(item.path)),
    ["docs/specifications/reviewed", "docs/specifications/approved"]);
  assert.ok(["proposed", "reviewed", "approved"].every(state =>
    !fs.existsSync(path.join(root, readFeature(root, slug).directory, state))));
  const approval = status.case_reviews[1].approval;
  const approvedView = status.case_reviews[1].path;
  assert.equal(status.case_reviews[1].approved, true);
  assert.equal(status.case_reviews[1].published, false);
  assert.match(approvedView, /A02 - /);
  assert.equal(path.posix.dirname(approvedView), "docs/specifications/approved");
  assert.equal(fs.existsSync(path.join(root, approvedView)), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, approval.snapshot))).case_id, "UC-002");
  const atomicDirectory = path.join(root, readFeature(root, slug).directory, ".atomic", "a02-staff-profile-details");
  assert.equal(fs.existsSync(atomicDirectory), false);
  result = await client.callTool({ name: "mcpee_specs_publish_proposals", arguments: {
    proposals: [{ id: "A02", sha256: status.case_reviews[1].sha256 }],
    reviewer: "Product owner", reason: "Publish the second specification.",
  } });
  assert.ok(!result.isError, result.content[0].text);
  const [published] = JSON.parse(result.content[0].text).results;
  assert.equal(published.id, "A02");
  assert.equal(published.status, "prepared");
  assert.equal(fs.existsSync(atomicDirectory), true);
  assert.equal(fs.existsSync(path.join(root, approvedView)), true);
  fs.appendFileSync(path.join(root, approvedView), "\nChanged after approval.\n");
  status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["R01", "P02"]);
  assert.equal(status.case_reviews[1].approved, false);
  assert.equal(fs.existsSync(path.join(root, approval.snapshot)), true);
  assert.equal(featureStatus(root, published.feature).specification_approved, false);
  require("../packages/spec-engine/src/proposal-identities").registerExistingProposals(root);
  const updated = featureStatus(root, slug).case_reviews[1];
  const link = path.posix.relative("docs/specifications", updated.path).split("/").map(encodeURIComponent).join("/");
  const workspaceIndex = fs.readFileSync(path.join(root, "docs/specifications/README.md"), "utf8");
  assert.equal(workspaceIndex.split(`](${link})`).length - 1, 1);
});

test("approval moves selected R cases to A without preparing implementation workspaces", t => {
  const { root, slug } = fixture(t, true, true, false, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const { publishProposals } = require("../packages/spec-engine/src/atomic-publication");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  const reviewed = select();
  const input = { proposals: [reviewed[1]], reviewer: "Product owner", reason: "Approve only the dependent case." };
  const approvedDependent = approveProposals(root, input);
  assert.equal(approvedDependent.results[0].case_reviews[1].proposal_id, "A02");
  assert.deepEqual(select().map(item => item.id), ["R01", "A02"]);
  assert.equal(path.posix.dirname(featureStatus(root, slug).case_reviews[1].path), "docs/specifications/approved");
  assert.equal(featureStatus(root, slug).case_reviews[1].approved, true);
  assert.equal(featureStatus(root, slug).case_reviews[1].published, false);
  assert.equal(readFeature(root, slug).lifecycle.case_publications?.["UC-001"], undefined);
  assert.equal(readFeature(root, slug).lifecycle.case_publications?.["UC-002"], undefined);
  assert.throws(() => publishProposals(root, { proposals: [select()[1]], reviewer: "Product owner",
    reason: "Prepare the dependent case." }), /Publish prerequisite proposals first/);
  assert.equal(readFeature(root, slug).lifecycle.case_publications?.["UC-002"], undefined);

  const prerequisite = { proposals: [select()[0]], reviewer: "Product owner", reason: "Approve the prerequisite." };
  assert.equal(approveProposals(root, prerequisite).results[0].case_reviews[0].proposal_id, "A01");
  const lifecycleBeforeRetry = readFeature(root, slug).lifecycle;
  assert.equal(approveProposals(root, input).results[0].case_reviews[1].proposal_id, "A02");
  assert.deepEqual(readFeature(root, slug).lifecycle, lifecycleBeforeRetry);
  const lifecycleBefore = readFeature(root, slug).lifecycle;
  const published = publishProposals(root, { proposals: select(), reviewer: "Product owner",
    reason: "Prepare both approved cases." });
  assert.deepEqual(published.results.map(item => item.id), ["A01", "A02"]);
  assert.deepEqual(readFeature(root, slug).lifecycle.case_approvals, lifecycleBefore.case_approvals);
  assert.equal(approveProposals(root, input).results[0].case_reviews[1].proposal_id, "A02");
  assert.throws(() => approveProposals(root, { ...input, reason: "A different approval." }), /changed state/i);
  assert.deepEqual(select().map(item => item.id), ["A01", "A02"]);
  assert.ok(select().every(item => !item.id.startsWith("ESPEC")));
});

test("dependent cases retain their prerequisite through verified promotion", async t => {
  const { root, slug, document, sources } = fixture(t, true, true, false, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const { publishProposals } = require("../packages/spec-engine/src/atomic-publication");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  const approval = approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve both proposals." });
  const approved = select();
  assert.deepEqual(approved.map(item => item.id), ["A01", "A02"]);
  assert.ok(approval.results[0].case_reviews.every(item => item.approved && !item.published));
  assert.throws(() => publishProposals(root, { proposals: [approved[1]], reviewer: "Product owner",
    reason: "Prepare the dependent proposal." }), /Publish prerequisite proposals first/);
  assert.deepEqual(select().map(item => item.id), ["A01", "A02"]);
  const result = publishProposals(root, { proposals: approved.reverse(), reviewer: "Product owner", reason: "Prepare both cases again." });
  result.results.sort((left, right) => left.id.localeCompare(right.id));
  assert.deepEqual(result.results.map(item => item.id), ["A01", "A02"]);
  const dependentDocument = JSON.parse(fs.readFileSync(path.join(root, readFeature(root, result.results[1].feature).manifest.document), "utf8"));
  assert.deepEqual(dependentDocument.use_cases[0].external_dependencies, [{
    feature: result.results[0].feature, case_id: "UC-001", specification_sha256: result.results[0].specification_sha256,
  }]);
  const external = structuredClone(document);
  external.slug = "external-reader";
  external.use_cases = [external.use_cases[1]];
  external.use_cases[0].slug = "external-reader";
  external.use_cases[0].dependencies = [];
  external.use_cases[0].external_dependencies = dependentDocument.use_cases[0].external_dependencies;
  external.coverage[0].use_cases = ["UC-002"];
  publishFunctionalSpec(root, JSON.stringify(external), sources, { automatic: true });
  reviewSpecification(root, { slug: "external-reader", reviewer: "Product owner",
    confirmSha256: currentDigest(root, "external-reader", "specification") });
  approve(root, "external-reader");
  const externalFile = readFeature(root, "external-reader").manifest.cases[0].path;
  const transitive = structuredClone(external);
  transitive.slug = "external-reader-summary";
  transitive.use_cases[0].slug = "external-reader-summary";
  transitive.use_cases[0].external_dependencies = [{ feature: "external-reader", case_id: "UC-002",
    specification_sha256: currentDigest(root, "external-reader", "specification") }];
  publishFunctionalSpec(root, JSON.stringify(transitive), sources, { automatic: true });
  const markdown = fs.readFileSync(path.join(root, externalFile), "utf8");
  const link = markdown.match(/\[UC-001 \([^)]+\)\]\(([^)]+)\)/);
  assert.ok(link);
  assert.equal(path.resolve(root, path.posix.dirname(externalFile), decodeURIComponent(link[1])),
    path.resolve(root, result.results[0].path));
  assert.equal(featureStatus(root, slug).specification_approved, false);
  const dependentSlug = result.results[1].feature;
  const plan = {
    title: "Staff detail implementation", specification_sha256: currentDigest(root, dependentSlug, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff profile details.", use_cases: ["UC-002"], paths: ["src/staff.js", "tests/staff.test.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff details are displayed." }],
    risks: [], open_questions: [],
  };
  publishPhase(root, dependentSlug, "plan", JSON.stringify(plan));
  publishPhase(root, dependentSlug, "tasks", JSON.stringify({
    title: "Deliver staff details", specification_sha256: currentDigest(root, dependentSlug, "specification"),
    plan_sha256: currentDigest(root, dependentSlug, "plan"),
    tasks: [{ id: "TASK-001", description: "Implement and validate staff details.", use_cases: ["UC-002"],
      paths: ["src/staff.js", "tests/staff.test.js"], depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  }));
  assert.throws(() => require("../packages/spec-engine/src/phases").prepareImplementationValidation(root, dependentSlug),
    /verify external prerequisite/i);
  const prerequisite = result.results[0].feature;
  publishPhase(root, prerequisite, "plan", JSON.stringify({
    title: "Staff implementation", specification_sha256: currentDigest(root, prerequisite, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff profiles.", use_cases: ["UC-001"],
      paths: ["src/staff.js", "tests/staff.test.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff profiles are available." }],
    risks: [], open_questions: [],
  }));
  publishPhase(root, prerequisite, "tasks", JSON.stringify({
    title: "Deliver staff profiles", specification_sha256: currentDigest(root, prerequisite, "specification"),
    plan_sha256: currentDigest(root, prerequisite, "plan"),
    tasks: [{ id: "TASK-001", description: "Implement and validate staff profiles.", use_cases: ["UC-001"],
      paths: ["src/staff.js", "tests/staff.test.js"], depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  }));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(path.join(root, "src", "staff.js"), "module.exports = ['staff'];\n");
  fs.writeFileSync(path.join(root, "tests", "staff.test.js"),
    "require('node:test')('staff', () => require('node:assert/strict').deepEqual(require('../src/staff'), ['staff']));\n");
  const canonical = require("../packages/spec-engine/src/phases").prepareImplementationValidation(root, prerequisite);
  const runFile = ".mcpee/prerequisite-check.json";
  fs.writeFileSync(path.join(root, runFile), JSON.stringify(canonical.spec));
  const { executeRunSpec, loadRunSpec } = require("../packages/evaluation-engine/src/evaluate");
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let report;
  try {
    report = await executeRunSpec(root, loadRunSpec(root, runFile), {
      approveStep: async () => true, impactPreflight: { status: "ready" },
    });
  } finally {
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
  }
  assert.equal(report.status, "passed");
  const externalBefore = readFeature(root, "external-reader");
  const externalManifestPath = path.join(root, externalBefore.directory, "manifest.json");
  const externalLifecyclePath = path.join(root, externalBefore.directory, "lifecycle.json");
  const externalDocumentPath = path.join(root, externalBefore.manifest.document);
  const savedExternal = [externalManifestPath, externalLifecyclePath, externalDocumentPath]
    .map(file => fs.readFileSync(file));
  const staleDocument = JSON.parse(savedExternal[2]);
  staleDocument.use_cases[0].external_dependencies[0].specification_sha256 = "0".repeat(64);
  const staleDocumentBytes = Buffer.from(`${JSON.stringify(staleDocument, null, 2)}\n`);
  externalBefore.manifest.cases[0].external_dependencies[0].specification_sha256 = "0".repeat(64);
  externalBefore.manifest.document_sha256 = hash(staleDocumentBytes);
  fs.writeFileSync(externalDocumentPath, staleDocumentBytes);
  fs.writeFileSync(externalManifestPath, `${JSON.stringify(externalBefore.manifest, null, 2)}\n`);
  externalBefore.lifecycle.approvals.specification.sha256 = currentDigest(root, "external-reader", "specification");
  fs.writeFileSync(externalLifecyclePath, `${JSON.stringify(externalBefore.lifecycle, null, 2)}\n`);
  assert.throws(() => require("../packages/spec-engine/src/verification").recordImplementationVerification(
    root, prerequisite, canonical, report.file), /does not match the previously validated specification/i);
  assert.deepEqual(fs.readFileSync(externalDocumentPath), staleDocumentBytes);
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "A01");
  [externalManifestPath, externalLifecyclePath, externalDocumentPath]
    .forEach((file, index) => fs.writeFileSync(file, savedExternal[index]));
  const inconsistentDocument = JSON.parse(savedExternal[2]);
  inconsistentDocument.use_cases[0].external_dependencies[0].case_id = "UC-999";
  const inconsistentBytes = Buffer.from(`${JSON.stringify(inconsistentDocument, null, 2)}\n`);
  const inconsistentManifest = JSON.parse(savedExternal[0]);
  inconsistentManifest.document_sha256 = hash(inconsistentBytes);
  fs.writeFileSync(externalDocumentPath, inconsistentBytes);
  fs.writeFileSync(externalManifestPath, `${JSON.stringify(inconsistentManifest, null, 2)}\n`);
  const inconsistentLifecycle = JSON.parse(savedExternal[1]);
  inconsistentLifecycle.approvals.specification.sha256 = currentDigest(root, "external-reader", "specification");
  fs.writeFileSync(externalLifecyclePath, `${JSON.stringify(inconsistentLifecycle, null, 2)}\n`);
  assert.throws(() => require("../packages/spec-engine/src/verification").recordImplementationVerification(
    root, prerequisite, canonical, report.file), /external dependency external-reader has unvalidated changes/i);
  assert.deepEqual(fs.readFileSync(externalDocumentPath), inconsistentBytes);
  [externalManifestPath, externalLifecyclePath, externalDocumentPath]
    .forEach((file, index) => fs.writeFileSync(file, savedExternal[index]));
  fs.appendFileSync(path.join(root, externalFile), "\nUnreviewed edit.\n");
  const editedExternal = fs.readFileSync(path.join(root, externalFile), "utf8");
  assert.throws(() => require("../packages/spec-engine/src/verification").recordImplementationVerification(
    root, prerequisite, canonical, report.file), /external dependency external-reader has unvalidated changes/i);
  assert.equal(fs.readFileSync(path.join(root, externalFile), "utf8"), editedExternal);
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "A01");
  fs.writeFileSync(path.join(root, externalFile), markdown);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, prerequisite, canonical, report.file);
  const dependentAfter = readFeature(root, dependentSlug);
  const dependency = dependentAfter.manifest.cases[0].external_dependencies[0];
  assert.equal(dependency.specification_sha256, currentDigest(root, prerequisite, "specification"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, dependentAfter.manifest.document), "utf8"))
    .use_cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  const externalAfter = readFeature(root, "external-reader");
  assert.equal(externalAfter.manifest.cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, externalAfter.manifest.document), "utf8"))
    .use_cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  assert.equal(featureStatus(root, "external-reader").reviews.specification.approved, true);
  assert.equal(featureStatus(root, "external-reader").document_review.current, true);
  assert.equal(featureStatus(root, "external-reader").case_reviews[0].reviewed, true);
  assert.equal(featureStatus(root, "external-reader").authoritative, false);
  const transitiveAfter = readFeature(root, "external-reader-summary");
  assert.equal(transitiveAfter.manifest.cases[0].external_dependencies[0].specification_sha256,
    currentDigest(root, "external-reader", "specification"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, transitiveAfter.manifest.document), "utf8"))
    .use_cases[0].external_dependencies[0].specification_sha256, currentDigest(root, "external-reader", "specification"));
  const externalDigestAfter = currentDigest(root, "external-reader", "specification");
  require("../packages/spec-engine/src/atomic-publication").promoteVerifiedCase(root, prerequisite);
  assert.equal(currentDigest(root, "external-reader", "specification"), externalDigestAfter);
  const updatedLink = fs.readFileSync(path.join(root, externalFile), "utf8").match(/\[UC-001 \([^)]+\)\]\(([^)]+)\)/);
  assert.equal(path.resolve(root, path.posix.dirname(externalFile), decodeURIComponent(updatedLink[1])),
    path.resolve(root, readFeature(root, prerequisite).manifest.index));
  assert.doesNotThrow(() => require("../packages/spec-engine/src/phases").prepareImplementationValidation(root, dependentSlug));
  const updatedPlan = fs.readFileSync(path.join(root, dependentAfter.directory, "plan.json"), "utf8");
  fs.appendFileSync(path.join(root, readFeature(root, prerequisite).manifest.index), "\nChanged prerequisite.\n");
  assert.throws(() => validatePhase(root, dependentSlug, "plan", updatedPlan), /prerequisite.*changed/i);
});

test("whole-feature review and approval preserve published cases inside their original bundle", t => {
  const { root, slug } = fixture(t, true, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const first = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  reviewProposals(root, { proposals: first(), reviewer: "Product owner" });
  approveProposals(root, { proposals: first(), reviewer: "Product owner", reason: "Approve this proposal." });
  const { results } = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: first(), reviewer: "Product owner", reason: "Publish this proposal.",
  });
  const directory = readFeature(root, slug).directory;
  const digest = currentDigest(root, results[0].feature, "specification");
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  assert.equal(featureStatus(root, slug).document_state, "reviewed");
  assert.equal(readFeature(root, slug).directory, directory);
  assert.equal(currentDigest(root, results[0].feature, "specification"), digest);
  approve(root, slug);
  assert.equal(featureStatus(root, slug).document_state, "approved");
  assert.equal(featureStatus(root, results[0].feature).specification_approved, true);
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "A01");
  assert.equal(readFeature(root, results[0].feature).manifest.index, featureStatus(root, slug).case_reviews[0].path);
  migrateDrafts(root);
  assert.equal(featureStatus(root, results[0].feature).specification_approved, true);
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "A01");
});

test("startup routing isolates one approved case without treating it as authoritative", t => {
  const { root, slug } = fixture(t, true, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve both proposals." });
  const { results } = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: select(), reviewer: "Product owner", reason: "Publish both proposals.",
  });
  const route = require("../packages/routing-engine/src/route").routeTask(root,
    `Start the application and inspect ${results[0].feature}.`);
  assert.deepEqual(route.approved_specs.map(spec => spec.slug), []);
  assert.ok(route.context_excluded_source_prefixes.includes(results[1].path));
  assert.ok(!route.context_excluded_source_prefixes.includes(results[0].path));
});

test("reconciliation resolves predecessors in atomic workspaces", t => {
  const { root, slug, document, sources } = fixture(t, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve the proposal." });
  const { results } = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: select(), reviewer: "Product owner", reason: "Prepare the proposal.",
  });
  publishFunctionalSpec(root, JSON.stringify({ ...document, slug: "staff-revision" }), sources, {
    automatic: true, authoringScope: { id: "sync-staff", predecessors: [results[0].feature] },
  });
  require("../packages/source-engine/src/sync").syncProject(root, { tools: [], graphify: { installed: false } });
  const report = require("../packages/spec-engine/src/reconciliation").buildSpecificationReconciliation(root);
  const pair = report.predecessor_changes.find(item => item.successor.feature === "staff-revision");
  assert.equal(pair.predecessor.feature, results[0].feature);
  assert.equal(pair.predecessor.missing, undefined);
  assert.equal(pair.predecessor.authoritative, false);
});

test("confirmed supersession retains history and routes only the verified successor", async t => {
  const { root, slug, document, sources } = fixture(t, true);
  const successor = "staff-revision";
  const replacementSource = "knowledge/sources/business/staff-revision.md";
  fs.copyFileSync(path.join(root, sources[0].path), path.join(root, replacementSource));
  const successorSources = prepareFunctionalSources(root, [replacementSource]);
  const revised = structuredClone(document);
  revised.slug = successor;
  revised.use_cases[0].evidence[0].path = replacementSource;
  revised.coverage[0].path = replacementSource;
  publishFunctionalSpec(root, JSON.stringify(revised), successorSources, {
    automatic: true, authoringScope: { id: "sync-staff", predecessors: [slug] },
  });
  const verify = async feature => {
    reviewSpecification(root, { slug: feature, reviewer: "Product owner",
      confirmSha256: currentDigest(root, feature, "specification") });
    approve(root, feature);
    const { canonical, report } = await prepareStaffVerification(root, feature, ["UC-001"]);
    require("../packages/spec-engine/src/verification").recordImplementationVerification(root, feature, canonical, report.file);
  };
  await verify(slug);
  const supersession = require("../packages/spec-engine/src/supersession");
  const input = { previous: slug, successor, reviewer: "Product owner", reason: "Replace the old staff behavior." };
  assert.throws(() => supersession.previewSupersession(root, input), /approved and verified/);
  await verify(successor);
  publishFunctionalSpec(root, JSON.stringify({ ...revised, slug: "staff-dependent" }), successorSources, { automatic: true });
  const dependent = readFeature(root, "staff-dependent");
  const dependentPath = path.join(root, dependent.manifest.document);
  const dependentBytes = fs.readFileSync(dependentPath);
  const editedDependent = JSON.parse(dependentBytes);
  editedDependent.use_cases[0].external_dependencies = [{
    feature: slug, case_id: "UC-001", specification_sha256: currentDigest(root, slug, "specification"),
  }];
  fs.writeFileSync(dependentPath, JSON.stringify(editedDependent));
  assert.throws(() => supersession.previewSupersession(root, input), /dependent specification.*unvalidated edits/i);
  fs.writeFileSync(dependentPath, dependentBytes);
  const previous = readFeature(root, slug);
  const previousBytes = fs.readFileSync(path.join(root, previous.manifest.index));
  const preview = supersession.previewSupersession(root, input);
  const cliPreview = JSON.parse(execFileSync(process.execPath, [
    path.resolve(__dirname, "../packages/cli/bin/mcpee.js"), "specs", "supersession-preview",
    "--project", root, "--previous", slug, "--successor", successor,
    "--reviewer", input.reviewer, "--reason", input.reason,
  ], { encoding: "utf8", timeout: 30000 }));
  assert.equal(cliPreview.confirm_sha256, preview.confirm_sha256);
  assert.equal(featureStatus(root, slug).authoritative, true);
  assert.throws(() => supersession.confirmSupersession(root, { ...input, confirmSha256: "0".repeat(64) }), /preview changed/);
  assert.equal(featureStatus(root, slug).authoritative, true);
  const runs = path.join(root, ".mcpee", "state", "runs");
  fs.mkdirSync(runs, { recursive: true });
  const activeRun = path.join(runs, "active.json");
  fs.writeFileSync(activeRun, JSON.stringify({ status: "running", owner_pid: process.pid, run_id: "active" }));
  assert.throws(() => supersession.confirmSupersession(root, { ...input, confirmSha256: preview.confirm_sha256 }),
    /cannot run during active run/);
  fs.unlinkSync(activeRun);
  assert.equal(featureStatus(root, slug).authoritative, true);
  supersession.confirmSupersession(root, { ...input, confirmSha256: preview.confirm_sha256 });
  assert.deepEqual(fs.readFileSync(path.join(root, previous.manifest.index)), previousBytes);
  assert.equal(featureStatus(root, slug).authoritative, false);
  assert.equal(featureStatus(root, slug).superseded.current, true);
  assert.equal(featureStatus(root, successor).authoritative, true);
  const reconciliation = require("../packages/spec-engine/src/reconciliation").buildSpecificationReconciliation(root);
  assert.equal(reconciliation.predecessor_changes.find(item =>
    item.successor.feature === successor && item.predecessor.feature === slug).status, "superseded");
  assert.equal(require("../packages/spec-engine/src/lifecycle").canonicalArtifacts(root)
    .find(item => item.path === previous.manifest.index).authority, "historical-specification");
  assert.throws(() => validatePhase(root, slug, "plan",
    fs.readFileSync(path.join(root, previous.directory, "plan.json"), "utf8")), /superseded specification is historical/i);
  const specs = listBrownfieldSpecs(root).filter(item => item.status === "approved");
  assert.ok(!specs.some(item => item.slug === slug));
  assert.ok(specs.some(item => item.slug === successor));
  fs.unlinkSync(path.join(root, sources[0].path));
  require("../packages/source-engine/src/sync").syncProject(root, { tools: [], graphify: { installed: false } });
  const scopes = require("../packages/spec-engine/src/scopes");
  const incremental = scopes.withSpecificationScopePlanning(root, () => scopes.buildSpecificationScopes(root), { incremental: true });
  assert.ok(!incremental.blocked.some(item => item.path === sources[0].path && item.reason === "source-removed"));
  fs.appendFileSync(path.join(root, readFeature(root, successor).manifest.index), "\nUnreviewed change.\n");
  assert.equal(featureStatus(root, slug).superseded.current, false);
  assert.throws(() => listBrownfieldSpecs(root), /supersession evidence changed/);
  const stale = require("../packages/spec-engine/src/reconciliation").buildSpecificationReconciliation(root);
  assert.equal(stale.predecessor_changes.find(item =>
    item.successor.feature === successor && item.predecessor.feature === slug).status, "stale");
});

test("case-level supersession preserves sibling contracts and follows verified chains", async t => {
  const { root, slug, document, sources } = fixture(t, true, true, false, true, "separate");
  const successorSource = "knowledge/sources/business/staff-roster.md";
  fs.copyFileSync(path.join(root, sources[0].path), path.join(root, successorSource));
  const successorSources = prepareFunctionalSources(root, [successorSource]);
  const replacement = structuredClone(document);
  replacement.slug = "staff-roster";
  replacement.title = "Current staff roster";
  replacement.use_cases = [replacement.use_cases[0]];
  replacement.use_cases[0].title = "Read the current staff roster";
  replacement.use_cases[0].evidence[0].path = successorSource;
  replacement.coverage = [{ ...replacement.coverage[0], path: successorSource, use_cases: ["UC-001"] }];
  publishFunctionalSpec(root, JSON.stringify(replacement), successorSources, { automatic: true });
  const latest = { ...replacement, slug: "staff-roster-current", title: "Latest staff roster" };
  publishFunctionalSpec(root, JSON.stringify(latest), successorSources, { automatic: true });
  const verify = async (feature, cases) => {
    reviewSpecification(root, { slug: feature, reviewer: "Product owner",
      confirmSha256: currentDigest(root, feature, "specification") });
    approve(root, feature);
    const { canonical, report } = await prepareStaffVerification(root, feature, cases);
    require("../packages/spec-engine/src/verification").recordImplementationVerification(root, feature, canonical, report.file);
  };
  await verify(slug, ["UC-001", "UC-002"]);
  await verify(replacement.slug, ["UC-001"]);
  await verify(latest.slug, ["UC-001"]);
  const dependent = structuredClone(replacement);
  dependent.slug = "external-staff-reader";
  dependent.use_cases[0].external_dependencies = [{
    feature: slug, case_id: "UC-001", specification_sha256: currentDigest(root, slug, "specification"),
  }];
  publishFunctionalSpec(root, JSON.stringify(dependent), successorSources, { automatic: true });
  const circular = structuredClone(dependent);
  circular.slug = "staff-circular";
  publishFunctionalSpec(root, JSON.stringify(circular), successorSources, { automatic: true });
  await verify(circular.slug, ["UC-001"]);
  const validateDependent = () => validatePhase(root, dependent.slug, "plan", JSON.stringify({
    title: "Read staff information", specification_sha256: currentDigest(root, dependent.slug, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff information.",
      use_cases: ["UC-001"], paths: ["src/staff.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff information is available." }],
    risks: [], open_questions: [],
  }));
  const api = require("../packages/spec-engine/src/supersession");
  const first = { previous: slug, previousCaseId: "UC-001", successor: replacement.slug,
    reviewer: "Product owner", reason: "Replace the staff roster behavior." };
  assert.throws(() => api.previewSupersession(root, { ...first, successor: circular.slug }), /circular prerequisite/);
  const preview = api.previewSupersession(root, first);
  assert.ok(preview.affected_dependencies.some(item => item.feature === slug && item.case_id === "UC-002"));
  assert.ok(preview.affected_dependencies.some(item => item.feature === dependent.slug));
  api.confirmSupersession(root, { ...first, confirmSha256: preview.confirm_sha256 });
  assert.equal(api.resolveDependency(root, dependent.use_cases[0].external_dependencies[0]).status.id, replacement.slug);
  assert.doesNotThrow(validateDependent);
  const current = featureStatus(root, slug);
  assert.equal(current.case_reviews[0].authoritative, false);
  assert.equal(current.case_reviews[1].authoritative, true);
  fs.unlinkSync(path.join(root, sources[0].path));
  require("../packages/source-engine/src/sync").syncProject(root, { tools: [], graphify: { installed: false } });
  const scopes = require("../packages/spec-engine/src/scopes");
  const incremental = scopes.withSpecificationScopePlanning(root, () => scopes.buildSpecificationScopes(root), { incremental: true });
  assert.ok(!incremental.blocked.some(item => item.path === sources[0].path && item.reason === "source-removed"));
  assert.ok(!incremental.scopes.some(scope => scope.sources.some(item => item.path === sources[1].path)));
  const reconciliation = require("../packages/spec-engine/src/reconciliation").buildSpecificationReconciliation(root);
  assert.ok(!reconciliation.removed_sources.some(item => item.path === sources[0].path));
  const { listProjectSpecifications, prepareApprovedSpecContext } = require("../packages/spec-engine/src/contracts");
  const selected = listProjectSpecifications(root).filter(item => item.status === "approved");
  const remaining = selected.find(item => item.slug === slug);
  assert.deepEqual(remaining.case_selections.map(item => item.id), ["UC-002"]);
  const context = prepareApprovedSpecContext(root, { approved_specs: selected });
  assert.match(context.content, /Read a staff profile/);
  assert.doesNotMatch(context.content, /Browse the public staff profiles/);
  assert.match(context.content, /about-us\/UC-001 -> staff-roster\/UC-001/);
  const plan = require("../packages/routing-engine/src/route").routeTask(root, "Update the staff profile");
  assert.deepEqual(plan.approved_specs.find(item => item.slug === slug).case_selections.map(item => item.id), ["UC-002"]);
  assert.ok(!plan.knowledge.some(item => item.source_path === current.case_reviews[0].path));
  assert.ok(!plan.knowledge_graph.some(item => item.source_path === current.case_reviews[0].path));
  const second = { previous: replacement.slug, successor: latest.slug,
    reviewer: "Product owner", reason: "Replace the roster with its newer version." };
  const next = api.previewSupersession(root, second);
  assert.ok(next.affected_dependencies.some(item => item.feature === slug && item.case_id === "UC-002"));
  api.confirmSupersession(root, { ...second, confirmSha256: next.confirm_sha256 });
  const prior = featureStatus(root, slug).case_reviews[0].superseded;
  assert.equal(prior.current, true);
  assert.equal(prior.current_successor.feature, latest.slug);
  assert.equal(featureStatus(root, slug).case_reviews[1].authoritative, true);
  assert.equal(api.resolveDependency(root, dependent.use_cases[0].external_dependencies[0]).status.id, latest.slug);
  assert.doesNotThrow(validateDependent);
  const updatedContext = prepareApprovedSpecContext(root, {
    approved_specs: listProjectSpecifications(root).filter(item => item.status === "approved"),
  });
  assert.match(updatedContext.content, /about-us\/UC-001 -> staff-roster-current\/UC-001/);
  assert.notDeepEqual(updatedContext.approvedSpecHashes, context.approvedSpecHashes);
  const merge = { previous: slug, previousCaseId: "UC-002", successor: latest.slug,
    reviewer: "Product owner", reason: "Merge the profile behavior into the current roster." };
  const mergePreview = api.previewSupersession(root, merge);
  api.confirmSupersession(root, { ...merge, confirmSha256: mergePreview.confirm_sha256 });
  assert.equal(featureStatus(root, slug).fully_superseded, true);
  assert.equal(listProjectSpecifications(root).find(item => item.slug === slug).status, "historical");
  const storage = require("../packages/spec-engine/src/storage");
  const numberedCasePath = storage.numberedCasePath;
  const latestStatus = featureStatus(root, latest.slug);
  const latestDirectory = readFeature(root, latest.slug).directory;
  try {
    storage.numberedCasePath = (id, name) => `${latestDirectory}/approved/${id} - ${name}.md`;
    require("../packages/spec-engine/src/canonical-case-moves").moveCanonicalCases(root, latest.slug,
      [{ case_id: "UC-001", id: latestStatus.case_reviews[0].proposal_id }], { verifiedFeaturePromotion: true });
  } finally {
    storage.numberedCasePath = numberedCasePath;
  }
  assert.equal(featureStatus(root, slug).case_reviews[0].superseded.current, true);
  const move = readFeature(root, latest.slug).lifecycle.transitions.at(-1);
  const movePath = path.join(root, move.report);
  const moveBytes = fs.readFileSync(movePath);
  fs.appendFileSync(movePath, "\n");
  assert.throws(() => featureStatus(root, slug), /supersession relocation evidence changed/i);
  fs.writeFileSync(movePath, moveBytes);
  require("../packages/spec-engine/src/lifecycle").refreshWorkspaceIndex(root);
  assert.equal(featureStatus(root, slug).case_reviews[0].superseded.current, true);
  assert.equal(api.resolveDependency(root, dependent.use_cases[0].external_dependencies[0]).status.id, latest.slug);
  const latestCase = path.join(root, featureStatus(root, latest.slug).case_reviews[0].path);
  fs.appendFileSync(latestCase, "\nUnreviewed change.\n");
  assert.throws(() => listProjectSpecifications(root), /supersession evidence changed/i);
  assert.throws(() => api.resolveDependency(root, dependent.use_cases[0].external_dependencies[0]), /supersession.*(changed|stale)/i);
});

test("moving a shared atomic case preserves its confirmed supersession evidence", async t => {
  const { root, slug, document, sources } = fixture(t, true);
  const identities = require("../packages/spec-engine/src/proposal-identities");
  const selection = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  identities.reviewProposals(root, { proposals: selection(), reviewer: "Product owner" });
  identities.approveProposals(root, {
    proposals: selection(), reviewer: "Product owner", reason: "Approve this proposal.",
  });
  const approved = selection();
  const prepared = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: approved, reviewer: "Product owner", reason: "Prepare this approved proposal.",
  });
  const atomic = prepared.results[0].feature;
  const verification = require("../packages/spec-engine/src/verification");
  const first = await prepareStaffVerification(root, atomic, ["UC-001"]);
  verification.recordImplementationVerification(root, atomic, first.canonical, first.report.file);

  const replacement = { ...structuredClone(document), slug: "staff-replacement", title: "Replacement staff" };
  publishFunctionalSpec(root, JSON.stringify(replacement), sources, { automatic: true });
  reviewSpecification(root, { slug: replacement.slug, reviewer: "Product owner",
    confirmSha256: currentDigest(root, replacement.slug, "specification") });
  approve(root, replacement.slug);
  const next = await prepareStaffVerification(root, replacement.slug, ["UC-001"]);
  verification.recordImplementationVerification(root, replacement.slug, next.canonical, next.report.file);

  const supersession = require("../packages/spec-engine/src/supersession");
  const request = { previous: atomic, successor: replacement.slug, reviewer: "Product owner",
    reason: "Replace the verified staff behavior." };
  const preview = supersession.previewSupersession(root, request);
  supersession.confirmSupersession(root, { ...request, confirmSha256: preview.confirm_sha256 });
  const storage = require("../packages/spec-engine/src/storage");
  const numberedCasePath = storage.numberedCasePath;
  const oldDirectory = readFeature(root, slug).directory;
  try {
    storage.numberedCasePath = (id, name) => `${oldDirectory}/approved/${id} - ${name}.md`;
    require("../packages/spec-engine/src/canonical-case-moves").moveCanonicalCases(root, slug,
      [{ case_id: "UC-001", id: "ESPEC01" }], { references: [atomic], verifiedPromotion: true });
  } finally {
    storage.numberedCasePath = numberedCasePath;
  }
  assert.equal(supersession.supersessionFor(root, preview.previous.number).current, true);
  assert.equal(featureStatus(root, atomic).implementation_verified, true);
  const transition = readFeature(root, atomic).lifecycle.transitions.at(-1);
  const reportPath = path.join(root, transition.report);
  const report = fs.readFileSync(reportPath);
  fs.appendFileSync(reportPath, "\n");
  assert.throws(() => supersession.supersessionFor(root, preview.previous.number), /relocation evidence changed/i);
  fs.writeFileSync(reportPath, report);
  const legacyCase = featureStatus(root, atomic).case_reviews[0].path;
  const legacyBytes = fs.readFileSync(path.join(root, legacyCase));
  const currentCase = numberedCasePath("ESPEC01", readFeature(root, slug).manifest.cases[0].name);
  const implementation = path.join(root, "src", "staff.js");
  const implementationBytes = fs.readFileSync(implementation);
  fs.appendFileSync(implementation, "// unverified change\n");
  assert.throws(() => require("../packages/spec-engine/src/lifecycle").refreshWorkspaceIndex(root), /verification|stale/i);
  assert.deepEqual(fs.readFileSync(path.join(root, legacyCase)), legacyBytes);
  assert.equal(fs.existsSync(path.join(root, currentCase)), false);
  fs.writeFileSync(implementation, implementationBytes);
  fs.writeFileSync(path.join(root, currentCase), "Owner content\n");
  assert.throws(() => require("../packages/spec-engine/src/lifecycle").refreshWorkspaceIndex(root), /destination already exists/i);
  assert.equal(fs.readFileSync(path.join(root, currentCase), "utf8"), "Owner content\n");
  assert.deepEqual(fs.readFileSync(path.join(root, legacyCase)), legacyBytes);
  fs.unlinkSync(path.join(root, currentCase));
  require("../packages/spec-engine/src/lifecycle").refreshWorkspaceIndex(root);
  assert.equal(supersession.supersessionFor(root, preview.previous.number).current, true);
  assert.match(featureStatus(root, atomic).case_reviews[0].path, /^docs\/specifications\/current\/ESPEC01/);
});

test("whole-feature verification promotes every case and rebases dependent atomic workspaces", async t => {
  const { root, slug, document, sources } = fixture(t, true, true, false, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve both cases." });
  const prepared = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: select(), reviewer: "Product owner", reason: "Prepare both approved cases.",
  });
  const first = prepared.results.find(item => item.id === "A01").feature;
  const second = prepared.results.find(item => item.id === "A02").feature;
  const external = structuredClone(document);
  external.slug = "external-reader";
  external.use_cases = [external.use_cases[1]];
  external.use_cases[0].slug = "external-reader";
  external.use_cases[0].dependencies = [];
  external.use_cases[0].external_dependencies = [{ feature: first, case_id: "UC-001",
    specification_sha256: currentDigest(root, first, "specification") }];
  external.coverage[0].use_cases = ["UC-002"];
  publishFunctionalSpec(root, JSON.stringify(external), sources, { automatic: true });
  approve(root, slug);
  const lifecyclePath = path.join(root, readFeature(root, slug).directory, "lifecycle.json");
  const lifecycle = JSON.parse(fs.readFileSync(lifecyclePath, "utf8"));
  lifecycle.case_publications = Object.fromEntries(Object.entries(lifecycle.case_publications).reverse());
  fs.writeFileSync(lifecyclePath, `${JSON.stringify(lifecycle, null, 2)}\n`);
  const { promoteVerifiedFeature, moveCanonicalCases } = require("../packages/spec-engine/src/canonical-case-moves");
  assert.throws(() => promoteVerifiedFeature(root, slug), /verification/i);
  assert.throws(() => moveCanonicalCases(root, slug, [{ case_id: "UC-001", id: "ESPEC01" }],
    { verifiedFeaturePromotion: true }), /verification/i);
  const { canonical, report } = await prepareStaffVerification(root, slug, ["UC-001", "UC-002"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, canonical, report.file);
  const status = featureStatus(root, slug);
  assert.equal(status.authoritative, true);
  assert.equal(status.implementation_verified, true);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["ESPEC01", "ESPEC02"]);
  assert.ok(status.case_reviews.every(item => item.published));
  const index = fs.readFileSync(path.join(root, "docs", "specifications", "README.md"), "utf8");
  assert.match(index, /\[Browse the public staff profiles\]\(current\/ESPEC01%20-%20about-us-staff\.md\) \(ESPEC01\) \| about-us \| approved \| verified \/ verificada \|/);
  assert.match(index, /\[Read a staff profile\]\(current\/ESPEC02%20-%20staff-profile-details\.md\) \(ESPEC02\) \| about-us \| approved \| verified \/ verificada \|/);
  const dependent = readFeature(root, second);
  const dependency = dependent.manifest.cases[0].external_dependencies[0];
  assert.equal(dependency.feature, first);
  assert.equal(dependency.specification_sha256, currentDigest(root, first, "specification"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, dependent.manifest.document), "utf8"))
    .use_cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  const externalAfter = readFeature(root, "external-reader");
  assert.equal(externalAfter.manifest.cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, externalAfter.manifest.document), "utf8"))
    .use_cases[0].external_dependencies[0].specification_sha256, dependency.specification_sha256);
  assert.equal(featureStatus(root, first).specification_approved, true);
  assert.equal(featureStatus(root, second).specification_approved, true);
  assert.equal(featureStatus(root, first).implementation_verified, false);
  assert.equal(featureStatus(root, first).case_reviews[0].proposal_id, "ESPEC01");
  assert.equal(featureStatus(root, second).case_reviews[0].proposal_id, "ESPEC02");
  const directory = readFeature(root, slug).directory;
  const verificationPath = path.join(root, directory, "verification.json");
  const verification = fs.readFileSync(verificationPath);
  const record = JSON.parse(verification);
  for (const stage of ["specification", "plan", "tasks"]) {
    assert.equal(record[`${stage}_sha256`], currentDigest(root, slug, stage));
  }
  const move = readFeature(root, slug).lifecycle.transitions.filter(item => item.reason === "canonical-case-move").at(-1);
  const moveReport = JSON.parse(fs.readFileSync(path.join(root, move.report), "utf8"));
  assert.ok(moveReport.verifications.some(item => item.feature === slug && item.evidence.length));
  assert.equal(promoteVerifiedFeature(root, slug).status, "unchanged");
  assert.deepEqual(fs.readFileSync(verificationPath), verification);
  const atomic = await prepareStaffVerification(root, first, ["UC-001"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, first, atomic.canonical, atomic.report.file);
  assert.equal(readFeature(root, slug).lifecycle.case_publications["UC-001"].status, "published");
  assert.equal(featureStatus(root, first).implementation_verified, true);
  assert.equal(featureStatus(root, slug).implementation_verified, true);
  const registryPath = path.join(root, ".mcpee", "state", "proposal-identities.json");
  const registry = fs.readFileSync(registryPath);
  const missingIdentity = JSON.parse(registry);
  missingIdentity.entries = missingIdentity.entries.filter(item => !(item.feature === slug && item.case_id === "UC-002"));
  fs.writeFileSync(registryPath, JSON.stringify(missingIdentity));
  assert.throws(() => promoteVerifiedFeature(root, slug), /existing ESPEC case has no registered identity|invalid or duplicate specification artifact paths/i);
  assert.ok(fs.existsSync(path.join(root, status.case_reviews[1].path)));
  fs.writeFileSync(registryPath, registry);
  fs.appendFileSync(path.join(root, "src", "staff.js"), "// drift\n");
  const stale = featureStatus(root, slug);
  assert.equal(stale.implementation_verified, false);
  assert.equal(stale.authoritative, true);
  assert.deepEqual(stale.case_reviews.map(item => item.proposal_id), ["ESPEC01", "ESPEC02"]);
  assert.throws(() => promoteVerifiedFeature(root, slug), /verification/i);
});

test("whole-feature promotion preserves an independently verified case and its verification", async t => {
  const { root, slug } = fixture(t, true, true, false, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  approveProposals(root, { proposals: [select()[0]], reviewer: "Product owner", reason: "Approve the first case." });
  const approved = select()[0];
  const prepared = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: [approved], reviewer: "Product owner", reason: "Prepare the first approved case.",
  });
  const atomic = prepared.results[0].feature;
  const first = await prepareStaffVerification(root, atomic, ["UC-001"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, atomic, first.canonical, first.report.file);
  const previous = featureStatus(root, slug).case_reviews[0].path;
  assert.equal(featureStatus(root, atomic).implementation_verified, true);
  approve(root, slug);
  const whole = await prepareStaffVerification(root, slug, ["UC-001", "UC-002"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, whole.canonical, whole.report.file);
  const status = featureStatus(root, slug);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), ["ESPEC01", "ESPEC02"]);
  assert.equal(status.case_reviews[0].path, previous);
  assert.equal(featureStatus(root, atomic).implementation_verified, true);
  assert.equal(status.implementation_verified, true);
});

test("whole-feature promotion can be retried after a destination conflict", async t => {
  const { root, slug } = fixture(t, true);
  approve(root, slug);
  const { canonical, report } = await prepareStaffVerification(root, slug, ["UC-001"]);
  const original = featureStatus(root, slug).case_reviews[0].path;
  const destination = "docs/specifications/current/ESPEC01 - about-us-staff.md";
  assert.notEqual(destination, original);
  fs.mkdirSync(path.dirname(path.join(root, destination)), { recursive: true });
  fs.writeFileSync(path.join(root, destination), "Owner content; do not overwrite.\n");
  assert.throws(() => require("../packages/spec-engine/src/verification")
    .recordImplementationVerification(root, slug, canonical, report.file), /destination already exists/i);
  assert.equal(fs.readFileSync(path.join(root, destination), "utf8"), "Owner content; do not overwrite.\n");
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "A01");
  assert.equal(featureStatus(root, slug).implementation_verified, true);
  fs.unlinkSync(path.join(root, destination));
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, canonical, report.file);
  assert.equal(require("../packages/spec-engine/src/canonical-case-moves").promoteVerifiedFeature(root, slug).status, "unchanged");
  const status = featureStatus(root, slug);
  assert.equal(status.case_reviews[0].proposal_id, "ESPEC01");
  assert.equal(status.implementation_verified, true);
  assert.equal(status.specification_approved, true);
});

test("reviewed source drift survives atomic and whole-feature promotion", async t => {
  const { root, document } = fixture(t, true, true);
  const slug = "staff-with-reviewed-drift";
  document.slug = slug;
  const auxiliary = ".vscode/mcp.json";
  fs.mkdirSync(path.join(root, ".vscode"), { recursive: true });
  fs.writeFileSync(path.join(root, auxiliary), '{"servers":{"other":{"command":"node"}}}\n');
  document.coverage.push({ path: auxiliary, line: 1, status: "out-of-scope", use_cases: [],
    reason: "This integration configuration contains no staff behavior requirements." });
  const sources = prepareFunctionalSources(root, ["knowledge/sources/business/about.md", auxiliary]);
  publishFunctionalSpec(root, JSON.stringify(document), sources, { automatic: true });
  const expected = featureStatus(root, slug).case_reviews.map(item =>
    require("../packages/spec-engine/src/proposal-identities").proposalId(item.proposal_number, "ESPEC"));
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const first = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  reviewProposals(root, { proposals: first(), reviewer: "Product owner" });
  approveProposals(root, { proposals: first(), reviewer: "Product owner", reason: "Approve this case." });
  const atomic = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: first(), reviewer: "Product owner", reason: "Prepare this approved case.",
  }).results[0].feature;
  approve(root, slug);
  const reviews = new Map();
  const atomicCheck = await prepareStaffVerification(root, atomic, ["UC-001"], {
    beforeValidation: () => {
      fs.appendFileSync(path.join(root, auxiliary), " \n");
      const { previewSourceDrift, recordSourceDriftReview } = require("../packages/spec-engine/src/source-drift-review");
      for (const id of [slug, atomic]) {
        const preview = previewSourceDrift(root, id, auxiliary);
        const review = recordSourceDriftReview(root, { slug: id, sourcePath: auxiliary, reviewer: "Owner",
          findings: "The integration configuration remains outside staff requirements.", confirmSha256: preview.review_sha256 });
        reviews.set(id, review.path);
      }
    },
  });
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, atomic, atomicCheck.canonical, atomicCheck.report.file);
  assert.equal(featureStatus(root, atomic).implementation_verified, true);
  assert.equal(featureStatus(root, atomic).reviewed_source_drift[0].review, reviews.get(atomic));
  assert.equal(featureStatus(root, slug).reviewed_source_drift[0].review, reviews.get(slug));
  const whole = await prepareStaffVerification(root, slug, ["UC-001", "UC-002"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, whole.canonical, whole.report.file);
  const status = featureStatus(root, slug);
  assert.equal(status.implementation_verified, true);
  assert.equal(status.reviewed_source_drift[0].review, reviews.get(slug));
  assert.equal(featureStatus(root, atomic).implementation_verified, true);
  assert.deepEqual(status.case_reviews.map(item => item.proposal_id), expected);
  fs.appendFileSync(path.join(root, auxiliary), " \n");
  assert.deepEqual(featureStatus(root, slug).drift, [auxiliary]);
  assert.equal(featureStatus(root, slug).implementation_verified, false);
});

test("one approved case can be implemented independently and becomes ESPEC only after valid verification", async t => {
  const { root, slug } = fixture(t, true, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const first = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  reviewProposals(root, { proposals: first(), reviewer: "Product owner" });
  approveProposals(root, { proposals: first(), reviewer: "Product owner", reason: "Approve this proposal." });
  const { results } = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: first(), reviewer: "Product owner", reason: "Prepare this proposal for implementation.",
  });
  const target = results[0].feature;
  assert.equal(results[0].id, "A01");
  assert.equal(results[0].status, "prepared");
  assert.deepEqual(featureStatus(root, slug).case_reviews.map(item => item.proposal_id), ["A01", "P02"]);
  assert.equal(readFeature(root, slug).lifecycle.case_publications["UC-001"].status, "prepared");
  assert.equal(featureStatus(root, target).specification_approved, true);
  assert.equal(featureStatus(root, target).authoritative, false);
  const { promoteVerifiedCase } = require("../packages/spec-engine/src/atomic-publication");
  assert.throws(() => promoteVerifiedCase(root, target), /verification/i);
  assert.throws(() => require("../packages/spec-engine/src/canonical-case-moves").moveCanonicalCases(root, slug,
    [{ case_id: "UC-001", id: "ESPEC01" }], { references: [target], verifiedPromotion: true }), /verification/i);
  const plan = {
    title: "Staff implementation", specification_sha256: currentDigest(root, target, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff profiles.", use_cases: ["UC-001"],
      paths: ["src/staff.js", "tests/staff.test.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff profiles are available." }],
    risks: [], open_questions: [],
  };
  publishPhase(root, target, "plan", JSON.stringify(plan));
  publishPhase(root, target, "tasks", JSON.stringify({
    title: "Deliver staff profiles", specification_sha256: currentDigest(root, target, "specification"),
    plan_sha256: currentDigest(root, target, "plan"),
    tasks: [{ id: "TASK-001", description: "Implement and validate staff profiles.", use_cases: ["UC-001"],
      paths: ["src/staff.js", "tests/staff.test.js"], depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  }));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(path.join(root, "src", "staff.js"), "module.exports = ['staff'];\n");
  fs.writeFileSync(path.join(root, "tests", "staff.test.js"),
    "require('node:test')('staff', () => require('node:assert/strict').deepEqual(require('../src/staff'), ['staff']));\n");
  const { directory, manifest } = readFeature(root, target);
  for (const stage of ["plan.md", "tasks.md"]) {
    const markdown = fs.readFileSync(path.join(root, directory, stage), "utf8");
    for (const match of markdown.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(path.resolve(root, directory, decodeURIComponent(match[1]))), match[1]);
    }
  }
  const canonical = require("../packages/spec-engine/src/phases").prepareImplementationValidation(root, target);
  assert.ok(canonical.spec.evidence.includes(manifest.index));
  const runFile = ".mcpee/atomic-check.json";
  fs.writeFileSync(path.join(root, runFile), JSON.stringify(canonical.spec));
  const { executeRunSpec, loadRunSpec } = require("../packages/evaluation-engine/src/evaluate");
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let report;
  try {
    report = await executeRunSpec(root, loadRunSpec(root, runFile), {
      approveStep: async () => true, impactPreflight: { status: "ready" },
    });
  } finally {
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
  }
  assert.equal(report.status, "passed");
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, target, canonical, report.file);
  const promoted = promoteVerifiedCase(root, target);
  assert.equal(featureStatus(root, target).implementation_verified, true);
  assert.equal(featureStatus(root, target).authoritative, true);
  assert.deepEqual(featureStatus(root, slug).case_reviews.map(item => item.proposal_id), ["ESPEC01", "P02"]);
  assert.equal(readFeature(root, slug).lifecycle.case_publications["UC-001"].status, "published");
  const moveReport = promoted.relocation_report || readFeature(root, slug).lifecycle.transitions
    .filter(item => item.reason === "canonical-case-move").at(-1).report;
  const movement = JSON.parse(fs.readFileSync(path.join(root, moveReport), "utf8"));
  assert.ok(movement.verifications.some(item => item.feature === target && item.evidence.length));
  const verification = JSON.parse(fs.readFileSync(path.join(root, directory, "verification.json"), "utf8"));
  assert.equal(verification.specification_sha256, currentDigest(root, target, "specification"));
  assert.equal(verification.plan_sha256, currentDigest(root, target, "plan"));
  assert.equal(verification.tasks_sha256, currentDigest(root, target, "tasks"));
  assert.equal(fs.existsSync(path.join(root, directory, "spec.md")), false);
  fs.appendFileSync(path.join(root, "src", "staff.js"), "// changed after verification\n");
  assert.equal(featureStatus(root, target).implementation_verified, false);
  assert.equal(featureStatus(root, target).authoritative, true);
  assert.throws(() => promoteVerifiedCase(root, target), /verification/i);
});

test("atomic publication preserves uncovered context without inventing independent coverage", t => {
  const { root, slug, sources } = fixture(t, true, true, false, false, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const selectFirst = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  reviewProposals(root, { proposals: selectFirst(), reviewer: "Product owner" });
  approveProposals(root, { proposals: selectFirst(), reviewer: "Product owner", reason: "Approve the first proposal." });
  const result = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: selectFirst(), reviewer: "Product owner", reason: "Publish the first proposal.",
  });
  const target = readFeature(root, result.results[0].feature);
  const document = JSON.parse(fs.readFileSync(path.join(root, target.manifest.document), "utf8"));
  assert.deepEqual(document.coverage.map(section => section.status), ["covered", "context-only"]);
  assert.equal(target.manifest.deferred_sections, 0);
  assert.match(document.coverage[1].reason, /Contexto de la funcionalidad original/);
  assert.match(document.non_goals.at(-1), /no aprueba ningun otro caso/);
  assert.throws(() => require("../packages/spec-engine/src/functional").validateFunctionalSpec(root, JSON.stringify(document), sources),
    /reserved for a source-bound atomic specification/);
  assert.equal(featureStatus(root, slug).case_reviews[1].proposal_id, "P02");
});

test("a deferred section blocks its own case but not an unrelated selected case", t => {
  const { root, slug } = fixture(t, true, true, false, false, "deferred");
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => featureStatus(root, slug).case_reviews.map(item => ({ id: item.proposal_id, sha256: item.sha256 }));
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  assert.throws(() => approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve both." }),
    /UC-002 has deferred source sections/);
  approveProposals(root, { proposals: [select()[0]], reviewer: "Product owner", reason: "Approve only the first." });
  const published = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: [select()[0]], reviewer: "Product owner", reason: "Publish only the first.",
  });
  const target = readFeature(root, published.results[0].feature);
  const document = JSON.parse(fs.readFileSync(path.join(root, target.manifest.document), "utf8"));
  assert.equal(document.coverage[1].status, "context-only");
  assert.deepEqual(select().map(item => item.id), ["A01", "R02"]);
});

test("edited canonical cases are preserved instead of overwritten", t => {
  const { root, slug } = fixture(t, true);
  const { registerExistingProposals } = require("../packages/spec-engine/src/proposal-identities");
  const view = path.join(root, featureStatus(root, slug).case_reviews[0].path);
  fs.appendFileSync(view, "\nOwner notes.\n");
  registerExistingProposals(root);
  assert.match(fs.readFileSync(view, "utf8"), /Owner notes/);
});

test("legacy proposal views are removed only when their recorded contents match", t => {
  const { root, slug } = fixture(t, true);
  const { registerExistingProposals, readIdentities } = require("../packages/spec-engine/src/proposal-identities");
  const registry = path.join(root, ".mcpee", "state", "proposal-identities.json");
  const viewPath = "docs/specifications/proposed/proposals/P01 - about-us-staff.md";
  fs.mkdirSync(path.dirname(path.join(root, viewPath)), { recursive: true });
  fs.writeFileSync(path.join(root, viewPath), "Generated legacy view.\n");
  const state = readIdentities(root);
  state.entries[0].view = { id: "P01", path: viewPath, sha256: hash("Generated legacy view.\n"),
    case_sha256: featureStatus(root, slug).case_reviews[0].sha256 };
  fs.writeFileSync(registry, `${JSON.stringify(state, null, 2)}\n`);
  fs.appendFileSync(path.join(root, viewPath), "Owner edit.\n");
  assert.throws(() => registerExistingProposals(root), /Managed proposal view was edited/);
  assert.match(fs.readFileSync(path.join(root, viewPath), "utf8"), /Owner edit/);
  fs.writeFileSync(path.join(root, viewPath), "Generated legacy view.\n");
  registerExistingProposals(root);
  assert.equal(fs.existsSync(path.join(root, viewPath)), false);
  assert.equal(fs.existsSync(path.dirname(path.join(root, viewPath))), false);
  assert.equal(readIdentities(root).entries[0].retired_views[0].sha256, state.entries[0].view.sha256);
  assert.ok(fs.existsSync(path.join(root, featureStatus(root, slug).case_reviews[0].path)));
});

test("status exposes a distinct legacy published case instead of hiding it", t => {
  const { root, slug } = fixture(t, true);
  const { reviewProposals, approveProposals } = require("../packages/spec-engine/src/proposal-identities");
  const select = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return [{ id: item.proposal_id, sha256: item.sha256 }];
  };
  reviewProposals(root, { proposals: select(), reviewer: "Product owner" });
  approveProposals(root, { proposals: select(), reviewer: "Product owner", reason: "Approve this proposal." });
  const { results } = require("../packages/spec-engine/src/atomic-publication").publishProposals(root, {
    proposals: select(), reviewer: "Product owner", reason: "Publish this proposal.",
  });
  const target = readFeature(root, results[0].feature);
  const oldDirectory = `docs/specifications/approved/${results[0].feature}`;
  const legacy = `${oldDirectory}/about-us-staff.md`;
  fs.cpSync(path.join(root, target.directory), path.join(root, oldDirectory), { recursive: true });
  const sharedCase = target.manifest.cases[0].path;
  const legacyContent = require("../packages/spec-engine/src/relocation").rebaseMarkdown(root,
    fs.readFileSync(path.join(root, sharedCase), "utf8"), sharedCase, legacy, file => file);
  fs.writeFileSync(path.join(root, legacy), legacyContent);
  fs.copyFileSync(path.join(root, legacy), path.join(root, oldDirectory, "spec.md"));
  fs.appendFileSync(path.join(root, oldDirectory, "spec.md"), "\n[Owner reference](../../../../../../outside)\n");
  target.manifest.index = `${oldDirectory}/spec.md`;
  target.manifest.document = `${oldDirectory}/specification.json`;
  target.manifest.cases[0].path = legacy;
  fs.writeFileSync(path.join(root, oldDirectory, "manifest.json"), `${JSON.stringify(target.manifest, null, 2)}\n`);
  fs.rmSync(path.join(root, target.directory), { recursive: true });
  assert.equal(featureStatus(root, slug).case_reviews[0].legacy_published_case_path, legacy);
  const legacyBytes = fs.readFileSync(path.join(root, legacy));
  assert.throws(() => require("../packages/spec-engine/src/atomic-publication").promoteVerifiedCase(root, results[0].feature),
    /verification/i);
  const registration = require("../packages/spec-engine/src/proposal-identities").registerExistingProposals(root);
  assert.equal(registration.preserved_legacy_publications[0].published_path, legacy);
  assert.ok(fs.existsSync(path.join(root, registration.preserved_legacy_publications[0].path)));
  assert.deepEqual(fs.readFileSync(path.join(root, legacy)), legacyBytes);
});

test("reviewing one proposal preserves unvalidated edits to another without validating them", t => {
  const { root, slug } = fixture(t, true, true);
  const { reviewProposals } = require("../packages/spec-engine/src/proposal-identities");
  const initial = featureStatus(root, slug).case_reviews;
  const other = path.join(root, initial[1].path);
  fs.appendFileSync(other, "\nOwner notes still being drafted.\n");
  const manifestBefore = readFeature(root, slug).manifest;
  const selected = featureStatus(root, slug).case_reviews[0];
  reviewProposals(root, { proposals: [{ id: selected.proposal_id, sha256: selected.sha256 }], reviewer: "Product owner" });
  const after = featureStatus(root, slug).case_reviews;
  assert.deepEqual(after.map(item => item.proposal_id), ["R01", "P02"]);
  assert.match(fs.readFileSync(path.join(root, after[1].path), "utf8"), /Owner notes still being drafted/);
  const manifestAfter = readFeature(root, slug).manifest;
  assert.equal(manifestAfter.cases[1].sha256, manifestBefore.cases[1].sha256);
  assert.notEqual(hash(fs.readFileSync(path.join(root, after[1].path))), manifestAfter.cases[1].sha256);
});

test("a failed canonical case move restores the original files and state", t => {
  const { root, slug } = fixture(t, true);
  const { directory, manifest } = readFeature(root, slug);
  const original = manifest.cases[0].path;
  const before = fs.readFileSync(path.join(root, original));
  const manifestBefore = fs.readFileSync(path.join(root, directory, "manifest.json"));
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(root, directory, "lifecycle.json")) throw new Error("Injected move failure");
    return rename(from, to);
  });
  try {
    assert.throws(() => require("../packages/spec-engine/src/canonical-case-moves").moveCanonicalCases(root, slug,
      [{ case_id: "UC-001", id: "R01" }]), /Injected move failure/);
  } finally {
    mock.mock.restore();
  }
  assert.deepEqual(fs.readFileSync(path.join(root, original)), before);
  assert.deepEqual(fs.readFileSync(path.join(root, directory, "manifest.json")), manifestBefore);
  assert.equal(fs.existsSync(path.join(root, directory, "reviewed", "R01 - about-us-staff.md")), false);
});

test("changing a case decision invalidates only its review and refreshes its numbered view", t => {
  const { root, slug } = fixture(t, true, true, true);
  const { reviewProposals } = require("../packages/spec-engine/src/proposal-identities");
  let cases = featureStatus(root, slug).case_reviews;
  reviewProposals(root, { proposals: [{ id: cases[0].proposal_id, sha256: cases[0].sha256 }], reviewer: "Product owner" });
  cases = featureStatus(root, slug).case_reviews;
  const unchangedView = fs.readFileSync(path.join(root, cases[1].path));
  const oldView = cases[0].path;
  const decisions = JSON.parse(fs.readFileSync(path.join(root, readFeature(root, slug).directory, "decisions.json"), "utf8"));
  const updated = require("../packages/spec-engine/src/lifecycle").resolveDecision(root, {
    slug, id: decisions[0].id, answer: "The owner is still considering the available profile details.",
    reviewer: "Product owner", resolution: "pending",
  });
  assert.deepEqual(updated.case_reviews.map(item => item.proposal_id), ["P01", "P02"]);
  assert.match(updated.case_reviews[0].path, /P01 - /);
  assert.equal(fs.existsSync(path.join(root, oldView)), false);
  assert.ok(fs.readFileSync(path.join(root, updated.case_reviews[1].path)).equals(unchangedView));
  const index = fs.readFileSync(path.join(root, "docs/specifications/README.md"), "utf8");
  assert.match(index, /P01%20-%20about-us-staff\.md/);
  assert.doesNotMatch(index, /R01%20-%20about-us-staff\.md/);
});

test("CLI handles explicitly selected numbered proposals", t => {
  const { root, slug } = fixture(t, true);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [cli, "specs", ...args, "--project", root], { encoding: "utf8" }));
  assert.equal(invoke("register-proposals").added.length, 0);
  const selected = () => {
    const item = featureStatus(root, slug).case_reviews[0];
    return JSON.stringify([{ id: item.proposal_id, sha256: item.sha256 }]);
  };
  fs.writeFileSync(path.join(root, "selection.json"), selected());
  invoke("review-proposals", "--proposals-file", "selection.json", "--reviewer", "Product owner");
  assert.equal(featureStatus(root, slug).case_reviews[0].proposal_id, "R01");
  const approval = invoke("approve-proposals", "--proposals-json", selected(), "--reviewer", "Product owner", "--reason", "Approve this proposal.");
  assert.equal(Object.hasOwn(approval, "preparation"), false);
  const approved = featureStatus(root, slug).case_reviews[0];
  assert.equal(approved.proposal_id, "A01");
  assert.equal(approved.approved, true);
  assert.equal(approved.published, false);
  assert.equal(approved.path, "docs/specifications/approved/A01 - about-us-staff.md");
  assert.equal(fs.existsSync(path.join(root, approved.path)), true);
  const published = invoke("publish-proposals", "--proposals-json", selected(), "--reviewer", "Product owner", "--reason", "Publish this proposal.");
  assert.equal(published.results[0].id, "A01");
});

test("five hundred numbered proposals retain stable identities after a partial review", { timeout: 600000 }, t => {
  const { root, document, sources } = fixture(t, true);
  const { registerExistingProposals, reviewProposals, readIdentities } = require("../packages/spec-engine/src/proposal-identities");
  for (const suffix of ["one", "two", "three", "four", "five"]) {
    const batch = structuredClone(document);
    batch.slug = `staff-group-${suffix}`;
    batch.use_cases = Array.from({ length: 100 }, (_, index) => ({
      ...structuredClone(document.use_cases[0]), id: `UC-${String(index + 1).padStart(3, "0")}`,
      slug: `staff-profile-${index + 1}`, title: `Read staff profile ${index + 1}`,
    }));
    batch.coverage[0].use_cases = batch.use_cases.map(item => item.id);
    publishFunctionalSpec(root, JSON.stringify(batch), sources, { automatic: true });
  }
  const before = readIdentities(root).entries.map(({ feature, case_id, number }) => ({ feature, case_id, number }));
  assert.equal(before.length, 501);
  assert.equal(new Set(before.map(item => item.number)).size, 501);
  const status = featureStatus(root, "staff-group-five");
  const selected = [status.case_reviews[0], status.case_reviews[99]];
  reviewProposals(root, { proposals: selected.map(item => ({ id: item.proposal_id, sha256: item.sha256 })), reviewer: "Product owner" });
  const after = featureStatus(root, "staff-group-five");
  assert.deepEqual(after.case_reviews.filter(item => item.reviewed).map(item => item.id), selected.map(item => item.id));
  assert.equal(after.case_reviews.filter(item => item.proposal_id.startsWith("R")).length, 2);
  registerExistingProposals(root);
  assert.deepEqual(readIdentities(root).entries.map(({ feature, case_id, number }) => ({ feature, case_id, number })), before);
});

test("MCP approval records an explicit user order without a model or per-proposal elicitation", async t => {
  const { root, slug } = fixture(t, true);
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => { assert.fail("Specification approval must not start a model process."); } });
  const client = new Client({ name: "approval-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const status = await client.callTool({ name: "mcpee_specs_status", arguments: {} });
  const features = JSON.parse(status.content[0].text);
  assert.equal(features[0].specification_approved, false);
  const input = { specifications: [{ slug, sha256: features[0].reviews.specification.sha256 }],
    reviewer: "Product owner", reason: "Approve the current specs." };
  const stale = await client.callTool({ name: "mcpee_specs_approve", arguments: {
    ...input, specifications: [{ slug, sha256: "0".repeat(64) }],
  } });
  assert.equal(stale.isError, true);
  const approval = await client.callTool({ name: "mcpee_specs_approve", arguments: input });
  assert.ok(!approval.isError);
  assert.equal(JSON.parse(approval.content[0].text).status, "completed");
  assert.equal(featureStatus(root, slug).document_state, "approved");
});

test("MCP phase approval requires an explicit instruction and exact digest without approving tasks", async t => {
  const { root, slug } = fixture(t, true);
  approve(root, slug);
  publishPhase(root, slug, "plan", JSON.stringify({
    title: "Staff implementation", specification_sha256: currentDigest(root, slug, "specification"),
    design: [{ id: "DESIGN-001", description: "Expose public staff information.", use_cases: ["UC-001"], paths: ["src/staff.js"] }],
    checks: [{ id: "CHECK-001", command: "node --test tests/staff.test.js", expected: "Staff profiles are available." }],
    risks: [], open_questions: [],
  }), { requireHumanReview: true });
  const digest = currentDigest(root, slug, "plan");
  assert.equal(featureStatus(root, slug).reviews.plan.approved, false);
  const navigation = path.join(root, "docs/specifications/README.md");
  let index = fs.readFileSync(navigation, "utf8");
  assert.match(index, /\[Plan\]\([^)]+plan\.md\): pending review/);
  assert.match(index, /Revisar el plan y aprobarlo expresamente/);
  const { createMcpServer } = require("../packages/mcp-server/src/server");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => { assert.fail("Approval must not start a model process."); } });
  const client = new Client({ name: "phase-approval-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const input = { slug, stage: "plan", confirm_sha256: digest, reviewer: "Product owner", reason: "I approve the plan." };
  const call = arguments_ => client.callTool({ name: "mcpee_specs_approve_phase", arguments: arguments_ });
  assert.equal((await call({ ...input, reason: "" })).isError, true);
  assert.equal((await call({ ...input, confirm_sha256: "0".repeat(64) })).isError, true);
  assert.equal(featureStatus(root, slug).reviews.plan.approved, false);
  const runs = path.join(root, ".mcpee", "state", "runs");
  fs.mkdirSync(runs, { recursive: true });
  const run = path.join(runs, "active.json");
  fs.writeFileSync(run, JSON.stringify({ status: "running", run_id: "active", owner_pid: process.pid }));
  assert.match((await call(input)).content[0].text, /active run/);
  fs.unlinkSync(run);
  const result = await call(input);
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(featureStatus(root, slug).reviews.plan.approved, true);
  assert.equal(readFeature(root, slug).lifecycle.approvals.plan.instruction, input.reason);
  publishPhase(root, slug, "tasks", JSON.stringify({
    title: "Deliver staff information", specification_sha256: currentDigest(root, slug, "specification"),
    plan_sha256: digest, tasks: [{ id: "TASK-001", description: "Implement and validate staff information.",
      use_cases: ["UC-001"], paths: ["src/staff.js"], depends_on: [], checks: ["CHECK-001"] }], open_questions: [],
  }), { requireHumanReview: true });
  const status = featureStatus(root, slug);
  assert.equal(status.reviews.tasks.approved, false);
  assert.equal(readFeature(root, slug).lifecycle.review_required.tasks, true);
  index = fs.readFileSync(navigation, "utf8");
  assert.match(index, /\[Plan\]\([^)]+plan\.md\): approved/);
  assert.match(index, /\[Tasks \/ Tareas\]\([^)]+tasks\.md\): pending review/);
  assert.match(index, /Revisar las tareas y aprobarlas expresamente/);
  assert.doesNotMatch(index, /`author-tasks`/);
  const mcpStatus = await client.callTool({ name: "mcpee_specs_status", arguments: { slug } });
  assert.equal(JSON.parse(mcpStatus.content[0].text)[0].reviews.tasks.approved, false);
  assert.match(mcpStatus.content[1].text, /Cases \/ Casos: 1/);
  assert.match(mcpStatus.content[1].text, /Tasks \/ Tareas \(1\): pending review/);
  assert.match(mcpStatus.content[1].text, /Revisar las tareas/);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const output = execFileSync(process.execPath, [cli, "specs", "status", "--project", root, "--slug", slug], { encoding: "utf8" });
  assert.match(output, /Cases \/ Casos: 1/);
  assert.match(output, /Tasks \/ Tareas \(1\): pending review/);
  const json = execFileSync(process.execPath, [cli, "specs", "status", "--project", root, "--slug", slug, "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(json).reviews.tasks.approved, false);
  const feature = readFeature(root, slug);
  const protectedPaths = [feature.manifest.index, feature.manifest.document, ...feature.manifest.cases.map(item => item.path),
    `${feature.directory}/manifest.json`, `${feature.directory}/lifecycle.json`,
    `${feature.directory}/plan.md`, `${feature.directory}/plan.json`,
    `${feature.directory}/tasks.md`, `${feature.directory}/tasks.json`];
  const protectedBytes = protectedPaths.map(file => fs.readFileSync(path.join(root, file)));
  fs.writeFileSync(run, JSON.stringify({ status: "running", run_id: "active", owner_pid: process.pid }));
  const busy = await client.callTool({ name: "mcpee_specs_refresh_navigation", arguments: {} });
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /active run/);
  fs.unlinkSync(run);
  const refresh = await client.callTool({ name: "mcpee_specs_refresh_navigation", arguments: {} });
  assert.ok(!refresh.isError, refresh.content[0].text);
  assert.equal(JSON.parse(refresh.content[0].text).path, "docs/specifications/README.md");
  protectedPaths.forEach((file, i) => assert.deepEqual(fs.readFileSync(path.join(root, file)), protectedBytes[i], file));
});

test("status presentation keeps unrelated or blocked specifications separate", () => {
  const { groupFeatures } = require("../packages/spec-engine/src/status-presentation");
  const first = { id: "original", next: "review-proposed-successor", unreconciled_decisions: 1,
    pending_successor: { slug: "revision", publication: "created", specification_sha256: "a" } };
  const second = { id: "revision", successor_of: { feature: "original", specification_sha256: "a" } };
  assert.deepEqual(groupFeatures([first, second]), { focus: [second], previous: [first] });
  const mismatch = { ...second, successor_of: { ...second.successor_of, specification_sha256: "b" } };
  assert.deepEqual(groupFeatures([first, mismatch]), { focus: [first, mismatch], previous: [] });
  const blocked = { ...first, next: "synchronize-and-review-source-drift" };
  assert.deepEqual(groupFeatures([blocked, second]), { focus: [blocked, second], previous: [] });
});

test("a failed approval relocation retains prior validation and does not grant authority", t => {
  const { root, slug } = fixture(t, true);
  const lifecycle = readFeature(root, slug).lifecycle;
  fs.mkdirSync(path.join(root, "docs/specifications/approved", slug));
  assert.throws(() => approve(root, slug), /destination already exists/);
  assert.deepEqual(readFeature(root, slug).lifecycle, lifecycle);
  assert.equal(featureStatus(root, slug).specification_approved, false);
});

test("approval rolls back relocation when final status validation fails", t => {
  const { root, slug } = fixture(t, true);
  const before = readFeature(root, slug);
  const api = require("../packages/spec-engine/src/lifecycle");
  const status = api.featureStatus;
  api.featureStatus = function (...args) {
    if (!fs.existsSync(path.join(root, before.directory, "manifest.json"))) {
      throw new Error("Injected post-relocation validation failure");
    }
    return status(...args);
  };
  try {
    assert.throws(() => approve(root, slug), /Injected post-relocation validation failure/);
  } finally {
    api.featureStatus = status;
  }
  assert.deepEqual(readFeature(root, slug).lifecycle, before.lifecycle);
  assert.equal(featureStatus(root, slug).specification_approved, false);
  assert.equal(fs.existsSync(path.join(root, "docs/specifications/approved", slug)), false);
});

test("approval preserves the original error and does not recreate a missing source bundle", t => {
  const { root, slug } = fixture(t, true);
  const before = readFeature(root, slug);
  const relocation = require("../packages/spec-engine/src/relocation");
  const move = relocation.relocateFeature;
  relocation.relocateFeature = () => {
    fs.renameSync(path.join(root, before.directory), path.join(root, "docs/specifications/approved", slug));
    throw new Error("Injected incomplete relocation");
  };
  try {
    assert.throws(() => approve(root, slug), /Injected incomplete relocation.*original specification bundle is missing/);
  } finally {
    relocation.relocateFeature = move;
  }
  assert.equal(fs.existsSync(path.join(root, before.directory)), false);
  assert.equal(fs.existsSync(path.join(root, "docs/specifications/approved", slug, "manifest.json")), true);
});

test("relocation preserves a canonical case path when computing the specification digest", t => {
  const { root, slug } = fixture(t);
  const { manifest } = readFeature(root, slug);
  const item = manifest.cases[0];
  assert.equal(path.posix.dirname(item.path), "docs/specifications/proposed");
  const relocated = relocateFeature(root, slug, "reviewed");
  assert.equal(relocated.case_reviews[0].path, item.path);
  assert.equal(relocated.reviews.specification.sha256, currentDigest(root, slug, "specification"));
});

test("failed feature relocation restores the globally stored case and its digest", t => {
  const { root, slug } = fixture(t);
  const before = featureStatus(root, slug);
  const caseFile = path.join(root, before.case_reviews[0].path);
  const original = fs.readFileSync(caseFile);
  const write = fs.writeFileSync;
  fs.writeFileSync = function (filename, ...args) {
    if (String(filename).includes(`${path.sep}.mcpee${path.sep}reports${path.sep}specification-moves${path.sep}`)) {
      throw new Error("Injected report failure");
    }
    return write.call(this, filename, ...args);
  };
  try {
    assert.throws(() => relocateFeature(root, slug, "reviewed"), /Injected report failure/);
  } finally {
    fs.writeFileSync = write;
  }
  assert.deepEqual(fs.readFileSync(caseFile), original);
  assert.equal(currentDigest(root, slug, "specification"), before.reviews.specification.sha256);
  assert.equal(featureStatus(root, slug).document_state, "proposed");
});

test("feature relocation does not validate unrelated case edits", t => {
  const { root, slug } = fixture(t, true, true);
  const original = readFeature(root, slug).manifest.cases[1];
  fs.appendFileSync(path.join(root, original.path), "\nUnreviewed owner edit.\n");
  relocateFeature(root, slug, "reviewed");
  const moved = readFeature(root, slug).manifest.cases[1];
  assert.equal(moved.sha256, original.sha256);
  assert.notEqual(hash(fs.readFileSync(path.join(root, moved.path))), moved.sha256);
  assert.equal(featureStatus(root, slug).case_reviews[1].approved, false);
});

test("feature relocation preserves verification of a globally stored case", async t => {
  const { root, slug } = fixture(t, true);
  const feature = readFeature(root, slug);
  const casePath = feature.manifest.cases[0].path;
  fs.appendFileSync(path.join(root, casePath), `\n[Feature](${slug}/spec.md)\n`);
  feature.manifest.cases[0].sha256 = hash(fs.readFileSync(path.join(root, casePath)));
  fs.writeFileSync(path.join(root, feature.directory, "manifest.json"), `${JSON.stringify(feature.manifest, null, 2)}\n`);
  reviewSpecification(root, { slug, reviewer: "Product owner", confirmSha256: currentDigest(root, slug, "specification") });
  approve(root, slug);
  const { canonical, report } = await prepareStaffVerification(root, slug, ["UC-001"]);
  require("../packages/spec-engine/src/verification").recordImplementationVerification(root, slug, canonical, report.file);
  const verificationPath = path.join(root, readFeature(root, slug).directory, "verification.json");
  const verification = JSON.parse(fs.readFileSync(verificationPath));
  const verifiedCasePath = featureStatus(root, slug).case_reviews[0].path;
  verification.files.push({ path: verifiedCasePath, sha256: hash(fs.readFileSync(path.join(root, verifiedCasePath))) });
  fs.writeFileSync(verificationPath, `${JSON.stringify(verification, null, 2)}\n`);
  const before = featureStatus(root, slug);
  assert.equal(before.implementation_verified, true);
  const caseBytes = fs.readFileSync(path.join(root, before.case_reviews[0].path));
  const moved = relocateFeature(root, slug, "reviewed");
  assert.equal(moved.case_reviews[0].path, before.case_reviews[0].path);
  assert.notDeepEqual(fs.readFileSync(path.join(root, moved.case_reviews[0].path)), caseBytes);
  assert.equal(moved.implementation_verified, true);
});

test("phase documents link to the current nested canonical case", () => {
  const { renderPhase, phaseMarkdownMatches } = require("../packages/spec-engine/src/phases");
  const directory = "docs/specifications/proposed/about-us";
  const cases = [{ id: "UC-001", path: `${directory}/reviewed/R01 - staff.md` }];
  const plan = {
    title: "Staff plan", design: [{ id: "DESIGN-001", description: "Design staff.", use_cases: ["UC-001"], paths: ["src/staff.js"] }],
    checks: [], risks: [], open_questions: [],
  };
  const markdown = renderPhase("plan", plan, cases, directory);
  assert.match(markdown, /\[UC-001\]\(reviewed\/R01%20-%20staff\.md\)/);
  assert.equal(phaseMarkdownMatches("plan", plan, markdown, cases, directory), true);
});

test("functional documents resolve dependencies to their current nested case paths", t => {
  const { root, document, sources } = fixture(t, false, true, false, true);
  const directory = "docs/specifications/proposed/about-us";
  const current = `${directory}/reviewed/R02 - details.md`;
  const dependency = `${directory}/proposed/P01 - staff.md`;
  const isolated = { ...document, use_cases: [document.use_cases[1]] };
  const content = require("../packages/spec-engine/src/functional").renderFunctionalSpec(isolated, sources, {
    from: current, atomicCase: "UC-002", casePaths: new Map([["UC-001", dependency]]),
  });
  assert.match(content, /\[UC-001\]\(\.\.\/proposed\/P01%20-%20staff\.md\)/);
});

test("legacy reviews rename to history without changing snapshot bytes or phase digests", t => {
  const { root, slug } = fixture(t, true);
  approve(root, slug);
  const { directory, lifecycle } = readFeature(root, slug);
  const history = path.join(root, directory, "history");
  const reviews = path.join(root, directory, "reviews");
  fs.renameSync(history, reviews);
  for (const approval of [...Object.values(lifecycle.approvals), ...(lifecycle.approval_history || [])]) {
    approval.snapshot = approval.snapshot.replace("/history/", "/reviews/");
  }
  lifecycle.approval_history[0].snapshot = lifecycle.approval_history[0].snapshot.replace("/approved/", "/reviewed/");
  fs.writeFileSync(path.join(root, directory, "lifecycle.json"), JSON.stringify(lifecycle));
  const before = featureStatus(root, slug);
  const evidence = fs.readdirSync(reviews).map(name => [name, hash(fs.readFileSync(path.join(reviews, name)))]);
  const result = migrateReviewHistory(root, slug);
  assert.equal(result.status, "renamed-preserving-evidence");
  assert.equal(fs.existsSync(reviews), false);
  assert.deepEqual(fs.readdirSync(history).map(name => [name, hash(fs.readFileSync(path.join(history, name)))]), evidence);
  const after = featureStatus(root, slug);
  assert.deepEqual(after.reviews, before.reviews);
  assert.equal(after.specification_approved, true);
  for (const approval of [...Object.values(readFeature(root, slug).lifecycle.approvals),
    ...readFeature(root, slug).lifecycle.approval_history]) {
    assert.ok(approval.snapshot.includes("/history/"));
    assert.ok(fs.existsSync(path.join(root, approval.snapshot)));
  }
  assert.equal(migrateReviewHistory(root, slug).status, "unchanged");
  const stale = readFeature(root, slug).lifecycle;
  stale.approval_history[0].snapshot = stale.approval_history[0].snapshot.replace("/approved/", "/reviewed/");
  fs.writeFileSync(path.join(root, directory, "lifecycle.json"), JSON.stringify(stale));
  assert.equal(migrateReviewHistory(root, slug).status, "repaired-history-references");
  assert.ok(fs.existsSync(path.join(root, readFeature(root, slug).lifecycle.approval_history[0].snapshot)));
  assert.equal(migrateReviewHistory(root, slug).status, "unchanged");
});

test("history migration conflicts and write failures preserve existing review evidence", t => {
  const { root, slug } = fixture(t, true);
  const { directory, lifecycle } = readFeature(root, slug);
  const history = path.join(root, directory, "history");
  const reviews = path.join(root, directory, "reviews");
  fs.renameSync(history, reviews);
  fs.mkdirSync(history);
  assert.throws(() => migrateReviewHistory(root, slug), /conflicts/);
  assert.ok(fs.existsSync(reviews));
  fs.rmdirSync(history);
  const rename = fs.renameSync;
  let failed = false;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (!failed && to === path.join(root, directory, "lifecycle.json")) {
      failed = true;
      throw new Error("Injected history state write failure");
    }
    return rename(from, to);
  });
  try {
    assert.throws(() => migrateReviewHistory(root, slug), /Injected history state write failure/);
  } finally {
    mock.mock.restore();
  }
  assert.ok(fs.existsSync(reviews));
  assert.equal(fs.existsSync(history), false);
  assert.deepEqual(readFeature(root, slug).lifecycle, lifecycle);
});

test("current-workspace migration is idempotent and edited cases invalidate authority", t => {
  const { root, slug } = fixture(t, true);
  const status = featureStatus(root, slug);
  const directory = readFeature(root, slug).directory;
  assert.equal(status.authoritative, false);
  assert.throws(() => relocateFeature(root, slug, "approved"), /Only explicit/);
  assert.equal(featureStatus(root, slug).document_state, "proposed");
  assert.deepEqual(migrateDrafts(root), []);
  assert.equal(fs.existsSync(path.join(root, directory, "spec.md")), true);
  const caseFile = path.join(root, status.case_reviews[0].path);
  fs.appendFileSync(caseFile, "\nOwner clarification.\n");
  const stale = featureStatus(root, slug);
  assert.equal(stale.reviews.specification.approved, false);
  assert.equal(stale.authoritative, false);
});

test("legacy root workspaces retain approval snapshots without granting unverified authority", t => {
  for (const explicit of [false, true]) {
    const { root, slug } = fixture(t, true);
    if (explicit) approve(root, slug);
    const old = `specs/${slug}`;
    relocateDocuments(root, readFeature(root, slug).directory, old, { rewriteJson: true });
    const manifestFile = path.join(root, old, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    manifest.index_sha256 = hash(fs.readFileSync(path.join(root, manifest.index)));
    for (const item of manifest.cases) item.sha256 = hash(fs.readFileSync(path.join(root, item.path)));
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
    const lifecycleFile = path.join(root, old, "lifecycle.json");
    const lifecycle = JSON.parse(fs.readFileSync(lifecycleFile, "utf8"));
    lifecycle.approvals.specification.sha256 = currentDigest(root, slug, "specification");
    fs.writeFileSync(lifecycleFile, JSON.stringify(lifecycle, null, 2) + "\n");
    const snapshotFile = lifecycle.approvals.specification.snapshot;
    const snapshot = fs.readFileSync(path.join(root, snapshotFile));
    const result = migrateDrafts(root);
    assert.ok(result.some(item => item.status === "moved-preserving-review-evidence"));
    const status = featureStatus(root, slug);
    assert.equal(status.authoritative, false);
    assert.equal(status.specification_approved, explicit);
    assert.equal(status.document_state, explicit ? "approved" : "proposed");
    assert.equal(status.reviews.specification.approved, true);
    assert.equal(fs.existsSync(path.join(root, old)), false);
    const movedLifecycle = readFeature(root, slug).lifecycle;
    assert.deepEqual(fs.readFileSync(path.join(root, movedLifecycle.approvals.specification.snapshot)), snapshot);
    const report = JSON.parse(fs.readFileSync(path.join(root, movedLifecycle.approvals.specification.relocation), "utf8"));
    assert.equal(report.authority_granted, false);
    assert.equal(report.authority_preserved, false);
    assert.deepEqual(migrateDrafts(root), []);
  }
});

test("manual drafts move with working source links; conflicts preserve both originals", t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, "specs/manual-note"), { recursive: true });
  fs.writeFileSync(path.join(root, "specs/manual-note/spec.md"),
    "# Manual staff note\n\n[Requirements](../../knowledge/sources/business/about.md)\n");
  fs.writeFileSync(path.join(root, "specs/manual-note/notes.json"), "owner draft, not yet valid JSON\n");
  migrateDrafts(root);
  const draft = "docs/specifications/proposed/manual-note/spec.md";
  assert.match(fs.readFileSync(path.join(root, draft), "utf8"), /(?:\.\.\/){4}knowledge\/sources/);
  assert.equal(fs.existsSync(path.join(root, "specs/manual-note")), false);
  assert.equal(fs.readFileSync(path.join(root, "docs/specifications/proposed/manual-note/notes.json"), "utf8"), "owner draft, not yet valid JSON\n");
  fs.mkdirSync(path.join(root, "specs/conflict"), { recursive: true });
  fs.writeFileSync(path.join(root, "specs/conflict/spec.md"), "# Original\n");
  fs.mkdirSync(path.join(root, "docs/specifications/proposed/conflict"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs/specifications/proposed/conflict/spec.md"), "# Owner version\n");
  assert.throws(() => migrateDrafts(root), /multiple states/);
  assert.equal(fs.readFileSync(path.join(root, "specs/conflict/spec.md"), "utf8"), "# Original\n");
  assert.equal(fs.readFileSync(path.join(root, "docs/specifications/proposed/conflict/spec.md"), "utf8"), "# Owner version\n");
});

test("failed relocation removes partial output and can be retried without losing the source", t => {
  const { root, slug, published } = fixture(t);
  const original = fs.readFileSync(path.join(root, published.path));
  const write = fs.writeFileSync;
  fs.writeFileSync = function (filename, ...args) {
    if (String(filename).replaceAll("\\", "/").endsWith("/reviewed/about-us/lifecycle.json")) {
      throw new Error("Injected relocation failure");
    }
    return write.call(this, filename, ...args);
  };
  try {
    assert.throws(() => relocateFeature(root, slug, "reviewed"), /Injected relocation failure/);
  } finally {
    fs.writeFileSync = write;
  }
  assert.deepEqual(fs.readFileSync(path.join(root, published.path)), original);
  assert.equal(fs.existsSync(path.join(root, "docs/specifications/reviewed/about-us")), false);
  assert.equal(relocateFeature(root, slug, "reviewed").document_state, "reviewed");
});

test("historical inventories and indexes move out of engine state with current references rebased", t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, ".mcpee/specs/proposed"), { recursive: true });
  fs.mkdirSync(path.join(root, ".mcpee/specs/reviews/old"), { recursive: true });
  fs.writeFileSync(path.join(root, ".mcpee/specs/proposed/old.md"),
    "# Historical inventory\n\n[Source](../../../knowledge/sources/business/about.md)\n[Review](../reviews/old/index.md)\n");
  fs.writeFileSync(path.join(root, ".mcpee/specs/reviews/old/index.md"), "# Review\n\n[Inventory](../../proposed/old.md)\n");
  const result = migrateDrafts(root);
  assert.equal(result.filter(item => item.status === "moved-preserving-evidence").length, 2);
  const proposal = "docs/generated/specification-evidence/old.md";
  assert.match(fs.readFileSync(path.join(root, proposal), "utf8"), /\[Review\]\(reviews\/old\/index.md\)/);
  const index = fs.readFileSync(path.join(root, "docs/generated/specification-evidence/reviews/old/index.md"), "utf8");
  assert.match(index, /\[Inventory\]\(\.\.\/\.\.\/old.md\)/);
  assert.equal(fs.existsSync(path.join(root, ".mcpee/specs/proposed")), false);
  assert.equal(fs.existsSync(path.join(root, ".mcpee/specs/reviews")), false);
});

test("owner documentation entry points are preserved and conflicting fallback edits are reported", t => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, "docs/README.md"), "# Owner's project guide\n");
  migrateDrafts(root);
  assert.equal(fs.readFileSync(path.join(root, "docs/README.md"), "utf8"), "# Owner's project guide\n");
  assert.match(fs.readFileSync(path.join(root, "docs/MCPEE.md"), "utf8"), /specifications\/README.md/);
  fs.writeFileSync(path.join(root, "docs/MCPEE.md"), "# Owner's second guide\n");
  assert.throws(() => migrateDrafts(root), /both contain owner edits/);
  assert.equal(fs.readFileSync(path.join(root, "docs/MCPEE.md"), "utf8"), "# Owner's second guide\n");
});

test("the CLI separates exact-digest review from approval and returns the moved paths", t => {
  const { root, slug } = fixture(t);
  const cli = path.resolve(__dirname, "../packages/cli/bin/mcpee.js");
  const invoke = (action, digest) => JSON.parse(execFileSync(process.execPath, [
    cli, "specs", action, "--project", root, "--slug", slug, "--reviewer", "Product owner",
    "--confirm-sha256", digest, "--json",
  ], { encoding: "utf8" }));
  const reviewed = invoke("review", currentDigest(root, slug, "specification"));
  assert.equal(reviewed.document_state, "reviewed");
  assert.equal(reviewed.authoritative, false);
  assert.equal(reviewed.reviews.specification.approved, false);
  const approved = invoke("approve", reviewed.reviews.specification.sha256);
  assert.equal(approved.document_state, "approved");
  assert.equal(approved.specification_approved, true);
  assert.equal(approved.authoritative, false);
  assert.match(approved.path, /^docs\/specifications\/approved\/about-us\//);
});

test("migration rejects owner-owned extraction state before moving or rewriting anything", t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, ".mcpee/specs/proposed"), { recursive: true });
  fs.writeFileSync(path.join(root, ".mcpee/specs/proposed/owner.md"), "# Existing draft\n");
  fs.writeFileSync(path.join(root, ".mcpee/specs/latest.json"), '{"note":"user-owned"}');
  assert.throws(() => migrateDrafts(root), /user-owned review state/);
  assert.equal(fs.readFileSync(path.join(root, ".mcpee/specs/latest.json"), "utf8"), '{"note":"user-owned"}');
  assert.equal(fs.readFileSync(path.join(root, ".mcpee/specs/proposed/owner.md"), "utf8"), "# Existing draft\n");
});
