"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { syncProject } = require("../packages/source-engine/src/sync");
const { prepareFunctionalSources, publishFunctionalSpec } = require("../packages/spec-engine/src/functional");
const { buildSpecificationScopes } = require("../packages/spec-engine/src/scopes");
const { buildSpecificationReconciliation } = require("../packages/spec-engine/src/reconciliation");
const { GRAPH_PATH } = require("../packages/knowledge-engine/src/unified");

function documentFor(scope, source) {
  const sourceLines = fs.readFileSync(path.join(source.root, source.path), "utf8").split(/\r?\n/);
  const citations = source.headings.map(heading => ({
    path: source.path, line: heading.line, quote: sourceLines[heading.line - 1].trim(),
  }));
  return {
    language: "en", title: `Workflow for ${scope.domain}`,
    slug: scope.domain, summary: "A user completes a service request using the available workflow.",
    scope: ["Users complete the supported request."],
    non_goals: ["Administrative configuration remains outside this workflow."],
    actors: [{ id: "ACT-001", name: "User", goal: "Complete the requested operation." }],
    use_cases: [{
      id: "UC-001", slug: `${scope.domain}-request`, title: `Complete the ${scope.domain} operation`,
      actor: "ACT-001", goal: "A user completes a service request using the available workflow.",
      dependencies: [], open_questions: [], basis: "observed",
      trigger: "The user starts the operation.",
      preconditions: ["The service is available to the user."],
      main_flow: ["The user submits the operation.", "The service completes the operation."],
      alternatives: ["The service reports a recoverable failure."],
      postconditions: ["The result is available to the user."],
      rules: ["The service preserves the submitted request."],
      acceptance_criteria: [{ given: "The service is available.", when: "The user submits a request.", then: "The service returns the completed result." }],
      evidence: citations,
    }],
    open_questions: [],
    coverage: source.headings.map(heading => ({
      path: source.path, line: heading.line, status: "covered",
      use_cases: ["UC-001"], reason: "This source section describes the operation.",
    })),
  };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-spec-reconciliation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root);
  fs.mkdirSync(path.join(root, "src/modules/orders"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/modules/payments"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/modules/orders/index.js"),
    'const payments = require("../payments/index.js");\nfunction submitOrder() { return payments.status(); }\nmodule.exports = { submitOrder };\n');
  fs.writeFileSync(path.join(root, "src/modules/payments/index.js"),
    'function status() { return "paid"; }\nmodule.exports = { status };\n');
  syncProject(root, { generateDocumentation: false, tools: [], graphify: { installed: false } });
  return root;
}

test("reconciliation persists a source-bound case matrix and flags candidates without granting approval", t => {
  const root = fixture(t);
  const scopes = buildSpecificationScopes(root).scopes;
  assert.deepEqual(scopes.map(scope => scope.domain), ["order", "payment"]);

  const incomplete = buildSpecificationReconciliation(root);
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.summary.missing_specifications, 2);

  for (const scope of scopes) {
    const source = prepareFunctionalSources(root, scope.sources.map(item => item.path))[0];
    publishFunctionalSpec(root, JSON.stringify(documentFor(scope, { ...source, root })), [source], {
      automatic: true, authoringScope: { id: scope.id, source_snapshot_sha256: scope.source_snapshot_sha256 },
    });
  }
  const report = buildSpecificationReconciliation(root);
  assert.equal(report.status, "review-required");
  assert.equal(report.summary.structurally_validated, 2);
  assert.equal(report.summary.cases, 2);
  assert.deepEqual(report.scope_matrix.map(scope => scope.cases[0].case_file),
    ["docs/specifications/proposed/P01 - order-request.md", "docs/specifications/proposed/P02 - payment-request.md"]);
  assert.equal(report.summary.duplicate_candidates, 1);
  assert.equal(report.summary.cross_scope_source_dependencies, 1);
  assert.equal(report.review_gates.owner_review_required, true);
  assert.equal(report.review_gates.semantic_completeness_proven, false);
  assert.equal(report.review_gates.product_acceptance_granted, false);
  assert.equal(report.graph.status, "current");
  const stored = JSON.parse(fs.readFileSync(path.join(root, report.path), "utf8"));
  assert.equal(stored.source_manifest_sha256, report.source_manifest_sha256);
  assert.equal(stored.scope_matrix[0].status, "source-bound-structurally-validated");
  const command = spawnSync(process.execPath, [
    path.resolve(__dirname, "../packages/cli/bin/mcpee.js"),
    "specs", "reconcile", "--project", root, "--json",
  ], { encoding: "utf8", timeout: 30000 });
  assert.equal(command.status, 0, command.stderr);
  assert.equal(JSON.parse(command.stdout).status, "review-required");

  const caseFile = path.join(root, report.scope_matrix[0].cases[0].case_file);
  fs.appendFileSync(caseFile, "\nOwner edit.\n");
  const stale = buildSpecificationReconciliation(root);
  assert.equal(stale.status, "blocked");
  assert.ok(stale.scope_matrix.some(scope => scope.issues.some(issue => issue.type === "case-artifact-drift")));
});

