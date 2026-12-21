"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { recordEvent, redact } = require("../../core/src/telemetry");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const MAX_APPROVAL_BYTES = 64 * 1024;
const MAX_PROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;
const RUN_STATE_DIRECTORY = ".mcpee/state/runs";
const runProgressSchema = z.object({
  stage: z.enum(["specification", "plan", "tasks", "indexing", "validation", "brownfield", "execution", "approval"]),
  status: z.enum(["authoring", "repairing", "validated", "indexing", "starting", "thinking",
    "tool-running", "tool-completed", "tool-failed", "waiting-approval", "approval-approved",
    "approval-denied", "approval-no-decision", "approval-error"]),
  attempt: z.number().int().min(1).max(3), updated_at: z.string(),
  trace_id: z.string().uuid(),
  completed: z.number().int().nonnegative().optional(),
  total: z.number().int().positive().max(5000).optional(),
  scope: z.string().regex(/^brownfield-[a-z0-9-]+$/).max(150).optional(),
  failed: z.number().int().nonnegative().optional(),
  active: z.number().int().nonnegative().optional(),
  pending: z.number().int().nonnegative().optional(),
  concurrency: z.number().int().min(0).max(10).optional(),
  elapsed_ms: z.number().int().nonnegative().optional(),
  last_activity_at: z.string().optional(),
  tool: z.string().max(200).optional(),
  approval_kind: z.string().max(200).optional(),
  approval_id: z.string().uuid().optional(),
}).strict().refine(progress => progress.stage !== "brownfield" ||
  progress.completed !== undefined && progress.total !== undefined &&
  progress.completed <= progress.total && progress.scope !== undefined &&
  (progress.failed === undefined || progress.completed + progress.failed <= progress.total),
"Brownfield progress requires a bounded scope count and current scope.");
const runStateSchema = z.object({
  schema_version: z.literal(1), generated_by: z.literal("mcpee"),
  run_id: z.string().uuid(), owner_pid: z.number().int().positive(),
  child_pid: z.number().int().positive().nullable(),
  started_at: z.number().int().nonnegative(), updated_at: z.number().int().nonnegative(),
  task_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  trace_id: z.string().uuid().nullable(),
  status: z.enum(["running", "cancelling", "completed", "failed", "cancelled"]),
  progress: runProgressSchema.nullable(),
  result: z.object({
    isError: z.boolean(),
    content: z.array(z.object({ type: z.literal("text"), text: z.string() }).strict()).min(1),
  }).strict().nullable(),
}).strict().refine(state => ["running", "cancelling"].includes(state.status)
  ? state.result === null : state.result !== null &&
    state.result.isError === (state.status !== "completed"), "Run status must agree with its terminal result.");

