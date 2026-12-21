"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { initializeProject } = require("../packages/core/src/project");
const { readEvents } = require("../packages/core/src/telemetry");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { ElicitRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const {
  approvalMessage,
  createApprovalBroker,
  createMcpServer,
  createRunToolHandler,
  requestApprovalFromMcp,
  runCopilotCli,
} = require("../packages/mcp-server/src/server");

function durableFixture(t, { failure = false, beforeClose } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-durable-run-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".mcpee", "state"), { recursive: true });
  fs.writeFileSync(path.join(root, ".mcpee", "state", "project.json"), "{}\n");
  let starts = 0;
  const options = {
    projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: (_command, _args, options) => {
      starts++;
      const stateFile = fs.readdirSync(path.join(root, ".mcpee/state/runs")).find(name => name.endsWith(".json"));
      const state = JSON.parse(fs.readFileSync(path.join(root, ".mcpee/state/runs", stateFile), "utf8"));
      assert.equal(state.status, "running", "The journal must exist before execution starts");
      assert.equal(state.result, null);
      assert.equal(Object.hasOwn(state, "task"), false);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { setImmediate(() => child.emit("close", null, "SIGTERM")); };
      setImmediate(() => {
        child.emit("message", { type: "mcpee-authoring-progress", stage: "plan", status: "validated", attempt: 1 });
        child.stdout.end(`${options.env.MCPEE_CHAT_RESULT_MARKER}${JSON.stringify({
          content: `Preserved ${failure ? "failed" : "completed"} result Bearer ${"a".repeat(30)}`,
        })}\n`);
        child.stderr.end(failure ? "Real validation failed." : "");
        beforeClose?.(path.join(root, ".mcpee/state/runs", stateFile));
        child.emit("close", failure ? 1 : 0, null);
      });
      return child;
    },
  };
  const snapshot = () => {
    const directory = path.join(root, ".mcpee/state/runs");
    const file = path.join(directory, fs.readdirSync(directory).find(name => name.endsWith(".json")));
    return { file, state: JSON.parse(fs.readFileSync(file, "utf8")) };
  };
  return { root, options, snapshot, starts: () => starts };
}

test("MCP preserves redacted success and failure results across handler restart and subsequent tasks", async t => {
  for (const failure of [false, true]) {
    const fixture = durableFixture(t, { failure });
    const handler = createRunToolHandler(fixture.options);
    const result = await handler({ task: "Inspect the current canonical plan" });
    const { state, file } = fixture.snapshot();
    assert.equal(state.status, failure ? "failed" : "completed");
    assert.equal(state.progress.stage, "plan");
    assert.equal(state.progress.attempt, 1);
    assert.equal(result.isError, failure);
    assert.ok(state.trace_id);
    assert.ok(!fs.readFileSync(file, "utf8").includes("a".repeat(30)));
    await handler({ task: "Inspect another explicitly requested plan" });
    const restarted = createRunToolHandler(fixture.options);
    const before = fs.readFileSync(file, "utf8");
    for (const cancel of [false, true]) {
      const retrieved = await restarted({ run_id: state.run_id, cancel });
      assert.equal(retrieved.isError, result.isError);
      assert.match(retrieved.content.at(-1).text, new RegExp(state.run_id));
      assert.match(retrieved.content.at(-1).text, /did not start or retry a task/);
      assert.ok(retrieved.content.at(-1).text.includes(new Date(state.started_at).toISOString()));
      assert.deepEqual(retrieved.content.slice(0, -1), result.content);
    }
    assert.equal(fs.readFileSync(file, "utf8"), before, "Status retrieval must not modify persisted evidence");
    assert.equal(fixture.starts(), 2, "Retrieving results must never invoke the CLI");
  }
});

test("MCP forwards packed context selection to the CLI and keeps grounded as the default", async t => {
  const packedFixture = durableFixture(t);
  const groundedFixture = durableFixture(t);
  const invocations = [];
  const packedSpawn = packedFixture.options.spawnProcess;
  packedFixture.options.spawnProcess = (command, args, options) => {
    invocations.push([...args]);
    return packedSpawn(command, args, options);
  };
  const server = createMcpServer(packedFixture.options);
  const client = new Client({ name: "test-context-mode", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const packed = await client.callTool({ name: "mcpee_run", arguments: {
    task: "Inspect one bounded local feature", context_mode: "packed",
  } });

  const groundedSpawn = groundedFixture.options.spawnProcess;
  groundedFixture.options.spawnProcess = (command, args, options) => {
    invocations.push([...args]);
    return groundedSpawn(command, args, options);
  };
  const grounded = await createRunToolHandler(groundedFixture.options)({
    task: "Inspect the current canonical plan",
  });

  assert.notEqual(packed.isError, true);
  assert.equal(grounded.isError, false);
  assert.ok(invocations[0].includes("--pack-context"));
  assert.equal(invocations[1].includes("--pack-context"), false);
  const packedStarted = readEvents(packedFixture.root).find(event => event.event_name === "mcp.tool.started");
  const groundedStarted = readEvents(groundedFixture.root).find(event => event.event_name === "mcp.tool.started");
  assert.equal(packedStarted.attributes.context_mode, "packed");
  assert.equal(groundedStarted.attributes.context_mode, "grounded");
});

test("MCP exposes post-change validation progress without starting another run", async t => {
  const fixture = durableFixture(t);
  fixture.options.pollWindowMs = 20;
  let closeChild;
  fixture.options.spawnProcess = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => child.emit("message", {
      type: "mcpee-authoring-progress", stage: "validation", status: "starting", attempt: 1,
    }));
    closeChild = () => {
      child.stdout.end(`${options.env.MCPEE_CHAT_RESULT_MARKER}${JSON.stringify({ content: "Checks completed" })}\n`);
      child.stderr.end();
      child.emit("close", 0, null);
    };
    return child;
  };
  const handler = createRunToolHandler(fixture.options);
  const pending = JSON.parse((await handler({ task: "Fix the bounded issue" })).content[0].text);
  assert.equal(pending.progress.stage, "validation");
  assert.equal(pending.progress.status, "starting");
  assert.equal(fixture.snapshot().state.progress.stage, "validation");
  closeChild();
  const completed = await handler({ run_id: pending.run_id });
  assert.equal(completed.isError, false);
  assert.equal(completed.content[0].text, "Checks completed");
});