test("reconciliation resolves source-bound descriptive names without scope metadata and reports duplicates explicitly", t => {
  const root = fixture(t);
  const scope = buildSpecificationScopes(root).scopes[0];
  const source = prepareFunctionalSources(root, scope.sources.map(item => item.path))[0];
  const document = documentFor(scope, { ...source, root });
  publishFunctionalSpec(root, JSON.stringify(document), [source], { automatic: true });
  const report = buildSpecificationReconciliation(root);
  assert.equal(report.summary.structurally_validated, 1);
  assert.equal(report.scope_matrix[0].manifest_path, `docs/specifications/proposed/${scope.domain}/manifest.json`);
  document.slug = `${scope.domain}-revision`;
  publishFunctionalSpec(root, JSON.stringify(document), [source], { automatic: true });
  const ambiguous = buildSpecificationReconciliation(root);
  assert.equal(ambiguous.status, "blocked");
  assert.equal(ambiguous.scope_matrix[0].status, "ambiguous-specification");
  assert.equal(ambiguous.scope_matrix[0].issues[0].type, "multiple-specifications-for-scope");
});

test("reconciliation exposes predecessor cases and removed source impacts without changing specifications", t => {
  const root = fixture(t);
  const scope = buildSpecificationScopes(root).scopes.find(item => item.domain === "order");
  const source = prepareFunctionalSources(root, scope.sources.map(item => item.path))[0];
  const original = documentFor(scope, { ...source, root });
  publishFunctionalSpec(root, JSON.stringify(original), [source], { automatic: true });
  const successor = { ...original, slug: "order-revision" };
  publishFunctionalSpec(root, JSON.stringify(successor), [source], {
    automatic: true, authoringScope: { id: "sync-order", predecessors: ["order", "missing-order"] },
  });
  const before = fs.readFileSync(path.join(root, "docs/specifications/proposed/order/specification.json"));
  const report = buildSpecificationReconciliation(root);
  const pair = report.predecessor_changes.find(item => item.predecessor.feature === "order");
  assert.equal(pair.successor.feature, "order-revision");
  assert.equal(pair.predecessor.cases[0].proposal_id, "P01");
  assert.match(pair.predecessor.cases[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.predecessor_changes.find(item => item.predecessor.feature === "missing-order").predecessor.missing, true);
  assert.equal(report.status, "blocked");

  fs.unlinkSync(path.join(root, source.path));
  syncProject(root, { generateDocumentation: false, tools: [], graphify: { installed: false } });
  const deleted = buildSpecificationReconciliation(root);
  const impact = deleted.removed_sources.find(item => item.path === source.path);
  assert.deepEqual(impact.specifications.map(item => item.feature).sort(), ["order", "order-revision"]);
  assert.match(impact.disposition, /does not imply requirement removal/);
  assert.equal(deleted.status, "blocked");
  assert.deepEqual(fs.readFileSync(path.join(root, "docs/specifications/proposed/order/specification.json")), before);
  const command = spawnSync(process.execPath, [
    path.resolve(__dirname, "../packages/cli/bin/mcpee.js"),
    "specs", "reconcile", "--project", root,
  ], { encoding: "utf8", timeout: 30000 });
  assert.equal(command.status, 2, command.stderr);
  assert.match(command.stdout, /REVIEW order-revision -> order/);
  assert.match(command.stdout, /BLOCKED removed source src\/modules\/orders\/index\.js/);
});

test("a legacy whole-source proposal covers multiple units without duplicating cases or decisions", t => {
  const root = fixture(t);
  const file = "src/modules/orders/index.js";
  fs.appendFileSync(path.join(root, file), Array.from({ length: 14 }, (_, index) =>
    `function orderStep${index}() { return ${index}; }\n`).join(""));
  syncProject(root, { generateDocumentation: false, tools: [], graphify: { installed: false } });
  const scopes = buildSpecificationScopes(root).scopes.filter(scope => scope.domain === "order");
  assert.ok(scopes.length > 1);
  const source = prepareFunctionalSources(root, [file])[0];
  const document = documentFor(scopes[0], { ...source, root });
  document.open_questions.push("Which owner approves exceptional orders?");
  publishFunctionalSpec(root, JSON.stringify(document), [source], {
    automatic: true, proposalOnly: true,
    authoringScope: { id: "legacy-order", domain: "order" },
  });
  const report = buildSpecificationReconciliation(root);
  assert.equal(report.summary.structurally_validated, scopes.length);
  assert.equal(report.summary.cases, 1);
  assert.equal(report.summary.unresolved_decisions, 1);
  assert.equal(report.summary.duplicate_candidates, 0);
  assert.ok(report.scope_matrix.filter(scope => scope.domain === "order")
    .every(scope => scope.cases[0].case_file === report.scope_matrix[0].cases[0].case_file));
  assert.equal(report.summary.cross_scope_source_dependencies, scopes.length);
});

test("reconciliation reports stale graphs and missing specifications instead of inferring dependencies", t => {
  const root = fixture(t);
  const graphPath = path.join(root, GRAPH_PATH);
  const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
  graph.nodes.find(node => node.type === "source" && node.source_path === "src/modules/orders/index.js").sha256 = "0".repeat(64);
  fs.writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`);
  const stale = buildSpecificationReconciliation(root);
  assert.equal(stale.status, "blocked");
  assert.equal(stale.graph.status, "stale");
  assert.equal(stale.summary.missing_specifications, 2);
  assert.equal(stale.summary.cross_scope_source_dependencies, 0);
});

test("reconciliation accepts unified graphs larger than the project JSON limit", t => {
  const root = fixture(t);
  const graphPath = path.join(root, GRAPH_PATH);
  const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
  graph.padding = "x".repeat(16 * 1024 * 1024);
  fs.writeFileSync(graphPath, JSON.stringify(graph));

  const report = buildSpecificationReconciliation(root);
  assert.equal(report.graph.status, "current");
  assert.ok(report.graph.sha256);
  assert.equal(report.summary.missing_specifications, 2);
});