function runStateDirectory(root, create = false) {
  let current = root;
  for (const segment of RUN_STATE_DIRECTORY.split("/")) {
    current = path.join(current, segment);
    if (create && !fsExists(current)) {
      try { fs.mkdirSync(current); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    if (fsExists(current) && (!fs.lstatSync(current).isDirectory() || fs.lstatSync(current).isSymbolicLink())) {
      throw new Error("MCPEE run state must use real project-local directories, not symbolic links.");
    }
  }
  return current;
}

function readRunState(root, runId) {
  if (!z.string().uuid().safeParse(runId).success) throw new Error("Invalid MCPEE run_id.");
  const filename = path.join(runStateDirectory(root), `${runId}.json`);
  if (!fsExists(filename)) return null;
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 24 * 1024 * 1024) {
    throw new Error("MCPEE run state is not a bounded regular file.");
  }
  const state = runStateSchema.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
  if (state.run_id !== runId) throw new Error("MCPEE run state identifier does not match its filename.");
  return state;
}

function writeRunState(root, state) {
  const content = `${JSON.stringify(runStateSchema.parse(redact(state)), null, 2)}\n`;
  if (Buffer.byteLength(content) > 24 * 1024 * 1024) throw new Error("MCPEE run state exceeded its size limit.");
  const directory = runStateDirectory(root, true);
  const filename = path.join(directory, `${state.run_id}.json`);
  if (fsExists(filename) && fs.lstatSync(filename).isSymbolicLink()) throw new Error("Refusing to replace linked MCPEE run state.");
  const temporary = path.join(directory, `${state.run_id}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameAtomicSync(temporary, filename);
  } finally {
    if (fsExists(temporary)) fs.unlinkSync(temporary);
  }
}

function processIsAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function admitRun(root, task) {
  const directory = runStateDirectory(root, true);
  const lock = path.join(directory, "admission.lock");
  let descriptor;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") {
      return { blocked: "MCPEE run admission is locked by another server. Retry status instead of starting work. If the lock survives a crash, inspect owner/process and run journals before explicitly removing admission.lock; no stale lock is silently stolen." };
    }
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, created_at: new Date().toISOString() }));
    for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".json"))) {
      const state = readRunState(root, name.slice(0, -5));
      if (!state.result && (processIsAlive(state.owner_pid) || processIsAlive(state.child_pid))) {
        return { blocked: `An MCPEE execution may still be active (${state.run_id}, trace ${state.trace_id || "unavailable"}). Its last recorded progress is ${state.progress ? `${state.progress.stage}/${state.progress.status} at ${state.progress.updated_at}` : "not yet available"}. Call mcpee_run_status with this run_id and inspect its owning server; no duplicate work was started.` };
      }
    }
    const state = {
      schema_version: 1, generated_by: "mcpee", run_id: crypto.randomUUID(), owner_pid: process.pid, child_pid: null,
      started_at: Date.now(), updated_at: Date.now(),
      task_sha256: crypto.createHash("sha256").update(task).digest("hex"),
      trace_id: crypto.randomUUID(), status: "running", progress: null, result: null,
    };
    writeRunState(root, state);
    return { state };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function persistedRunResult(state, cancel) {
  if (state.result) return runStatusResult(state, state.result);
  const ownerAlive = processIsAlive(state.owner_pid);
  const childAlive = processIsAlive(state.child_pid);
  return {
    isError: !ownerAlive || cancel,
    content: [{ type: "text", text: JSON.stringify({
      status: ownerAlive ? state.status : "interrupted",
      run_id: state.run_id, trace_id: state.trace_id,
      elapsed_ms: Math.max(0, (ownerAlive ? Date.now() : state.updated_at) - state.started_at),
      progress: state.progress, owner_alive: ownerAlive, child_may_be_running: childAlive,
      poll_after_ms: ownerAlive ? 20_000 : null,
      next_action: cancel
        ? "This server does not own the live execution and cannot safely cancel it. Use its owning MCP server; no PID was killed and no task was replayed."
        : ownerAlive
        ? "Retrieve this same run_id after poll_after_ms. Another server owns the execution; no duplicate task was started."
        : "The owning server stopped before a terminal result was persisted. Inspect this trace and changed files, and recover saved authoring candidates with mcpee specs recover. Do not claim completion or automatically replay the task.",
    }) }],
  };
}

function runStatusResult(state, result) {
  return {
    ...result,
    content: [...result.content, {
      type: "text",
      text: `Status of previously started run ${state.run_id} (started ${new Date(state.started_at).toISOString()}, last updated ${new Date(state.updated_at).toISOString()}). This status request did not start or retry a task.`,
    }],
  };
}

function approvalMessage(kind, details) {
  if (kind === "project-data-transfer") {
    return [
      "Send the task and selected local project evidence to GitHub Copilot?",
      `Workflow: ${details.workflow}; agent: ${details.agent}.`,
      `Memory entries: ${details.memory_count}; knowledge sources: ${details.knowledge_source_count}; CodeGraph matches: ${details.codegraph_match_count}.`,
      `Context: ${details.context_kind}; retrieval: ${details.context_retrieval || "routing summary"}; approximately ${details.estimated_tokens ?? "unknown"} tokens.`,
      `Selected sources:\n${(details.selected_sources || []).map((source) => `- ${source}`).join("\n") || "- None"}`,
    ].join("\n\n");
  }
  if (kind === "copilot-tool") {
    return [
      "Approve this Copilot tool call once?",
      `Tool: ${details.tool || "unknown"}`,
      `Arguments:\n${details.arguments || "{}"}`,
      `Impact:\n${Array.isArray(details.impact) ? details.impact.join("\n") : "No indexed impact evidence."}`,
      `Reason: ${details.reason || "No reason provided."}`,
    ].join("\n\n");
  }
  if (kind === "copilot-permission") {
    return [
      "Approve this Copilot runtime permission once?",
      `Permission: ${details.permission_kind || "unknown"}.`,
      details.description || "",
    ].filter(Boolean).join("\n\n");
  }
  if (kind === "maintenance") {
    return [
      details.description || "Authorize a local project maintenance operation?",
      `Action: ${details.action || "unknown"}.`,
    ].join("\n\n");
  }
  if (kind === "workflow-step") {
    return [
      "Approve this validation invocation once?",
      `${details.action || "action"} "${details.label || "unnamed check"}"`,
      `Tool: ${details.tool || "unknown"} ${Array.isArray(details.args) ? details.args.join(" ") : ""}`,
      `Reason: ${details.reason || "No reason provided."}`,
    ].join("\n\n");
  }
  throw new Error(`Unsupported approval request: ${kind}`);
}

async function requestApprovalFromMcp(client, kind, details, signal, relatedRequestId) {
  signal?.throwIfAborted();
  const capabilities = client.server.getClientCapabilities();
  if (!capabilities?.elicitation?.form) {
    throw new Error("This MCP host does not support interactive approvals. MCPEE denied the action.");
  }
  let result;
  try {
    result = await client.server.elicitInput({
      mode: "form",
      message: approvalMessage(kind, details).slice(0, 12_000),
      requestedSchema: {
        type: "object",
        properties: {
          decision: {
            type: "string",
            title: "Decision for this action",
            enum: ["approve", "deny"],
            enumNames: ["Approve this action once", "Deny this action"],
          },
        },
        required: ["decision"],
      },
    }, { timeout: 600_000, signal, ...(relatedRequestId !== undefined ? { relatedRequestId } : {}) });
  } catch (error) {
    if (signal?.aborted) {
      const cancelled = new Error("The MCP approval request was cancelled or closed without a decision; the action was not authorized. Inspect this run's status before retrying. If the host did not display the request, use an interactive session that supports MCP approval forms.");
      cancelled.code = "approval-no-decision";
      throw cancelled;
    }
    const channel = new Error(`MCP approval channel failed: ${error.message}`);
    channel.code = "approval-channel-failed";
    throw channel;
  }
  if (result.action === "cancel") {
    const error = new Error("The MCP approval request was cancelled or closed without a decision; the action was not authorized. Inspect this run's status before retrying. If the host did not display the request, use an interactive session that supports MCP approval forms.");
    error.code = "approval-no-decision";
    throw error;
  }
  if (result.action === "decline") return false;
  if (result.action !== "accept" || !result.content ||
      Object.keys(result.content).length !== 1 ||
      !["approve", "deny"].includes(result.content.decision)) {
    throw new Error("The MCP host did not return an explicit approval decision; the action was not authorized.");
  }
  return result.content.decision === "approve";
}

function createApprovalBroker(approve) {
  const token = crypto.randomBytes(32).toString("hex");
  const server = http.createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST" || request.url !== "/approve") {
      send(404, { approved: false });
      return;
    }
    const authorization = request.headers.authorization || "";
    const supplied = Buffer.from(authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      send(401, { approved: false });
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_APPROVAL_BYTES) {
          send(413, { approved: false });
          request.destroy();
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        send(400, { approved: false });
        return;
      }
      if (!body || typeof body.kind !== "string" ||
          !body.details || typeof body.details !== "object" || Array.isArray(body.details)) {
        send(400, { approved: false });
        return;
      }
      send(200, { approved: await approve(body.kind, body.details) });
    } catch (error) {
      process.stderr.write(`[mcpee] MCP approval request failed: ${error.message}\n`);
      if (!response.headersSent) send(503, { approved: false,
        error: error.code === "approval-no-decision" ? error.code : "approval-channel-failed",
        message: redact(error.message).slice(0, 1000) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        token,
        url: `http://127.0.0.1:${address.port}/approve`,
        close() {
          server.close();
          server.closeAllConnections?.();
        },
      });
    });
  });
}

function extractResult(stdout, marker) {
  const line = stdout.split(/\r?\n/).findLast((entry) => entry.startsWith(marker));
  if (!line) return null;
  try {
    const result = JSON.parse(line.slice(marker.length));
    return typeof result.content === "string" ? result.content : null;
  } catch {
    return null;
  }
}