test("MCP resumes directly with original task authorization instead of creating a nested recovery agent", async t => {
  const fixture = durableFixture(t);
  const recovery = require("../packages/execution-engine/src/recoverable-sessions");
  const sessionId = "10000000-0000-4000-8000-000000000099";
  const task = "Implement the original approved capability";
  const lease = recovery.createSessionRecord(fixture.root, {
    session_id: sessionId, task_sha256: recovery.hash(task), execution_sha256: "a".repeat(64),
    workflow_id: "deliver-feature", agent_id: "backend", model: "auto",
  });

  test("MCP resumes lifecycle work using the outer task hash recorded by the run", async t => {
    const fixture = durableFixture(t);
    const recovery = require("../packages/execution-engine/src/recoverable-sessions");
    const sessionId = "10000000-0000-4000-8000-000000000097";
    const outerTask = "Corrige todos los bloqueos del flujo aprobado";
    const lifecycleTask = "Implementa TASK-001";
    const lease = recovery.createSessionRecord(fixture.root, {
      session_id: sessionId, task_sha256: recovery.hash(lifecycleTask),
      origin_task_sha256: recovery.hash(outerTask), execution_sha256: "a".repeat(64),
      workflow_id: "deliver-feature", agent_id: "product", model: "auto",
    });
    fs.writeFileSync(lease.filename, JSON.stringify({
      ...lease.record, status: "interrupted", owner_pid: 2147483647,
    }));
    const spawnProcess = fixture.options.spawnProcess;
    fixture.options.spawnProcess = (command, args, options) => {
      assert.equal(args[args.indexOf("--task") + 1], outerTask);
      assert.equal(args.includes("--resume-session"), true);
      assert.equal(args[args.indexOf("--resume-session") + 1], sessionId);
      assert.equal(options.env.MCPEE_MCP_ORIGINAL_TASK_SHA256,
        recovery.hash(outerTask));
      return spawnProcess(command, args, options);
    };
    const handler = createRunToolHandler(fixture.options);
    const result = await handler({ task: outerTask, resume_session_id: sessionId });
    assert.equal(result.isError, false);
    assert.equal(fixture.starts(), 1);
  });
  const record = { ...lease.record, status: "interrupted", owner_pid: 2147483647 };
  fs.writeFileSync(lease.filename, JSON.stringify(record));
  const before = fs.readFileSync(lease.filename);
  const spawnProcess = fixture.options.spawnProcess;
  fixture.options.spawnProcess = (command, args, options) => {
    assert.ok(args.includes("--resume-session"));
    assert.equal(args[args.indexOf("--resume-session") + 1], sessionId);
    assert.equal(args[args.indexOf("--task") + 1], task);
    assert.ok(args.includes("--chat-json"));
    assert.equal(options.env.MCPEE_MCP_TASK_AUTHORIZED, "1");
    assert.ok(options.env.MCPEE_APPROVAL_BROKER_URL);
    return spawnProcess(command, args, options);
  };
  const handler = createRunToolHandler(fixture.options);
  for (const input of [
    { task: "Resume the old session please", resume_session_id: sessionId },
    { task, resume_session_id: sessionId, feature: "capability", through: "verification" },
    { task, resume_session_id: "invalid" },
  ]) {
    assert.equal((await handler(input)).isError, true);
    assert.equal(fixture.starts(), 0);
  }
  assert.equal(fs.existsSync(path.join(fixture.root, ".mcpee/state/runs")), false);
  const result = await handler({ task, resume_session_id: sessionId });
  assert.equal(result.isError, false);
  assert.equal(fixture.starts(), 1);
  assert.ok(fs.readFileSync(lease.filename).equals(before),
    "Transport preflight must not acquire or mutate the SDK recovery record.");
});

test("MCP rejects recovery of a live or completed session before starting any child", async t => {
  const fixture = durableFixture(t);
  const recovery = require("../packages/execution-engine/src/recoverable-sessions");
  const task = "Inspect the original task";
  const lease = recovery.createSessionRecord(fixture.root, {
    session_id: "10000000-0000-4000-8000-000000000098",
    task_sha256: recovery.hash(task), execution_sha256: "a".repeat(64),
    workflow_id: "resolve-bug", agent_id: "debugger", model: "auto",
  });
  const handler = createRunToolHandler(fixture.options);
  assert.match((await handler({ task, resume_session_id: lease.record.session_id })).content[0].text, /owner may still be running/);
  fs.writeFileSync(lease.filename, JSON.stringify({ ...lease.record, status: "completed" }));
  assert.match((await handler({ task, resume_session_id: lease.record.session_id })).content[0].text, /cannot resume from status/);
  assert.equal(fixture.starts(), 0);
});

test("MCP persists execution tool progress and approval channel errors without a false decision", async t => {
  const fixture = durableFixture(t);
  let sawWaiting = false;
  let duplicate;
  let handler;
  fixture.options.approve = async () => {
    const state = fixture.snapshot().state;
    sawWaiting = state.progress.status === "waiting-approval";
    duplicate = await handler({ task: "Do not start a duplicate" });
    throw new Error("Host approval timed out");
  };
  fixture.options.spawnProcess = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => { void (async () => {
      try {
        child.emit("message", { type: "mcpee-authoring-progress", stage: "execution",
          status: "tool-running", attempt: 1, tool: "powershell" });
        assert.equal(fixture.snapshot().state.progress.tool, "powershell");
        const response = await fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
          method: "POST", headers: {
            authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ kind: "copilot-tool", details: { tool: "powershell" } }),
        });
        assert.equal(response.ok, false);
        child.stderr.end("Approval channel failed");
        child.stdout.end();
        child.emit("close", 1, null);
      } catch (error) { child.emit("error", error); }
    })(); });
    return child;
  };
  handler = createRunToolHandler(fixture.options);
  const result = await handler({ task: "Inspect project tools" });
  assert.equal(result.isError, true);
  assert.equal(sawWaiting, true);
  assert.equal(duplicate.isError, true);
  assert.match(duplicate.content[0].text, /approval\/waiting-approval/);
  assert.match(duplicate.content[0].text, /mcpee_run_status/);
  const state = fixture.snapshot().state;
  assert.equal(state.status, "failed");
  assert.equal(state.progress.status, "approval-error");
  const events = readEvents(fixture.root);
  assert.ok(events.some(event => event.event_name === "mcp.approval.requested"));
  assert.ok(events.some(event => event.event_name === "mcp.approval.failed"));
  assert.ok(!events.some(event => event.event_name === "mcp.approval.completed"));
});

