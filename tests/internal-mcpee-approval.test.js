"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { assessCopilotToolCall } = require("../packages/core/src/approval");

test("native user interaction and completion do not need a separate approval", () => {
  for (const name of ["ask_user", "task_complete"]) {
    const result = assessCopilotToolCall({ toolName: name }, { nonInteractive: true });
    assert.equal(result.decision, "allow", name);
  }
  for (const name of ["mcp__other__ask_user", "mcp__other__task_complete", "ask_user_and_execute"]) {
    assert.equal(assessCopilotToolCall({ toolName: name }, { nonInteractive: true }).decision, "deny", name);
  }
});

test("exact MCPEE task transport, status and cancellation bypass redundant outer approval", () => {
  for (const tool of ["mcpee_run", "mcpee_run_status", "mcpee_run_cancel", "mcpee_specs_status",
    "mcpee_specs_decide", "mcpee_specs_revise_decision", "mcpee_specs_register_proposals",
    "mcpee_specs_review_proposals", "mcpee_specs_approve_proposals", "mcpee_specs_publish_proposals",
    "mcpee_specs_review", "mcpee_specs_approve"]) {
    for (const name of [tool, `mcp__mcpee__${tool}`, `mcp_mcpee_${tool}`, `mcpee-${tool}`]) {
      const result = assessCopilotToolCall({ toolName: name }, { nonInteractive: true });
      assert.equal(result.decision, "allow", name);
      assert.match(result.reason, /nested actions retain/);
    }
  }
});

test("MCPEE repository inventory is read-only in ordinary and canonical execution", () => {
  const tool = "mcpee_repository_status";
  for (const name of [tool, `mcp__mcpee__${tool}`, `mcp_mcpee_${tool}`, `mcpee-${tool}`]) {
    for (const canonicalImplementation of [false, true]) {
      assert.equal(assessCopilotToolCall({ toolName: name }, {
        nonInteractive: true, canonicalImplementation,
      }).decision, "allow", name);
    }
  }
  for (const name of ["mcpee_repository_status_and_write", "mcp__other__mcpee_repository_status"]) {
    assert.equal(assessCopilotToolCall({ toolName: name }, { nonInteractive: true }).decision, "deny", name);
  }
});

test("reconciliation preview is read-only; confirmation requires a human and cannot run nested", () => {
  for (const prefix of ["", "mcp__mcpee__", "mcp_mcpee_", "mcpee-"]) {
    const preview = `${prefix}mcpee_specs_reconcile_preview`;
    const confirm = `${prefix}mcpee_specs_reconcile_confirm`;
    assert.equal(assessCopilotToolCall({ toolName: preview }, { nonInteractive: true }).decision, "allow");
    assert.equal(assessCopilotToolCall({ toolName: confirm }, {}).decision, "ask");
    assert.equal(assessCopilotToolCall({ toolName: confirm }, { nonInteractive: true }).decision, "deny");
    assert.equal(assessCopilotToolCall({ toolName: confirm }, { canonicalImplementation: true }).decision, "deny");
    for (const tool of ["mcpee_specs_reconcile_delegate", "mcpee_specs_reconcile_delegated"]) {
      assert.equal(assessCopilotToolCall({ toolName: `${prefix}${tool}` }, { canonicalImplementation: true }).decision, "deny");
      assert.equal(assessCopilotToolCall({ toolName: `${prefix}${tool}` }, { nonInteractive: true }).decision, "deny");
    }
  }
});

test("MCPEE-looking unknown tools and nested risky operations remain denied without approval", () => {
  for (const name of ["mcpee_run_shell", "mcpee_install", "mcp__other__mcpee_run",
    "mcp__mcpee__deploy", "deploy", "delete_file", "install", "send_message"]) {
    assert.equal(assessCopilotToolCall({ toolName: name }, { nonInteractive: true }).decision, "deny", name);
  }
  assert.equal(assessCopilotToolCall({
    toolName: "powershell", toolArgs: { command: "npm install untrusted-package" },
  }, { nonInteractive: true }).decision, "deny");
});

test("reading an existing shell result needs no execution approval but cannot send input or stop it", () => {
  assert.equal(assessCopilotToolCall({
    toolName: "read_powershell", toolArgs: { shellId: "1", delay: 120 },
  }, { nonInteractive: true }).decision, "allow");
  for (const args of [{ shellId: "1", command: "npm install" }, { shellId: "1", input: "yes" },
    { shellId: "../other" }, { shellId: "1", delay: 900 }]) {
    assert.equal(assessCopilotToolCall({ toolName: "read_powershell", toolArgs: args },
      { nonInteractive: true }).decision, "deny");
  }
  assert.equal(assessCopilotToolCall({ toolName: "stop_powershell", toolArgs: { shellId: "1" } },
    { nonInteractive: true }).decision, "deny");
});

test("canonical implementation denies nested MCPEE invocations without prompting", () => {
  for (const command of [
    "& .\\node_modules\\.bin\\mcpee.cmd specs status --slug feature",
    "mcpee workflow run --spec .mcpee/workflows/spec-feature.json",
    "node .\\node_modules\\mcp-efficiency-engine\\packages\\cli\\bin\\mcpee.js sync",
    "npx mcpee specs status",
    "npm exec -- mcpee run --task anything",
    "echo ready; mcpee sync",
    "'C:\\Program Files\\mcpee.cmd' specs status",
  ]) {
    const result = assessCopilotToolCall({ toolName: "powershell", toolArgs: { command } },
      { canonicalImplementation: true });
    assert.equal(result.decision, "deny", command);
    assert.match(result.reason, /owns canonical/);
  }
  for (const name of ["mcpee_run", "mcp__mcpee__mcpee_specs_approve"]) {
    assert.equal(assessCopilotToolCall({ toolName: name }, { canonicalImplementation: true }).decision, "deny");
    assert.equal(assessCopilotToolCall({ toolName: name }).decision, "allow");
  }
  assert.equal(assessCopilotToolCall({ toolName: "mcpee_specs_manual_review" },
    { canonicalImplementation: true }).decision, "deny");
  assert.equal(assessCopilotToolCall({ toolName: "mcpee_specs_manual_review" }).decision, "ask");
  assert.equal(assessCopilotToolCall({ toolName: "powershell", toolArgs: { command: "npm install next" } },
    { canonicalImplementation: true }).decision, "ask");
});