function runCopilotCli({
  projectRoot,
  packageRoot,
  task,
  approve,
  spawnProcess = spawn,
  signal,
  traceId,
  parentEventId,
  onProgress,
  onStarted,
  feature,
  through,
  resumeSessionId,
  contextMode = "grounded",
}) {
  if (!["grounded", "packed"].includes(contextMode)) {
    throw new Error("contextMode must be 'grounded' or 'packed'.");
  }
  const cliEntrypoint = path.join(packageRoot, "packages", "cli", "bin", "mcpee.js");
  const marker = `__MCPEE_CHAT_RESULT_${crypto.randomBytes(16).toString("hex")}__`;
  const effectiveTraceId = traceId || crypto.randomUUID();
  let child;
  let cancellation;
  let cancellationTimer;
  let broker;
  let progressFailure;

  return (async () => {
    broker = await createApprovalBroker(approve);
    const environment = {
      ...process.env,
      MCPEE_APPROVAL_BROKER_URL: broker.url,
      MCPEE_APPROVAL_BROKER_TOKEN: broker.token,
      MCPEE_CHAT_RESULT_MARKER: marker,
      MCPEE_MCP_TASK_AUTHORIZED: "1",
        MCPEE_MCP_ORIGINAL_TASK_SHA256: crypto.createHash("sha256").update(task).digest("hex"),
      MCPEE_TRACE_ID: effectiveTraceId,
      MCPEE_PARENT_EVENT_ID: parentEventId,
    };
    child = spawnProcess(process.execPath, [
      cliEntrypoint,
      "run",
      "--project", projectRoot,
      "--task", task,
      ...(through ? ["--feature", feature, "--through", through] : []),
      ...(resumeSessionId ? ["--resume-session", resumeSessionId] : []),
      ...(contextMode === "packed" ? ["--pack-context"] : []),
      "--chat-json",
    ], {
      cwd: projectRoot,
      env: environment,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    child.on("message", (message) => {
      if (message?.type !== "mcpee-authoring-progress") return;
      const progress = runProgressSchema.safeParse({
        stage: message.stage, status: message.status, attempt: message.attempt,
        updated_at: new Date().toISOString(), trace_id: effectiveTraceId,
        ...(typeof message.tool === "string" ? { tool: message.tool } : {}),
        ...(typeof message.approval_kind === "string" ? { approval_kind: message.approval_kind } : {}),
        ...(message.stage === "brownfield" ? {
          completed: message.completed, total: message.total, scope: message.scope,
          failed: message.failed, active: message.active, pending: message.pending,
          concurrency: message.concurrency,
          elapsed_ms: message.elapsed_ms, last_activity_at: message.last_activity_at,
        } : {}),
      });
      if (!progress.success) return;
      try {
        onProgress?.(progress.data);
      } catch (error) {
        progressFailure = error;
        child.kill();
      }
    });
    const output = await new Promise((resolve, reject) => {
      const stdout = [];
      const stderr = [];
      let bytes = 0;
      const collect = (stream, target) => stream.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_PROCESS_OUTPUT_BYTES) {
          child.kill();
          reject(new Error("MCPEE CLI output exceeded the 4 MiB safety limit."));
          return;
        }
        target.push(chunk);
      });
      collect(child.stdout, stdout);
      collect(child.stderr, stderr);
      child.once("error", reject);
      child.once("close", (code, childSignal) => progressFailure ? reject(progressFailure) : resolve({
        code,
        signal: childSignal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }));
      try {
        onStarted?.(child.pid || null);
      } catch (error) {
        child.kill();
        reject(error);
        return;
      }
      if (signal) {
        cancellation = () => {
          if (typeof child.send !== "function" || !child.connected) {
            child.kill();
            return;
          }
          cancellationTimer = setTimeout(() => child.kill(), 60_000);
          child.send({ type: "mcpee.cancel" }, (error) => {
            if (error) {
              process.stderr.write(`[mcpee] Could not request graceful cancellation: ${error.message}\n`);
              child.kill();
            }
          });
        };
        if (signal.aborted) cancellation();
        else signal.addEventListener("abort", cancellation, { once: true });
      }
    });
    if (signal?.aborted) {
      return { isError: true, text: "MCPEE execution was cancelled." };
    }
    const content = extractResult(output.stdout, marker);
    if (content !== null) {
      return {
        isError: output.code !== 0,
        text: output.code === 0
          ? content
          : `${content}\n\nMCPEE returned exit code ${output.code}; the task is not complete.${output.stderr.trim() ? `\n\n${redact(output.stderr.trim().slice(-6000))}` : ""}`,
      };
    }
    const diagnostic = output.stderr.trim() || output.stdout.trim() ||
      `MCPEE CLI exited with code ${output.code ?? "unknown"}${output.signal ? ` (${output.signal})` : ""}.`;
    return {
      isError: true,
      text: `MCPEE could not complete the request:\n\n${redact(diagnostic.slice(-6000))}`,
    };
  })().finally(() => {
    clearTimeout(cancellationTimer);
    if (signal && cancellation) signal.removeEventListener("abort", cancellation);
    broker?.close();
  });
}