test("a cancelled MCP approval is reported without a decision, not as a channel failure", async t => {
  const fixture = durableFixture(t);
  fixture.options.mcpServer = { server: {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async () => ({ action: "cancel" }),
  } };
  let brokerResult;
  fixture.options.spawnProcess = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => { void (async () => {
      try {
        const response = await fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ kind: "copilot-tool", details: { tool: "powershell" } }),
        });
        brokerResult = { status: response.status, body: await response.json() };
        child.stdout.end();
        child.stderr.end("Approval channel failed");
        child.emit("close", 1, null);
      } catch (error) { child.emit("error", error); }
    })(); });
    return child;
  };
  const result = await createRunToolHandler(fixture.options)({ task: "Inspect project" }, { requestId: 1 });
  assert.equal(result.isError, true);
  assert.equal(brokerResult.status, 503);
  assert.equal(brokerResult.body.error, "approval-no-decision");
  assert.match(brokerResult.body.message, /cancelled.*without a decision/i);
  assert.match(brokerResult.body.message, /interactive session/);
  assert.equal(fixture.snapshot().state.progress.status, "approval-no-decision");
  const events = readEvents(fixture.root);
  assert.ok(events.some(event => event.event_name === "mcp.approval.no_decision"));
  assert.ok(!events.some(event => event.event_name === "mcp.approval.failed"));
  assert.ok(!events.some(event => event.event_name === "mcp.approval.completed"));
});

test("MCP sends an approval only while a host tool call is open and keeps that call open until the decision", async t => {
  const fixture = durableFixture(t);
  const elicitations = [];
  let decide;
  fixture.options.pollWindowMs = 30;
  fixture.options.approvalHostGraceMs = 5_000;
  fixture.options.mcpServer = { server: {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: (request, options) => new Promise(resolve => {
      elicitations.push(options.relatedRequestId);
      decide = () => resolve({ action: "accept", content: { decision: "approve" } });
    }),
  } };
  let requestApproval;
  let closeChild;
  fixture.options.spawnProcess = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    requestApproval = () => fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
      method: "POST", headers: {
        authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "copilot-tool", details: { tool: "powershell" } }),
    }).then(response => response.json());
    closeChild = () => { child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); };
    return child;
  };
  const handler = createRunToolHandler(fixture.options);
  const first = JSON.parse((await handler({ task: "Inspect project tools" }, { requestId: 1 })).content[0].text);
  assert.equal(first.status, "running");
  const decision = requestApproval();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(elicitations.length, 0, "No elicitation may be sent while the host has no open MCPEE call.");
  let statusReturned = false;
  const status = handler({ run_id: first.run_id }, { requestId: 2 }).then(result => { statusReturned = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(elicitations, [2]);
  assert.equal(statusReturned, false, "The status call must stay open while the approval is pending.");
  decide();
  assert.equal((await decision).approved, true);
  const afterApproval = JSON.parse((await status).content[0].text);
  assert.equal(afterApproval.progress.stage, "approval");
  assert.equal(afterApproval.progress.status, "approval-approved");
  closeChild();
  await handler({ run_id: first.run_id });
  const requested = readEvents(fixture.root).find(event => event.event_name === "mcp.approval.requested");
  assert.equal(requested.attributes.host_tool_call_open, true);
});

test("MCP fails approval closed if no host call opens", async t => {
  const fixture = durableFixture(t);
  fixture.options.pollWindowMs = 10;
  fixture.options.approvalHostGraceMs = 30;
  let called = false;
  fixture.options.approve = async () => { called = true; return true; };
  let requestApproval;
  fixture.options.spawnProcess = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    requestApproval = async () => {
      const response = await fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "copilot-tool", details: { tool: "powershell" } }),
      });
      const body = await response.json();
      child.stdout.end();
      child.stderr.end(body.message);
      child.emit("close", 1, null);
      return { status: response.status, body };
    };
    return child;
  };
  const handler = createRunToolHandler(fixture.options);
  const first = JSON.parse((await handler({ task: "Inspect project tools" })).content[0].text);
  const response = await requestApproval();
  assert.equal(response.status, 503);
  assert.match(response.body.message, /No MCPEE tool call was open/);
  assert.equal(called, false);
  const result = await handler({ run_id: first.run_id });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No MCPEE tool call was open/);
  assert.equal(fixture.snapshot().state.progress.status, "approval-error");
});

test("MCP reports a dead-owner interruption with last progress, without replay or false completion", async t => {
  const fixture = durableFixture(t);
  await createRunToolHandler(fixture.options)({ task: "Inspect canonical source evidence" });
  const { state, file } = fixture.snapshot();
  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(exited.status, 0);
  state.owner_pid = exited.pid;
  state.status = "running";
  state.result = null;
  fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file, "utf8");
  const restarted = createRunToolHandler(fixture.options);
  const result = await restarted({ run_id: state.run_id });
  const interrupted = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.owner_alive, false);
  assert.equal(interrupted.progress.stage, "plan");
  assert.equal(interrupted.trace_id, state.trace_id);
  assert.match(interrupted.next_action, /specs recover/);
  assert.equal(interrupted.poll_after_ms, null);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fixture.starts(), 1);
});