function createRunToolHandler(options) {
  const projectRoot = path.resolve(options.projectRoot);
  const packageRoot = path.resolve(options.packageRoot);
  const spawnProcess = options.spawnProcess || spawn;
  const runs = new Map();
  const approvalHostGraceMs = options.approvalHostGraceMs ?? 60_000;
  const pollWindowMs = options.pollWindowMs ?? 20_000;

  const execute = async ({ task, feature, through, resume_session_id, context_mode }, extra = {}) => {
    if (!fsExists(path.join(projectRoot, ".mcpee", "state", "project.json"))) {
      return {
        isError: true,
        content: [{ type: "text", text: "This workspace is not initialized with MCPEE. Run `mcpee init` and retry." }],
      };
    }
    const traceId = runs.get(extra.runId)?.state.trace_id || crypto.randomUUID();
    const startedAt = Date.now();
    const startedEvent = recordEvent(projectRoot, {
      source: "mcpee-mcp-server",
      event_name: "mcp.tool.started",
      trace_id: traceId,
      attributes: { tool_name: "mcpee_run", run_id: extra.runId || null,
        context_mode: context_mode || "grounded" },
      payload: { task },
    });
    let outcome;
    const signal = extra.signal;
    const approve = async (kind, details) => {
      signal?.throwIfAborted();
      if (kind === "project-data-transfer" || (kind === "maintenance" && details.action === "sync")) {
        recordEvent(projectRoot, {
          source: "mcpee-mcp-server",
          event_name: "mcp.internal.authorization",
          trace_id: traceId,
          parent_id: startedEvent.event_id,
          attributes: {
            decision: "allow", kind, action: details.action || null,
            reason: "Internal continuation of the requested MCPEE task; nested risky actions remain gated.",
          },
        });
        return true;
      }
      const approvalId = crypto.randomUUID();
      const update = status => {
        const run = runs.get(extra.runId);
        if (!run) return;
        run.state.progress = {
          stage: "approval", status, attempt: 1, approval_kind: kind,
          approval_id: approvalId,
          ...(typeof details.tool === "string" ? { tool: details.tool.slice(0, 200) } : {}),
          updated_at: new Date().toISOString(), trace_id: traceId,
        };
        run.progress = run.state.progress;
        run.state.updated_at = Date.now();
        writeRunState(projectRoot, run.state);
      };
      const started = Date.now();
      update("waiting-approval");
      const run = runs.get(extra.runId);
      let settle;
      if (run) run.approvalPending = new Promise(resolve => { settle = resolve; });
      try {
        const hostCall = run ? await waitForOpenCall(run, signal, approvalHostGraceMs) : null;
        signal?.throwIfAborted();
        recordEvent(projectRoot, { event_name: "mcp.approval.requested", trace_id: traceId,
          attributes: { approval_id: approvalId, kind, timeout_ms: 600_000,
            host_tool_call_open: Boolean(hostCall) } });
        if (run && !hostCall) {
          throw new Error("No MCPEE tool call was open to display the approval. No approval was granted; retrieve the run status and inspect the failure.");
        }
        const granted = await (options.approve
          ? options.approve(kind, details)
          : requestApprovalFromMcp(options.mcpServer, kind, details, signal, hostCall?.requestId));
        update(granted ? "approval-approved" : "approval-denied");
        recordEvent(projectRoot, { event_name: "mcp.approval.completed", trace_id: traceId,
          attributes: { approval_id: approvalId, kind, decision: granted ? "approved" : "denied",
            duration_ms: Date.now() - started } });
        return granted;
      } catch (error) {
        const noDecision = error.code === "approval-no-decision";
        update(noDecision ? "approval-no-decision" : "approval-error");
        recordEvent(projectRoot, { event_name: noDecision ? "mcp.approval.no_decision" : "mcp.approval.failed", trace_id: traceId,
          attributes: { approval_id: approvalId, kind, duration_ms: Date.now() - started,
            error: redact(error.message) } });
        throw error;
      } finally {
        if (run) run.approvalPending = null;
        settle?.();
      }
    };
    try {
      outcome = await runCopilotCli({
        projectRoot,
        packageRoot,
        task,
        feature,
        through,
        resumeSessionId: resume_session_id,
        contextMode: context_mode,
        approve,
        spawnProcess,
        signal,
        traceId,
        parentEventId: startedEvent.event_id,
        onStarted: (pid) => {
          const run = runs.get(extra.runId);
          if (run) {
            run.state.child_pid = pid;
            run.state.updated_at = Date.now();
            writeRunState(projectRoot, run.state);
          }
        },
        onProgress: (progress) => {
          const run = runs.get(extra.runId);
          if (run) {
            run.progress = { ...progress, trace_id: traceId };
            run.state.progress = run.progress;
            run.state.updated_at = Date.now();
            writeRunState(projectRoot, run.state);
          }
        },
      });
      recordEvent(projectRoot, {
        source: "mcpee-mcp-server",
        event_name: "mcp.tool.completed",
        trace_id: traceId,
        parent_id: startedEvent.event_id,
        attributes: {
          tool_name: "mcpee_run",
          outcome: outcome.isError ? "failure" : "success",
          duration_ms: Math.max(0, Date.now() - startedAt),
        },
      });
    } catch (error) {
      recordEvent(projectRoot, {
        source: "mcpee-mcp-server",
        event_name: "mcp.tool.completed",
        trace_id: traceId,
        parent_id: startedEvent.event_id,
        attributes: {
          tool_name: "mcpee_run",
          outcome: "failure",
          duration_ms: Math.max(0, Date.now() - startedAt),
          error: error.message,
        },
      });
      throw error;
    }
    return {
      isError: outcome.isError,
      content: [{ type: "text", text: outcome.text }],
    };
  };

  return async ({ task, feature, through, resume_session_id, context_mode, run_id: runId, cancel = false }, extra = {}) => {
    if (resume_session_id) {
      try {
        if (!task || runId || feature || through || context_mode !== undefined || cancel) {
          throw new Error("Resume requires the exact original task and resume_session_id only; it cannot start a lifecycle or retrieve/cancel another run.");
        }
        const { record } = require("../../execution-engine/src/recoverable-sessions").readSession(projectRoot, resume_session_id);
        if (!["interrupted", "running", "resuming"].includes(record.status)) {
          throw new Error(`SDK session cannot resume from status '${record.status}'.`);
        }
        if (record.owner_pid) {
          try {
            process.kill(record.owner_pid, 0);
            throw new Error("The recorded SDK session owner may still be running; resume is blocked.");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
        const taskSha = crypto.createHash("sha256").update(task).digest("hex");
        const recovery = require("../../execution-engine/src/recoverable-sessions");
        if (record.task_sha256 !== taskSha &&
            record.origin_task_sha256 !== taskSha &&
            !recovery.matchesLegacyOriginTask(projectRoot, record, taskSha)) {
          throw new Error("Resume requires the exact original task, not a new instruction to resume. No execution was started.");
        }
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: `MCPEE resume preflight failed: ${redact(error.message)}` }] };
      }
    }
    if (Boolean(feature) !== Boolean(through) || through && (!task || runId ||
        !["tasks", "verification"].includes(through) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(feature))) {
      return { isError: true, content: [{ type: "text", text: "Lifecycle execution requires task, feature slug and through=tasks|verification together; status requests cannot start a lifecycle. For specification authoring or clarification, pass task only, without feature/through. Record owner answers with mcpee_specs_decide; clarification does not require tasks or verification." }] };
    }
    if ((task && runId) || (!task && !runId) || (cancel && !runId)) {
      return { isError: true, content: [{ type: "text", text: "Provide either task to start a run or run_id to retrieve it; cancellation requires run_id." }] };
    }
    if (runId && context_mode !== undefined) {
      return { isError: true, content: [{ type: "text", text: "context_mode applies only when starting a new task." }] };
    }
    const retrieving = Boolean(runId);
    let run;
    if (runId) {
      run = runs.get(runId);
      if (!run) {
        const state = readRunState(projectRoot, runId);
        if (state) return persistedRunResult(state, cancel);
        return { isError: true, content: [{ type: "text", text: "Unknown MCPEE run_id. The server may have restarted; do not silently rerun the task." }] };
      }
    } else {
      if (!fsExists(path.join(projectRoot, ".mcpee", "state", "project.json"))) {
        return { isError: true, content: [{ type: "text", text: "This workspace is not initialized with MCPEE. Run `mcpee init` and retry." }] };
      }
      const active = [...runs].find(([, entry]) => !entry.result);
      if (active) {
        const progress = active[1].state.progress;
        return { isError: true, content: [{ type: "text", text: `An MCPEE run is already active (${active[0]}, trace ${active[1].state.trace_id}). Its last recorded progress is ${progress ? `${progress.stage}/${progress.status} at ${progress.updated_at}` : "not yet available"}. Call mcpee_run_status with that run_id rather than starting duplicate work.` }] };
      }
      const admission = admitRun(projectRoot, task);
      if (admission.blocked) return { isError: true, content: [{ type: "text", text: admission.blocked }] };
      for (const [id, entry] of runs) {
        if (entry.result) runs.delete(id);
      }
      const state = admission.state;
      runId = state.run_id;
      run = { controller: new AbortController(), result: null, startedAt: state.started_at, progress: null, state };
      runs.set(runId, run);
      run.promise = execute({ task, feature, through, resume_session_id, context_mode }, {
        ...extra,
        signal: run.controller.signal,
        runId,
      }).then((result) => {
        return result;
      }, (error) => {
        const result = {
          isError: true,
          content: [{ type: "text", text: `MCPEE execution failed: ${error.message}` }],
        };
        return result;
      }).then((result) => {
        run.state.result = redact(result);
        run.state.status = run.controller.signal.aborted ? "cancelled" : result.isError ? "failed" : "completed";
        run.state.updated_at = Date.now();
        try {
          writeRunState(projectRoot, run.state);
        } catch (error) {
          run.result = { isError: true, content: [{ type: "text", text:
            `MCPEE finished execution but could not persist its terminal state: ${redact(error.message)}. Do not report durable completion; inspect local run reports and repair the state directory before starting more work.` }] };
          recordEvent(projectRoot, { source: "mcpee-mcp-server", event_name: "mcp.run.persistence.failed",
            trace_id: run.state.trace_id, attributes: { run_id: runId, error: error.message } });
          return run.result;
        }
        run.result = run.state.result;
        return run.result;
      });
    }
    if (run.result) return retrieving ? runStatusResult(run.state, run.result) : run.result;
    if (cancel) {
      run.state.status = "cancelling";
      run.state.updated_at = Date.now();
      writeRunState(projectRoot, run.state);
      run.controller.abort(new Error("MCPEE run cancelled by the host."));
    }
    let timer;
    let finished = false;
    const call = { requestId: extra.requestId };
    run.openCalls ??= new Set();
    run.openCalls.add(call);
    run.callWaiters?.splice(0).forEach(resolve => resolve(call));
    const onAbort = () => run.controller.abort(extra.signal.reason);
    if (extra.signal?.aborted) onAbort();
    else extra.signal?.addEventListener("abort", onAbort, { once: true });
    const sleep = ms => new Promise(resolve => { timer = setTimeout(resolve, ms); });
    const heartbeat = async () => {
      // Keep the host call open during approval; the host still controls presentation.
      while (!finished) {
        await sleep(pollWindowMs);
        if (!run.approvalPending) break;
        await Promise.race([run.approvalPending, run.promise]);
      }
      const waiting = run.state.progress?.status === "waiting-approval";
      return {
        isError: false,
        content: [{
          type: "text",
          text: JSON.stringify({
            status: cancel ? "cancelling" : "running",
            run_id: runId,
            elapsed_ms: Math.max(0, Date.now() - run.startedAt),
            progress: run.state.progress,
            poll_after_ms: waiting ? 0 : 20_000,
            next_action: waiting
              ? "An approval is pending. Call mcpee_run_status with this same run_id now; MCPEE shows the approval in chat while that call is open. Do not restart the task."
              : "Wait poll_after_ms before retrieving mcpee_run_status with this same run_id. Running alone is not evidence of progress; inspect the reported phase and telemetry if unchanged. Do not restart the task or report completion without a final result.",
          }),
        }],
      };
    };
    try {
      const result = await Promise.race([run.promise, heartbeat()]);
      return retrieving && run.result ? runStatusResult(run.state, result) : result;
    } finally {
      finished = true;
      clearTimeout(timer);
      run.openCalls.delete(call);
      extra.signal?.removeEventListener("abort", onAbort);
    }
  };
}