test("MCP does not duplicate or kill an execution owned by another live handler or an orphaned child", async t => {
  const fixture = durableFixture(t);
  await createRunToolHandler(fixture.options)({ task: "Inspect canonical source evidence" });
  const { state, file } = fixture.snapshot();
  state.status = "running";
  state.result = null;
  state.owner_pid = process.pid;
  fs.writeFileSync(file, JSON.stringify(state));
  const restarted = createRunToolHandler(fixture.options);
  const status = await restarted({ run_id: state.run_id });
  assert.equal(JSON.parse(status.content[0].text).status, "running");
  assert.equal(status.isError, false);
  const denied = await restarted({ run_id: state.run_id, cancel: true });
  assert.equal(denied.isError, true);
  assert.match(JSON.parse(denied.content[0].text).next_action, /cannot safely cancel/);
  assert.equal((await restarted({ task: "Do not duplicate an active execution" })).isError, true);
  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  state.owner_pid = exited.pid;
  state.child_pid = process.pid;
  fs.writeFileSync(file, JSON.stringify(state));
  const orphaned = await restarted({ run_id: state.run_id });
  assert.equal(JSON.parse(orphaned.content[0].text).child_may_be_running, true);
  assert.equal((await restarted({ task: "Do not duplicate an orphaned execution" })).isError, true);
  assert.equal(fixture.starts(), 1);
});

test("MCP rejects corrupt, mismatched and escaping durable run state before any execution", async t => {
  const fixture = durableFixture(t);
  await createRunToolHandler(fixture.options)({ task: "Inspect canonical source evidence" });
  const { state, file } = fixture.snapshot();
  const restarted = createRunToolHandler(fixture.options);
  await assert.rejects(restarted({ run_id: "..\\project" }), /Invalid MCPEE run_id/);
  fs.writeFileSync(file, "{bad json");
  await assert.rejects(restarted({ run_id: state.run_id }), SyntaxError);
  await assert.rejects(restarted({ task: "Do not execute with corrupt state" }), SyntaxError);
  const mismatched = { ...state, run_id: require("node:crypto").randomUUID() };
  fs.writeFileSync(file, JSON.stringify(mismatched));
  await assert.rejects(restarted({ run_id: state.run_id }), /identifier does not match/);
  fs.writeFileSync(file, JSON.stringify({ ...state, status: "running" }));
  await assert.rejects(restarted({ run_id: state.run_id }), /terminal result/);
  assert.equal(fixture.starts(), 1);
});

test("MCP run journals refuse linked state directories without writing outside the project", async t => {
  const fixture = durableFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-run-junction-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(fixture.root, ".mcpee/state/runs"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(createRunToolHandler(fixture.options)({ task: "Inspect only" }), /symbolic links/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fixture.starts(), 0);
});

test("MCP surfaces terminal persistence failure instead of claiming durable completion", async t => {
  const fixture = durableFixture(t, { beforeClose: file => {
    fs.renameSync(file, `${file}.preserved`);
    fs.mkdirSync(file);
  } });
  const handler = createRunToolHandler(fixture.options);
  const result = await handler({ task: "Inspect the canonical plan without changes" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /could not persist its terminal state/);
  assert.match(result.content[0].text, /Do not report durable completion/);
  const event = readEvents(fixture.root).find(event => event.event_name === "mcp.run.persistence.failed");
  assert.ok(event);
  const status = await handler({ run_id: event.attributes.run_id });
  assert.equal(status.isError, true);
  assert.deepEqual(status.content.slice(0, -1), result.content);
  assert.match(status.content.at(-1).text, /did not start or retry a task/);
  assert.equal(fixture.starts(), 1);
});

test("MCP atomically admits only one execution from simultaneous independent server processes", async t => {
  const fixture = durableFixture(t);
  const modulePath = path.resolve(__dirname, "../packages/mcp-server/src/server.js");
  const script = `
    const {createRunToolHandler}=require(${JSON.stringify(modulePath)});
    const {EventEmitter}=require('node:events');
    const {PassThrough}=require('node:stream');
    const handler=createRunToolHandler({
      projectRoot:${JSON.stringify(fixture.root)}, packageRoot:${JSON.stringify(path.resolve(__dirname, ".."))},
      spawnProcess:(_command,_args,options)=>{
        console.log('SPAWNED');
        const child=new EventEmitter(); child.stdout=new PassThrough(); child.stderr=new PassThrough();
        child.kill=()=>true;
        setTimeout(()=>{child.stdout.end(options.env.MCPEE_CHAT_RESULT_MARKER+JSON.stringify({content:'Verified'})+'\\n');child.stderr.end();child.emit('close',0,null);},1500);
        return child;
      }
    });
    console.log('READY');
    process.stdin.once('data',()=>handler({task:'Inspect only'}).then(result=>{console.log(JSON.stringify(result));process.stdin.destroy();},error=>{console.error(error);process.exitCode=1;process.stdin.destroy();}));
  `;
  const processes = [0, 1].map(() => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "", error = "";
    const ready = new Promise(resolve => child.stdout.on("data", chunk => {
      output += chunk;
      if (output.includes("READY")) resolve();
    }));
    child.stderr.on("data", chunk => { error += chunk; });
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve(output) : reject(new Error(error)));
    });
    return { child, ready, done };
  });
  await Promise.all(processes.map(process => process.ready));
  processes.forEach(process => process.child.stdin.end("begin"));
  const outputs = await Promise.all(processes.map(process => process.done));
  assert.equal(outputs.filter(output => output.includes("SPAWNED")).length, 1);
  assert.equal(outputs.filter(output => output.includes('"isError":true')).length, 1);
  assert.ok(outputs.some(output => /admission is locked|may still be active/.test(output)));
  assert.equal(fs.readdirSync(path.join(fixture.root, ".mcpee/state/runs")).filter(name => name.endsWith(".json")).length, 1);
  assert.equal(fs.existsSync(path.join(fixture.root, ".mcpee/state/runs/admission.lock")), false);
});

test("MCP reports an abandoned admission lock without stealing it or spawning work", async t => {
  const fixture = durableFixture(t);
  const directory = path.join(fixture.root, ".mcpee/state/runs");
  fs.mkdirSync(directory);
  const lock = path.join(directory, "admission.lock");
  fs.writeFileSync(lock, "interrupted admission evidence");
  const result = await createRunToolHandler(fixture.options)({ task: "Inspect only" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no stale lock is silently stolen/);
  assert.equal(fs.readFileSync(lock, "utf8"), "interrupted admission evidence");
  assert.equal(fixture.starts(), 0);
});

test("MCP requires an explicit lifecycle endpoint and forwards it to the CLI without default chaining", async t => {
  const fixture = durableFixture(t);
  let args;
  const spawnProcess = fixture.options.spawnProcess;
  fixture.options.spawnProcess = (command, arguments_, options) => {
    args = arguments_;
    return spawnProcess(command, arguments_, options);
  };
  const handler = createRunToolHandler(fixture.options);
  assert.equal((await handler({ task: "Build catalog", through: "verification" })).isError, true);
  assert.equal((await handler({ task: "Build catalog", feature: "public-catalog" })).isError, true);
  assert.equal((await handler({ task: "Build catalog", feature: "../outside", through: "tasks" })).isError, true);
  assert.equal(fixture.starts(), 0);
  await handler({ task: "Build catalog", feature: "public-catalog", through: "tasks" });
  assert.equal(args[args.indexOf("--feature") + 1], "public-catalog");
  assert.equal(args[args.indexOf("--through") + 1], "tasks");
  await handler({ task: "Inspect catalog" });
  assert.ok(!args.includes("--through"));
  assert.ok(!args.includes("--feature"));
});

test("MCP elicitation gates transfer and per-action approval, failing closed when unavailable", async () => {
  const requests = [];
  const client = {
    server: {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async (request, options) => {
        assert.equal(options.timeout, 600_000);
        requests.push(request);
        return { action: "accept", content: { decision: "approve" } };
      },
    },
  };
  assert.equal(await requestApprovalFromMcp(client, "project-data-transfer", {
    workflow: "deliver-feature",
    agent: "backend",
    memory_count: 1,
    knowledge_source_count: 2,
    codegraph_match_count: 3,
    context_kind: "grounded",
    context_retrieval: "hybrid",
    estimated_tokens: 400,
    selected_sources: ["src/service.js"],
  }), true);
  assert.equal(requests[0].mode, "form");
  assert.match(requests[0].message, /src\/service\.js/);
  assert.deepEqual(requests[0].requestedSchema.required, ["decision"]);

  client.server.elicitInput = async () => ({ action: "accept" });
  await assert.rejects(requestApprovalFromMcp(client, "project-data-transfer", {}), /explicit approval decision/);
  client.server.elicitInput = async () => ({ action: "accept", content: { decision: "deny" } });
  assert.equal(await requestApprovalFromMcp(client, "project-data-transfer", {}), false);
  client.server.elicitInput = async () => ({ action: "accept", content: { decision: "approve", extra: true } });
  await assert.rejects(requestApprovalFromMcp(client, "project-data-transfer", {}), /explicit approval decision/);
  client.server.elicitInput = async () => ({ action: "decline" });
  assert.equal(await requestApprovalFromMcp(client, "copilot-tool", {}), false);
  client.server.elicitInput = async () => ({ action: "cancel" });
  await assert.rejects(requestApprovalFromMcp(client, "copilot-tool", {}), /cancelled.*without a decision/i);
  client.server.elicitInput = async () => { throw new Error("host disconnected"); };
  await assert.rejects(
    requestApprovalFromMcp(client, "copilot-tool", {}),
    error => error.code === "approval-channel-failed" && /channel failed/i.test(error.message),
  );
  client.server.getClientCapabilities = () => ({});
  await assert.rejects(
    requestApprovalFromMcp(client, "copilot-tool", {}),
    /does not support interactive approvals/,
  );
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(
    requestApprovalFromMcp(client, "copilot-tool", {}, cancelled.signal),
    /abort/i,
  );
});

test("MCP confirmation requires an explicit action-bound choice over the real protocol", async t => {
  const server = createMcpServer({
    projectRoot: os.tmpdir(),
    packageRoot: path.resolve(__dirname, ".."),
  });
  const client = new Client(
    { name: "test-confirmation-host", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  const responses = [{ action: "accept", content: { decision: "approve" } },
    { action: "accept", content: { decision: "deny" } }, { action: "cancel" }];
  const seen = [];
  client.setRequestHandler(ElicitRequestSchema, async request => {
    seen.push(request.params);
    return responses.shift();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const details = { tool: "powershell", arguments: '{"command":"git status"}' };
  assert.equal(await requestApprovalFromMcp(server, "copilot-tool", details), true);
  assert.equal(await requestApprovalFromMcp(server, "copilot-tool", details), false);
  await assert.rejects(requestApprovalFromMcp(server, "copilot-tool", details), /cancelled.*without a decision/i);
  assert.equal(seen.length, 3);
  for (const request of seen) {
    assert.deepEqual(request.requestedSchema.required, ["decision"]);
    assert.match(request.message, /powershell[\s\S]*git status/);
  }
});

test("approval summaries show the exact requested Copilot action", () => {
  assert.match(approvalMessage("copilot-tool", {
    tool: "write_file",
    arguments: '{"path":"src/service.js"}',
    impact: ["Target: src/service.js", "Affected: src/consumer.js (depth 1)"],
    reason: "File writes require approval.",
  }), /write_file[\s\S]*src\/service\.js[\s\S]*Affected/);
});

test("MCP task tool invokes the MCPEE CLI and returns only its marked response", async (t) => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-server-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(projectRoot, ".mcpee", "state"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".mcpee", "state", "project.json"), "{}\n");

  const approvalKinds = [];
  let spawnOptions;
  const handler = createRunToolHandler({
    projectRoot,
    packageRoot: path.resolve(__dirname, ".."),
    approve: async (kind, details) => {
      approvalKinds.push({ kind, details });
      return false;
    },
    spawnProcess: (command, args, options) => {
      spawnOptions = { command, args, options };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        void (async () => {
          try {
            const approval = await fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
              method: "POST",
              headers: {
                authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                kind: "project-data-transfer",
                details: { workflow: "resolve-bug", agent: "backend" },
              }),
            });
            assert.deepEqual(await approval.json(), { approved: true });
            for (const [kind, details, expected] of [
              ["maintenance", { action: "sync" }, true],
              ["maintenance", { action: "install" }, false],
              ["copilot-tool", { tool: "deploy", reason: "Deployment requires approval." }, false],
              ["copilot-permission", { permission_kind: "url" }, false],
            ]) {
              const response = await fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ kind, details }),
              });
              assert.deepEqual(await response.json(), { approved: expected });
            }
            const marker = options.env.MCPEE_CHAT_RESULT_MARKER;
            child.stdout.end(`${marker}${JSON.stringify({ content: "Respuesta de Copilot" })}\n`);
            child.stderr.end("[mcpee] internal execution diagnostics\n");
            setImmediate(() => child.emit("close", 0, null));
          } catch (error) {
            child.emit("error", error);
          }
        })();
      });
      return child;
    },
  });

  const result = await handler({ task: "Corrige el error" });
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [{ type: "text", text: "Respuesta de Copilot" }]);
  assert.equal(spawnOptions.command, process.execPath);
  assert.equal(spawnOptions.args[1], "run");
  assert.equal(spawnOptions.args[spawnOptions.args.indexOf("--task") + 1], "Corrige el error");
  assert.equal(spawnOptions.options.cwd, projectRoot);
  assert.ok(spawnOptions.options.env.MCPEE_APPROVAL_BROKER_URL.startsWith("http://127.0.0.1:"));
  assert.ok(spawnOptions.options.env.MCPEE_APPROVAL_BROKER_TOKEN);
  assert.equal(spawnOptions.options.env.MCPEE_MCP_TASK_AUTHORIZED, "1");
  assert.ok(spawnOptions.options.env.MCPEE_TRACE_ID);
  assert.ok(spawnOptions.options.env.MCPEE_PARENT_EVENT_ID);
  const telemetry = readEvents(projectRoot);
  const mcpStarted = telemetry.find((event) => event.event_name === "mcp.tool.started");
  const mcpCompleted = telemetry.find((event) => event.event_name === "mcp.tool.completed");
  assert.ok(mcpStarted);
  assert.equal(mcpCompleted.parent_id, mcpStarted.event_id);
  assert.equal(mcpCompleted.trace_id, mcpStarted.trace_id);
  assert.equal(mcpStarted.payload.task, "Corrige el error");
  assert.deepEqual(approvalKinds.map(({ kind }) => kind), ["maintenance", "copilot-tool", "copilot-permission"]);
  const internal = telemetry.filter((event) => event.event_name === "mcp.internal.authorization");
  assert.deepEqual(internal.map((event) => event.attributes.kind), ["project-data-transfer", "maintenance"]);
});