function waitForOpenCall(run, signal, graceMs) {
  const open = run.openCalls?.values().next().value;
  if (open) return Promise.resolve(open);
  return new Promise(resolve => {
    let timer;
    const done = value => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const index = run.callWaiters?.indexOf(done) ?? -1;
      if (index >= 0) run.callWaiters.splice(index, 1);
      resolve(value);
    };
    const onAbort = () => done(null);
    run.callWaiters ??= [];
    run.callWaiters.push(done);
    timer = setTimeout(() => done(null), graceMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function fsExists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

function createMcpServer(options) {
  const packageJson = require(path.join(path.resolve(options.packageRoot), "package.json"));
  const server = new McpServer({
    name: "mcpee",
    version: packageJson.version,
  });
  const runHandler = createRunToolHandler({
    projectRoot: options.projectRoot,
    packageRoot: options.packageRoot,
    mcpServer: server,
    spawnProcess: options.spawnProcess,
  });
  server.registerTool("mcpee_repository_status", {
    title: "Inspect local Git status without running Copilot",
    description: "Use first for Git hygiene, local branch comparison, tracked deletions, or untracked inventory. Returns one bounded result from local Git, no model, specification, approval, remote access, or mutation. Cached upstream is not live GitHub status. Reporting or proposing changes from this inventory does not require starting mcpee_run.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (_input, extra = {}) => {
    try {
      const result = await require("../../core/src/repository-status").inspectRepository(options.projectRoot, { signal: extra.signal });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(`Local Git inspection failed: ${error.message}`) }] };
    }
  });
  server.registerTool("mcpee_specs_status", {
    title: "Inspect specification approval and lifecycle",
    description: "Read current canonical specifications, per-case P/R/A/ESPEC identities, exact case digests, approval digests and transition evidence. Pass slug to inspect one feature without scanning the entire project. Present the user with links to the current specification, plan and tasks when present, their actual approval states, and a plain-language next action based on next. Explain successor_of and pending_successor when relevant; similar case names do not prove supersession. Do not invent approvals or ask again when an explicit approval has already been recorded. No model or project mutation. Unnumbered existing cases can be registered with mcpee_specs_register_proposals. Use before explicit review, approval or publication. For blocking source drift, inspect mcpee_specs_drift_preview; never imply syncing alone reviews drift.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const lifecycle = require("../../spec-engine/src/lifecycle");
      const result = input.slug ? [lifecycle.singleFeatureStatus(options.projectRoot, input.slug)] : lifecycle.listFeatures(options.projectRoot);
      return { content: [{ type: "text", text: JSON.stringify(result) }, {
        type: "text", text: require("../../spec-engine/src/status-presentation").formatStatus(options.projectRoot, result),
      }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_refresh_navigation", {
    title: "Refresh the specification overview",
    description: "Refresh the generated project documentation overview when the user asks to update it or after loading a new MCPEE version. Groups related versions, shows the current plan, tasks and next actions, and preserves owner-edited documentation. It does not move, edit, approve or delete specifications or cases, and it does not start a model. Active project runs block the refresh.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, () => {
    try {
      const result = require("../../spec-engine/src/lifecycle").refreshUserNavigation(options.projectRoot);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_archive_preview", {
    title: "Inspect a predecessor archive",
    description: "Preview a reversible archive of an unimplemented predecessor after its linked successor is approved. Show the affected files and interrupted-session impact. Archiving does not approve tasks, implement anything or formally supersede requirements. Use only for an explicitly requested migration.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      successor: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/archive").previewArchive(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_archive_confirm", {
    title: "Archive an approved predecessor",
    description: "Only when the owner explicitly requests this migration, archive the exact preview using its confirm_sha256. Preserve original bytes and approvals, block affected interrupted sessions until restoration, and keep the successor unchanged. Archival is not formal supersession.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      successor: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, input => {
    try {
      const { confirm_sha256, ...selection } = input;
      const result = require("../../spec-engine/src/archive").archivePredecessor(options.projectRoot,
        { ...selection, confirmSha256: confirm_sha256 });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_archive_restore", {
    title: "Restore an archived predecessor",
    description: "Only when explicitly requested, verify and restore an archived predecessor and its original files to their original paths. Existing destination conflicts stop restoration; no approval or implementation is granted. Also recovers an interrupted archive when its recorded files are intact.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/archive").restoreArchive(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_drift_preview", {
    title: "Inspect an out-of-scope source change",
    description: "Preview the current and recorded source hashes, recorded coverage and review digest before or after specification approval. Only entirely out-of-scope sources without use-case citations qualify. This does not record a review or approve the specification.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      source_path: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/source-drift-review")
        .previewSourceDrift(options.projectRoot, input.slug, input.source_path)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_drift_review", {
    title: "Record an explicit human source-drift review",
    description: "Use ONLY when the named human explicitly confirms reviewing the changed source and its recorded out-of-scope classification and authorizes continuation with the current specification unchanged. Available before or after specification approval; it does not grant that approval. Do not infer this from a request to implement or a model assessment. Bind the exact digest from mcpee_specs_drift_preview. This is not specification, product or deployment approval.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), source_path: z.string().min(1),
      reviewer: z.string().trim().min(1).max(160), findings: z.string().trim().min(8).max(4000),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/source-drift-review")
        .recordSourceDriftReview(options.projectRoot, { slug: input.slug, sourcePath: input.source_path,
          reviewer: input.reviewer, findings: input.findings, confirmSha256: input.confirm_sha256 })) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_manual_preview", {
    title: "Inspect evidence for a manual check",
    description: "Preview the exact canonical manual check and all planned evidence file hashes before a human reviews them. This does not record a review or approve anything.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      id: z.string().regex(/^CHECK-\d{3}$/) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/manual-review")
        .previewManualReview(options.projectRoot, input.slug, input.id)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_manual_review", {
    title: "Record an explicit human manual review",
    description: "Use ONLY after the named human explicitly confirms they completed this exact check and provides their outcome and findings. Never infer a review from implementation, an automated command, a request to proceed, or an AI assessment. Obtain the current review_sha256 using mcpee_specs_manual_preview and bind the human findings to it. A failed review remains pending. This records a review, not product acceptance or deployment approval.",
    inputSchema: { slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      id: z.string().regex(/^CHECK-\d{3}$/), reviewer: z.string().trim().min(1).max(160),
      outcome: z.enum(["passed", "failed"]), findings: z.string().trim().min(8).max(4000),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/manual-review")
        .recordManualReview(options.projectRoot, { slug: input.slug, id: input.id, reviewer: input.reviewer,
          outcome: input.outcome, findings: input.findings, confirmSha256: input.confirm_sha256 })) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  const reconciliationInput = {
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    id: z.string().regex(/^Q-\d+$/),
    case_id: z.string().regex(/^UC-\d+$/),
    field: z.enum(["preconditions", "main_flow", "alternatives", "postconditions", "rules"]),
    requirement: z.string().trim().min(8).max(4000),
  };
  const globalReconciliationInput = {
    scope_additions: z.array(z.string().trim().min(8).max(4000)).max(100).optional(),
    non_goal_replacements: z.array(z.object({
      from: z.string().trim().min(8).max(4000), to: z.string().trim().min(8).max(4000),
    }).strict()).max(100).optional(),
  };
  const supersessionInput = {
    previous: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    successor: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    previous_case_id: z.string().regex(/^UC-\d{3}$/).optional(),
    successor_case_id: z.string().regex(/^UC-\d{3}$/).optional(),
    reviewer: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(8).max(4000),
  };
  server.registerTool("mcpee_specs_supersession_preview", {
    title: "Preview a specification supersession",
    description: "Preview an explicit replacement between approved, verified published cases. Specify case IDs for multi-case features. Show the full preview, including affected dependencies, to the human. This does not change authority.",
    inputSchema: supersessionInput,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { previous_case_id, successor_case_id, ...selection } = input;
      return { content: [{ type: "text", text: JSON.stringify(
        require("../../spec-engine/src/supersession").previewSupersession(options.projectRoot,
          { ...selection, previousCaseId: previous_case_id, successorCaseId: successor_case_id })) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_supersession_confirm", {
    title: "Confirm a specification supersession",
    description: "Use ONLY after the named human explicitly confirms the exact supersession preview. Pass the same inputs and confirm_sha256. Autopilot or a general request to reconcile is not confirmation. The previous case becomes historical, while the verified successor remains authoritative; this grants no approval.",
    inputSchema: { ...supersessionInput, confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { confirm_sha256, previous_case_id, successor_case_id, ...selection } = input;
      return { content: [{ type: "text", text: JSON.stringify(
        require("../../spec-engine/src/supersession").confirmSupersession(options.projectRoot,
          { ...selection, previousCaseId: previous_case_id, successorCaseId: successor_case_id,
            confirmSha256: confirm_sha256 })) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  const coverageInput = {
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    decision_id: z.string().regex(/^Q-\d+$/),
    sections: z.array(z.object({ path: z.string().min(1), line: z.number().int().positive(),
      status: z.enum(["covered", "out-of-scope", "deferred"]),
      use_cases: z.array(z.string().regex(/^UC-\d{3}$/)).max(100),
      reason: z.string().trim().min(8).max(4000) }).strict()).min(1).max(30),
    evidence: z.array(z.object({ case_id: z.string().regex(/^UC-\d{3}$/),
      path: z.string().min(1), line: z.number().int().positive(),
      quote: z.string().trim().min(8).max(4000) }).strict()).max(30).optional(),
  };
  server.registerTool("mcpee_specs_coverage_preview", {
    title: "Preview a source coverage correction",
    description: "For an already reconciled product decision in a proposed or reviewed specification, preview exact corrections to existing source coverage sections and any exact supporting source quotations. This does not change requirements or grant approval. Covered sections require source evidence in the mapped case. Show the complete preview and require explicit human confirmation before applying it.",
    inputSchema: coverageInput,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { decision_id, ...selection } = input;
      const result = require("../../spec-engine/src/coverage-revision").previewCoverageRevision(options.projectRoot,
        { ...selection, decisionId: decision_id });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_coverage_confirm", {
    title: "Apply an explicitly confirmed coverage correction",
    description: "Only after the human explicitly confirms the exact coverage preview, submit the identical input and preview digest. This revises the proposal, preserves the decision register, invalidates stale reviews and grants no specification approval or implementation authorization.",
    inputSchema: { ...coverageInput, confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    try {
      const { decision_id, confirm_sha256, ...selection } = input;
      const result = await require("../../spec-engine/src/coverage-revision").confirmCoverageRevision(options.projectRoot,
        { ...selection, decisionId: decision_id, confirmSha256: confirm_sha256 });
      return { content: [{ type: "text", text: JSON.stringify({
        path: result.path, lifecycle: result.lifecycle, revision: result.revision, changedPaths: result.changedPaths,
      }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_reconcile_preview", {
    title: "Preview a decision reconciliation",
    description: "Preview one exact requirement for a resolved decision and use case. For a product-scoped decision, optionally include exact scope additions and existing non-goal replacements; show all changes to the human and require explicit confirmation. Delegation for a case does not authorize global scope changes. No specification is changed or approved by preview.",
    inputSchema: { ...reconciliationInput, ...globalReconciliationInput },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { previewExplicitReconciliation } = require("../../spec-engine/src/decision-reconciliation");
      const preview = previewExplicitReconciliation(options.projectRoot, {
        slug: input.slug, id: input.id, caseId: input.case_id, field: input.field, requirement: input.requirement,
        scopeAdditions: input.scope_additions, nonGoalReplacements: input.non_goal_replacements,
      });
      return { content: [{ type: "text", text: JSON.stringify(preview) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_reconcile_confirm", {
    title: "Apply an explicitly confirmed decision reconciliation",
    description: "Use ONLY after the human explicitly confirms the exact preview in chat. Pass the identical inputs and confirm_sha256 from mcpee_specs_reconcile_preview; do not infer confirmation from a request to prepare, reconcile, or proceed. Changed artifacts or inputs require a new preview and confirmation. This may invalidate review evidence; it does not approve any specification, authorize implementation, or require an MCP approval form.",
    inputSchema: { ...reconciliationInput, ...globalReconciliationInput, confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    try {
      const { confirmExplicitReconciliation } = require("../../spec-engine/src/decision-reconciliation");
      const result = await confirmExplicitReconciliation(options.projectRoot, {
        slug: input.slug, id: input.id, caseId: input.case_id, field: input.field,
        requirement: input.requirement, scopeAdditions: input.scope_additions,
        nonGoalReplacements: input.non_goal_replacements, confirmSha256: input.confirm_sha256,
      });
      return { content: [{ type: "text", text: JSON.stringify({
        path: result.path, lifecycle: result.lifecycle, revision: result.revision, changedPaths: result.changedPaths,
      }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_reconcile_delegate", {
    title: "Record a bounded reconciliation delegation",
    description: "Use ONLY when the human explicitly delegates reconciliation of these exact resolved decision/use-case pairs to the agent. Record the accountable owner and their actual instruction; never infer delegation from Autopilot, a request to preview, or permission to review. Scope is limited to these answers as they currently stand; it grants no review, specification approval, implementation, publication or other permission. Inspect decisions and case IDs first. Returns evidence required for delegated application.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      selections: z.array(z.object({ id: z.string().regex(/^Q-\d+$/),
        case_id: z.string().regex(/^UC-\d+$/) }).strict()).min(1).max(100),
      reviewer: z.string().trim().min(1).max(160),
      instruction: z.string().trim().min(8).max(4000),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { delegateReconciliation } = require("../../spec-engine/src/decision-reconciliation");
      const result = delegateReconciliation(options.projectRoot, { slug: input.slug,
        selections: input.selections.map(item => ({ id: item.id, caseId: item.case_id })),
        reviewer: input.reviewer, instruction: input.instruction });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_reconcile_delegated", {
    title: "Apply a delegated decision reconciliation",
    description: "Use only with a previously recorded explicit human delegation covering this exact decision and case. Prepare the requirement faithfully from the existing answer, inspect mcpee_specs_reconcile_preview, and pass its digest with the recorded delegation ID and hash. MCPEE applies only this scoped revision, records delegated-agent provenance and invalidates stale reviews; it never records a human review or approves a specification. Stop for human input if the answer is ambiguous, scope is unclear, the decision changed or evidence is invalid.",
    inputSchema: { ...reconciliationInput, confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      delegation_id: z.string().uuid(), delegation_sha256: z.string().regex(/^[a-f0-9]{64}$/) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    try {
      const { applyDelegatedReconciliation } = require("../../spec-engine/src/decision-reconciliation");
      const result = await applyDelegatedReconciliation(options.projectRoot, {
        slug: input.slug, id: input.id, caseId: input.case_id, field: input.field,
        requirement: input.requirement, confirmSha256: input.confirm_sha256,
        delegationId: input.delegation_id, delegationSha256: input.delegation_sha256,
      });
      return { content: [{ type: "text", text: JSON.stringify({
        path: result.path, lifecycle: result.lifecycle, revision: result.revision, changedPaths: result.changedPaths,
        authorization: "delegated-agent",
      }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_decide", {
    title: "Record, defer or resolve an owner specification decision",
    description: "Use the user's explicit answer for the exact question in the selected feature's decisions.md. Never infer answers, copy Q IDs between revisions, or mark 'still pending' as resolved. Inspect existing decisions first: do not re-record an already deferred answer unless the owner explicitly changes it. Identical pending/deferred submissions are no-ops. Use resolution=deferred when the owner explicitly places the requirement in a later phase; deferred decisions remain visible and unresolved but do not block approval of the current phase. Use resolution=pending when the requirement is still in scope and awaiting an answer; it blocks approval. resolved means the owner settled the current decision. No model, brownfield batch, CodeGraph, Git, task/verification phase or specification approval is required. Later settlement of pending or deferred answers retains their history. This tool records decisions only; it does not rewrite requirements or resolve deferred source coverage.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      id: z.string().regex(/^Q-\d+$/),
      answer: z.string().trim().min(8).max(4000),
      reviewer: z.string().trim().min(1).max(160),
      resolution: z.enum(["resolved", "pending", "deferred"]),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/lifecycle").resolveDecision(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_create_successor", {
    title: "Create a proposed successor to an approved specification",
    description: "Use only for an explicitly stated owner question and answer that change an approved specification. Inspect the predecessor status and provide its exact current specification digest. MCPEE preserves the approved predecessor, records the new decision durably, blocks further predecessor execution and creates a separate unapproved proposal. Reconcile the decision and review the successor; this operation grants no approval or implementation. On interruption, retry with identical inputs.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      successor: z.string().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      scope: z.string().optional(),
      question: z.string().trim().min(8).max(4000),
      answer: z.string().trim().min(8).max(4000),
      reviewer: z.string().trim().min(1).max(160),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { confirm_sha256, ...selection } = input;
      const result = require("../../spec-engine/src/successor").createSuccessor(options.projectRoot,
        { ...selection, confirmSha256: confirm_sha256 });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_add_decision", {
    title: "Record a new owner specification decision",
    description: "Use when the owner raises a genuinely new product or use-case decision that has no existing Q-ID in a proposed or reviewed feature. Assigns the next ID without reusing history. Record only the owner's explicit answer; this does not revise requirements, approve a specification or authorize implementation. Approved bundles are rejected without changes; preserve them and use a proposed successor.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      scope: z.string().trim().min(1).max(120).optional(),
      question: z.string().trim().min(8).max(4000),
      answer: z.string().trim().min(8).max(4000),
      reviewer: z.string().trim().min(1).max(160),
      resolution: z.enum(["resolved", "pending", "deferred"]).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/lifecycle").addDecision(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_revise_decision", {
    title: "Revise a resolved owner decision while retaining its history",
    description: "Use only for an explicit owner correction or clarification to a previously resolved answer. First inspect mcpee_specs_status and bind confirm_sha256 to the exact current specification digest. MCPEE appends the previous answer to that decision's history, records the new answer and reviewer, and invalidates digest-bound reviews; it does not revise requirements, approve the specification or authorize implementation.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      id: z.string().regex(/^Q-\d+$/),
      answer: z.string().trim().min(8).max(4000),
      reviewer: z.string().trim().min(1).max(160),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { confirm_sha256, ...decision } = input;
      const result = require("../../spec-engine/src/lifecycle").reviseDecision(options.projectRoot, {
        ...decision, confirmSha256: confirm_sha256,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_revise_decisions", {
    title: "Revise several resolved decisions in one specification",
    description: "Use only for explicit owner corrections to the listed resolved answers in this one feature. Inspect each question and the current digest with mcpee_specs_status first. All IDs and answers are validated before any change, prior answers are preserved, and automatic validation runs once for the batch. This does not approve the specification or authorize implementation.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      revisions: z.array(z.object({ id: z.string().regex(/^Q-\d+$/),
        answer: z.string().trim().min(8).max(4000) })).min(1).max(100),
      reviewer: z.string().trim().min(1).max(160),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const { confirm_sha256, ...batch } = input;
      const result = require("../../spec-engine/src/lifecycle").reviseDecisions(options.projectRoot, {
        ...batch, confirmSha256: confirm_sha256,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_register_proposals", {
    title: "Assign persistent numbers to existing proposals",
    description: "Assign stable, project-wide proposal numbers and move canonical case files into their current state within each feature bundle. Existing numbers are preserved. No model, human review, approval or implementation is performed.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, () => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/proposal-identities")
        .registerExistingProposals(options.projectRoot)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_review_proposals", {
    title: "Record selected proposal reviews",
    description: "Use ONLY when the named human explicitly confirms reviewing the selected P IDs. Read each ID and exact case sha256 from mcpee_specs_status first. This records only the selected reviews, produces corresponding R IDs and does not approve any requirement. Multiple explicit selections may be processed together.",
    inputSchema: {
      proposals: z.array(z.object({ id: z.string().regex(/^P\d+$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(5000),
      reviewer: z.string().trim().min(1).max(160),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/proposal-identities")
        .reviewProposals(options.projectRoot, input)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_approve_proposals", {
    title: "Approve selected reviewed proposals",
    description: "Use ONLY when the human explicitly approves the selected R IDs. Read each current ID and case sha256 from mcpee_specs_status first. Each selected case needs a current human review and its relevant decisions reconciled. This records A IDs, moves the selected case files to approved/, and stores immutable approval snapshots. It does not prepare an implementation workspace, implement the case, approve the whole feature, or publish a final specification; use mcpee_specs_publish_proposals separately when ready to prepare implementation.",
    inputSchema: {
      proposals: z.array(z.object({ id: z.string().regex(/^R\d+$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(5000),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/proposal-identities")
        .approveProposals(options.projectRoot, input)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_publish_proposals", {
    title: "Prepare selected approved proposals for implementation",
    description: "Prepare selected A IDs as independent implementation workspaces using their exact case sha256 from mcpee_specs_status. Preparation does not publish an ESPEC or make the proposal authoritative; successful implementation verification promotes it automatically. Prerequisites must already be prepared or be selected in the same batch. Unselected cases are not approved or implemented.",
    inputSchema: {
      proposals: z.array(z.object({ id: z.string().regex(/^A\d+$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(5000),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(require("../../spec-engine/src/atomic-publication")
        .publishProposals(options.projectRoot, input)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_review", {
    title: "Record explicitly selected human specification reviews",
    description: "Use ONLY when the named human explicitly confirms reviewing the selected specifications or use cases. Bind each feature's exact current digest from mcpee_specs_status. Include case_ids to review only those cases; omit it only when the human reviewed the whole feature. A review is not approval. Decisions may remain unreconciled and continue to block approval. Never infer review from validation, answering questions, generation or implementation.",
    inputSchema: {
      specifications: z.array(z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        case_ids: z.array(z.string().regex(/^UC-\d+$/)).min(1).optional() }).strict()).min(1).max(5000),
      reviewer: z.string().trim().min(1).max(160),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/lifecycle").reviewSpecifications(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_approve", {
    title: "Approve selected specifications by explicit user instruction",
    description: "Use ONLY when the user explicitly says to approve specifications, individually or as a batch. Generating tasks or requesting implementation is NOT approval. The explicit user order authorizes this local approval without per-proposal confirmations. Bind the exact current digests from mcpee_specs_status; record the accountable reviewer and user instruction. Records approval snapshots and state transitions, never approves deployment or product acceptance. Active project runs block relocation.",
    inputSchema: {
      specifications: z.array(z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(5000),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000).describe("The user's explicit approval instruction, not inferred intent."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/lifecycle").approveSpecifications(options.projectRoot, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_specs_approve_phase", {
    title: "Approve a reviewed plan or tasks",
    description: "Use ONLY when the owner explicitly approves the named plan or tasks. Read its exact current stage SHA-256 from mcpee_specs_status. Record the owner's instruction and reviewer; this approves only the selected phase, never implementation, deployment or another phase. Active project runs block approval.",
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      stage: z.enum(["plan", "tasks"]),
      confirm_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      reviewer: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(4000).describe("The owner's explicit approval instruction."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, input => {
    try {
      const result = require("../../spec-engine/src/lifecycle").approvePhase(options.projectRoot, {
        slug: input.slug, stage: input.stage, confirmSha256: input.confirm_sha256,
        reviewer: input.reviewer, reason: input.reason,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redact(error.message) }] };
    }
  });
  server.registerTool("mcpee_run", {
    title: "Run a project task with MCPEE",
    description: [
      "Use this tool when a project task needs delegated execution, without asking for a special chat participant. For local Git inventory and hygiene diagnosis, use mcpee_repository_status first and present its result directly; do not start an agent merely to reproduce the inventory.",
      "MCPEE performs local routing and grounding, then executes the task through the authenticated GitHub Copilot CLI agent runtime.",
      "By default, mcpee_run uses grounded local retrieval. Set context_mode to packed to package the router-selected local sources and skip the additional grounded search; context_mode defaults to grounded.",
      "Invoking this task tool authorizes its selected project context to the authenticated GitHub Copilot runtime and ordinary post-task local synchronization; MCPEE does not ask again for these internal steps.",
      "Nested destructive operations, dependency/tool installation, deployment, other external transfers and sensitive permissions retain their own explicit approval checks.",
      "Use mcpee_specs_review only when the human explicitly confirms reviewing the selected whole features or named cases. Never infer a review from machine validation or decision answers. Task generation and implementation require explicitly approved specifications: use mcpee_specs_approve only when the user explicitly orders approval, including batch approval.",
      "When the owner explicitly approves a plan or tasks, call mcpee_specs_approve_phase with its exact current phase digest before starting dependent work; a request to create tasks alone is not plan approval.",
      "If a canonical cycle stops for source drift, inspect mcpee_specs_status and mcpee_specs_drift_preview. For eligible out-of-scope sources, present the changed source and recorded scope to the human and offer to record their explicit review; never infer or fabricate their review. Other drift remains blocked.",
      "For resolved decisions use mcpee_specs_reconcile_preview. Apply only after explicit human confirmation via mcpee_specs_reconcile_confirm, or use mcpee_specs_reconcile_delegate and mcpee_specs_reconcile_delegated when the owner explicitly delegates the selected decision/case pairs. Autopilot alone is not delegation. Neither path approves the specification.",
      "Single-phase requests (specification, plan, tasks or clarification) use task only, naming the canonical feature in task, without feature/through. Never set through=tasks to generate only a plan; feature/through are reserved for an explicitly requested multi-phase lifecycle. For explicit owner answers use mcpee_specs_decide, keeping pending decisions open; use mcpee_specs_revise_decision only to correct an already resolved answer with the exact current specification digest. Brownfield discovery excludes generated specifications as input; it is not a clarification or revision command.",
      "This tool only starts a task. If the result is running, call the read-only mcpee_run_status tool with its run_id until the final result; do not start another task or ask the user to poll. Use mcpee_run_cancel to cancel a run.",
      "Return the tool's result to the user; do not make the same project changes again in this chat turn.",
      "To explicitly resume an interrupted SDK session, pass resume_session_id and the exact original task, without feature or through. This resumes directly through the host approval channel; never start a new agent to run a nested mcpee run --resume-session command. Scope, model and prompt guards remain enforced; no silent fresh-session fallback.",
    ].join(" "),
    inputSchema: {
      task: z.string().trim().min(1).max(8000).describe("Start a new task, preserving necessary constraints."),
      feature: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional().describe("Canonical feature slug; required with through."),
      through: z.enum(["tasks", "verification"]).optional().describe("Explicitly execute validated specification/plan/tasks phases through tasks or implementation checks. Requires feature. Stops on genuine decisions, drift or failures; never proves product acceptance."),
      resume_session_id: z.string().uuid().optional().describe("Explicitly resume this recorded interrupted SDK session with its exact original task. Mutually exclusive with feature/through. Does not replay completed work or bypass nested action approvals."),
      context_mode: z.enum(["grounded", "packed"]).optional().describe("Choose grounded retrieval (default) or package router-selected local sources without additional grounded search."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
  }, ({ task, feature, through, resume_session_id, context_mode }, extra = {}) =>
    runHandler({ task, feature, through, resume_session_id, context_mode }, extra));
  server.registerTool("mcpee_run_status", {
    title: "Check MCPEE run status",
    description: "Retrieve current progress or the persisted result of an existing MCPEE run by run_id, including after a server restart. A dead owner without a final result is interrupted, not successful; inspect its trace and saved authoring candidates instead of replaying the task. This only reads local run state; it does not start, retry, cancel, or modify the run. For a new requested task, call mcpee_run rather than treating an old result as a new attempt.",
    inputSchema: {
      run_id: z.string().uuid().describe("Existing MCPEE run identifier returned by mcpee_run."),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  }, ({ run_id: runId }, extra = {}) => runHandler({ run_id: runId }, extra));
  server.registerTool("mcpee_run_cancel", {
    title: "Cancel an MCPEE run",
    description: "Cancel an existing MCPEE run and its pending approvals. This stops work; it does not restart or modify the project.",
    inputSchema: {
      run_id: z.string().uuid().describe("Existing MCPEE run identifier returned by mcpee_run."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  }, ({ run_id: runId }, extra = {}) => runHandler({ run_id: runId, cancel: true }, extra));
  return server;
}

async function startMcpServer(options) {
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}

module.exports = {
  approvalMessage,
  createApprovalBroker,
  createMcpServer,
  createRunToolHandler,
  extractResult,
  requestApprovalFromMcp,
  runCopilotCli,
  startMcpServer,
};