test("MCP preserves redacted validation failures even when Copilot returned a response", async (t) => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-failure-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(projectRoot, ".mcpee", "state"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".mcpee", "state", "project.json"), "{}\n");
  const handler = createRunToolHandler({
    projectRoot,
    packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: (_command, _args, options) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        child.stdout.end(`${options.env.MCPEE_CHAT_RESULT_MARKER}${JSON.stringify({ content: "File changed" })}\n`);
        child.stderr.end("[mcpee] Post-change synchronization failed: MCP configuration conflict; token=private-value\n");
        setImmediate(() => child.emit("close", 1, null));
      });
      return child;
    },
  });
  const result = await handler({ task: "Run controlled fixture" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /File changed/);
  assert.match(result.content[0].text, /Post-change synchronization failed: MCP configuration conflict/);
  assert.equal(result.content[0].text.includes("private-value"), false);
});

test("MCP repository status reports cached upstream and inventory without launching a run or writing the index", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-repo-status-"));
  const git = (...args) => {
    const result = spawnSync("git", ["--no-pager", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const server = createMcpServer({
    projectRoot: root, packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => assert.fail("Repository inspection must not start a Copilot run"),
  });
  const client = new Client({ name: "test-repo-status", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  git("init", "--template=", "-b", "main");
  fs.writeFileSync(path.join(root, "removed file.md"), "tracked\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.tmp\n");
  git("add", "--", "removed file.md", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "Fixture");
  git("remote", "add", "origin", "https://example.invalid/repo.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("branch", "--set-upstream-to=origin/main", "main");
  fs.unlinkSync(path.join(root, "removed file.md"));
  fs.mkdirSync(path.join(root, "docs", "generated"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "generated", "new.md"), "new\n");
  fs.writeFileSync(path.join(root, "excluded.tmp"), "ignored\n");
  const index = path.join(root, ".git", "index");
  const before = fs.readFileSync(index);
  const beforeMtime = fs.statSync(index).mtimeMs;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const response = await client.callTool({ name: "mcpee_repository_status", arguments: {} });
  assert.notEqual(response.isError, true, response.content[0].text);
  const result = JSON.parse(response.content[0].text);
  assert.deepEqual([result.branch, result.upstream, result.ahead, result.behind, result.remote_checked],
    ["main", "origin/main", 0, 0, false]);
  assert.deepEqual(result.tracked_deletions, { count: 1, paths: ["removed file.md"] });
  assert.deepEqual(result.untracked, { count: 1, groups: [{ path: "docs/generated/", count: 1 }], other_count: 0 });
  assert.equal(result.staged_changes, 0);
  const cli = spawnSync(process.execPath, [
    path.resolve(__dirname, "..", "packages", "cli", "bin", "mcpee.js"),
    "repo-status", "--project", root,
  ], { encoding: "utf8", timeout: 15_000 });
  assert.equal(cli.status, 0, cli.stderr || cli.error?.message);
  assert.deepEqual(JSON.parse(cli.stdout), result);
  assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(fs.statSync(index).mtimeMs, beforeMtime);
  assert.equal(fs.existsSync(path.join(root, ".mcpee")), false);
});

test("MCP server advertises the task tool to ordinary host clients", async (t) => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-protocol-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  const packageRoot = path.resolve(__dirname, "..");
  const server = createMcpServer({ projectRoot, packageRoot });
  const client = new Client(
    { name: "test-copilot-host", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const tools = await client.listTools();
  const supersessionPreview = tools.tools.find(tool => tool.name === "mcpee_specs_supersession_preview");
  const supersessionConfirm = tools.tools.find(tool => tool.name === "mcpee_specs_supersession_confirm");
  assert.equal(supersessionPreview.annotations.readOnlyHint, true);
  assert.equal(supersessionConfirm.annotations.readOnlyHint, false);
  assert.ok(supersessionConfirm.inputSchema.required.includes("confirm_sha256"));
  const runTool = tools.tools.find((tool) => tool.name === "mcpee_run");
  assert.ok(runTool);
  assert.deepEqual(Object.keys(runTool.inputSchema.properties),
    ["task", "feature", "through", "resume_session_id", "context_mode"]);
  assert.deepEqual(runTool.inputSchema.required, ["task"]);
  const statusTool = tools.tools.find((tool) => tool.name === "mcpee_run_status");
  assert.ok(statusTool);
  assert.equal(statusTool.annotations.readOnlyHint, true);
  assert.equal(statusTool.annotations.openWorldHint, false);
  const cancelTool = tools.tools.find((tool) => tool.name === "mcpee_run_cancel");
  assert.ok(cancelTool);
  assert.equal(cancelTool.annotations.readOnlyHint, false);
  assert.equal(cancelTool.annotations.openWorldHint, false);
  const decideTool = tools.tools.find((tool) => tool.name === "mcpee_specs_decide");
  assert.ok(decideTool);
  assert.equal(decideTool.annotations.openWorldHint, false);
  assert.equal(decideTool.annotations.readOnlyHint, false);
  assert.ok(decideTool.inputSchema.required.includes("resolution"));
  const addDecisionTool = tools.tools.find((tool) => tool.name === "mcpee_specs_add_decision");
  assert.ok(addDecisionTool);
  assert.equal(addDecisionTool.annotations.openWorldHint, false);
  assert.equal(addDecisionTool.annotations.readOnlyHint, false);
  assert.ok(addDecisionTool.inputSchema.required.includes("question"));
  assert.ok(addDecisionTool.inputSchema.required.includes("answer"));
  const manualPreview = tools.tools.find((tool) => tool.name === "mcpee_specs_manual_preview");
  const manualReview = tools.tools.find((tool) => tool.name === "mcpee_specs_manual_review");
  assert.equal(manualPreview.annotations.readOnlyHint, true);
  assert.equal(manualReview.annotations.readOnlyHint, false);
  assert.ok(manualReview.inputSchema.required.includes("confirm_sha256"));
  assert.ok(manualReview.description.includes("ONLY"));
  const driftPreview = tools.tools.find((tool) => tool.name === "mcpee_specs_drift_preview");
  const driftReview = tools.tools.find((tool) => tool.name === "mcpee_specs_drift_review");
  assert.equal(driftPreview.annotations.readOnlyHint, true);
  assert.equal(driftReview.annotations.readOnlyHint, false);
  assert.ok(driftReview.inputSchema.required.includes("confirm_sha256"));
  assert.ok(driftReview.description.includes("explicitly"));
  const missingDrift = await client.callTool({ name: "mcpee_specs_drift_preview",
    arguments: { slug: "public-catalog", source_path: "config.json" } });
  assert.equal(missingDrift.isError, true);
  const clarification = await client.callTool({ name: "mcpee_run", arguments: {
    task: "Clarify the public catalog specification.", feature: "public-catalog",
  } });
  assert.equal(clarification.isError, true);
  assert.match(clarification.content[0].text, /pass task only, without feature\/through/);
  assert.match(clarification.content[0].text, /mcpee_specs_decide/);
});

  test("MCP retrieves long-running work across bounded calls without restarting it", async (t) => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-progress-"));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(projectRoot, ".mcpee", "state"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".mcpee", "state", "project.json"), "{}\n");
    let starts = 0;
    const server = createMcpServer({
      projectRoot,
      packageRoot: path.resolve(__dirname, ".."),
      spawnProcess: (command, args, options) => {
        starts++;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        setImmediate(() => child.emit("message", { type: "mcpee-authoring-progress",
          stage: "specification", attempt: 2, status: "repairing" }));
        const timer = setTimeout(() => {
          child.stdout.end(`${options.env.MCPEE_CHAT_RESULT_MARKER}${JSON.stringify({ content: "Verified inspection result" })}\n`);
          child.emit("close", 0, null);
        }, 22_000);
        child.kill = () => {
          clearTimeout(timer);
          child.emit("close", null, "SIGTERM");
        };
        return child;
      },
    });
    const client = new Client({ name: "progress-test-host", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const first = await client.callTool({ name: "mcpee_run", arguments: { task: "Inspect only" } }, undefined, {
      timeout: 25_000,
    });
    assert.equal(first.isError, false);
    const pending = JSON.parse(first.content[0].text);
    assert.equal(pending.status, "running");
    assert.match(pending.run_id, /^[a-f0-9-]{36}$/);
    assert.match(pending.next_action, /Wait poll_after_ms/);
    assert.equal(pending.poll_after_ms, 20_000);
    assert.ok(pending.elapsed_ms >= 20_000);
    assert.equal(pending.progress.stage, "specification");
    assert.equal(pending.progress.status, "repairing");
    assert.equal(pending.progress.attempt, 2);
    const invalidPoll = await client.callTool({
      name: "mcpee_run", arguments: { run_id: pending.run_id },
    });
    assert.equal(invalidPoll.isError, true);
    const duplicate = await client.callTool({ name: "mcpee_run", arguments: { task: "Inspect again" } });
    assert.equal(duplicate.isError, true);
    assert.match(duplicate.content[0].text, new RegExp(pending.run_id));
    const result = await client.callTool({
      name: "mcpee_run_status", arguments: { run_id: pending.run_id },
    }, undefined, { timeout: 25_000 });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "Verified inspection result");
    assert.match(result.content.at(-1).text, /did not start or retry a task/);
    assert.equal(starts, 1);
    const retrieved = await client.callTool({
      name: "mcpee_run_status", arguments: { run_id: pending.run_id },
    });
    assert.deepEqual(retrieved, result);
  });

  test("MCP cancellation aborts pending approval and rejects later approval requests", async (t) => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-cancel-"));
    t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(projectRoot, ".mcpee", "state"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".mcpee", "state", "project.json"), "{}\n");
    const cancellation = new AbortController();
    let approvalSignal;
    let childKilled = false;
    let approve;
    const handler = createRunToolHandler({
      projectRoot,
      packageRoot: path.resolve(__dirname, ".."),
      mcpServer: {
        server: {
          getClientCapabilities: () => ({ elicitation: { form: {} } }),
          elicitInput: async (request, options) => {
            approvalSignal = options.signal;
            cancellation.abort();
            options.signal.throwIfAborted();
          },
        },
      },
      spawnProcess: (command, args, options) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {
          childKilled = true;
          setImmediate(() => child.emit("close", null, "SIGTERM"));
        };
        approve = () => fetch(options.env.MCPEE_APPROVAL_BROKER_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${options.env.MCPEE_APPROVAL_BROKER_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ kind: "copilot-tool", details: { tool: "powershell" } }),
        });
        setImmediate(() => { void approve().catch(() => {}); });
        return child;
      },
    });
    const result = await handler({ task: "Inspect only" }, { signal: cancellation.signal });
    assert.equal(childKilled, true);
    assert.equal(approvalSignal.aborted, true);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cancelled/);
  });

test("MCP cancellation asks the CLI to stop its SDK before forcing process termination", async () => {
  const controller = new AbortController();
  let message;
  let forcedKill = false;
  const result = await runCopilotCli({
    projectRoot: os.tmpdir(),
    packageRoot: path.resolve(__dirname, ".."),
    task: "Inspect only",
    approve: async () => false,
    signal: controller.signal,
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.connected = true;
      child.kill = () => { forcedKill = true; };
      child.send = (input, callback) => {
        message = input;
        callback(null);
        setImmediate(() => child.emit("close", 1, null));
      };
      setImmediate(() => controller.abort());
      return child;
    },
  });
  assert.deepEqual(message, { type: "mcpee.cancel" });
  assert.equal(forcedKill, false);
  assert.equal(result.isError, true);
  assert.match(result.text, /cancelled/);
});

test("MCP forwards validated whole-brownfield scope progress without accepting invalid counts", async () => {
  const progress = [];
  const result = await runCopilotCli({
    projectRoot: os.tmpdir(), packageRoot: path.resolve(__dirname, ".."),
    task: "Run brownfield", approve: async () => false,
    onProgress: update => progress.push(update),
    spawnProcess: (_command, _args, options) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => assert.fail("Valid brownfield progress must not stop the batch.");
      setImmediate(() => {
        const message = { type: "mcpee-authoring-progress", stage: "brownfield",
          status: "authoring", attempt: 1, completed: 3, total: 58, scope: "brownfield-about-us-123abc",
          failed: 1, active: 2, pending: 52, concurrency: 6,
          elapsed_ms: 3600000, last_activity_at: "2026-11-02T14:00:00Z" };
        child.emit("message", { ...message, completed: 59 });
        child.emit("message", { ...message, concurrency: 11 });
        child.emit("message", message);
        child.stdout.end(`${options.env.MCPEE_CHAT_RESULT_MARKER}${JSON.stringify({ content: "Brownfield completed" })}\n`);
        child.emit("close", 0, null);
      });
      return child;
    },
  });
  assert.equal(result.isError, false);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].stage, "brownfield");
  assert.equal(progress[0].completed, 3);
  assert.equal(progress[0].total, 58);
  assert.equal(progress[0].scope, "brownfield-about-us-123abc");
  assert.equal(progress[0].failed, 1);
  assert.equal(progress[0].active, 2);
  assert.equal(progress[0].concurrency, 6);
  assert.equal(progress[0].elapsed_ms, 3600000);
});

test("project-generated MCP launcher loads the installed server and exposes its tool", async (t) => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-launcher-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  initializeProject(projectRoot);
  const child = spawn(process.execPath, [
    path.join(projectRoot, ".mcpee", "runtime", "mcp-server.cjs"),
  ], {
    cwd: projectRoot,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

  const tools = await new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP launcher did not respond: ${stderr}`));
    }, 5_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || "";
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          })}\n`);
          child.stdin.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          })}\n`);
        } else if (message.id === 2) {
          clearTimeout(timeout);
          resolve(message.result.tools);
        }
      }
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: "test-host", version: "1.0.0" },
      },
    })}\n`);
  });
  assert.ok(tools.some((tool) => tool.name === "mcpee_run"));
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`MCP launcher exited with ${code}: ${stderr}`));
    });
  });
});

test("MCP task tool reports missing initialization rather than running outside MCPEE", async (t) => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-mcp-uninitialized-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  const handler = createRunToolHandler({
    projectRoot,
    packageRoot: path.resolve(__dirname, ".."),
    spawnProcess: () => assert.fail("must not start the Copilot CLI"),
  });
  const result = await handler({ task: "Read the project" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not initialized with MCPEE/);
});

test("approval broker accepts only authenticated requests and forwards their decision", async () => {
  const seen = [];
  const broker = await createApprovalBroker(async (kind, details) => {
    seen.push({ kind, details });
    return kind === "copilot-tool";
  });

  try {
    const accepted = await fetch(broker.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${broker.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "copilot-tool", details: { tool: "write_file" } }),
    });
    assert.deepEqual(await accepted.json(), { approved: true });
    const rejected = await fetch(broker.url, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
      body: JSON.stringify({ kind: "copilot-tool", details: {} }),
    });
    assert.equal(rejected.status, 401);
    const malformed = await fetch(broker.url, {
      method: "POST",
      headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
      body: "{",
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(seen, [{ kind: "copilot-tool", details: { tool: "write_file" } }]);
  } finally {
    broker.close();
  }
});

test("approval broker reports host errors without presenting them as decisions", async () => {
  const broker = await createApprovalBroker(async () => { throw new Error("MCP error -32001: request timeout"); });
  try {
    const response = await fetch(broker.url, {
      method: "POST",
      headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "copilot-tool", details: { tool: "test" } }),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { approved: false, error: "approval-channel-failed",
      message: "MCP error -32001: request timeout" });
  } finally { broker.close(); }
});
