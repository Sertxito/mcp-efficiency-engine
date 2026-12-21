"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { redact, recordEvent, readEvents, observeLayer, withTelemetryContext, evaluateTelemetryIntegrity, pruneExpiredTelemetry } = require("../packages/core/src/telemetry");
const { buildOtlpTraceExport, writeLocalOtlpExport } = require("../packages/core/src/otel");

test("run telemetry summaries remain bounded and preserve failure evidence", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-run-telemetry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = "Reconcile a specification";
  const taskHash = require("node:crypto").createHash("sha256").update(task).digest("hex");
  const start = recordEvent(root, { event_name: "copilot.execution.started", session_id: "session", trace_id: "trace" });
  recordEvent(root, { event_name: "unrelated", trace_id: "other" });
  recordEvent(root, { event_name: "copilot.execution.completed", session_id: "session", trace_id: "trace",
    attributes: { task_sha256: taskHash, changed_paths: ["spec.md"], outcome: "failure" } });
  const file = path.join(root, ".mcpee/telemetry/events/copilot.jsonl");
  const filler = JSON.stringify({ ...start, event_id: "filler", session_id: null, trace_id: "other",
    payload: { text: "x".repeat(8192) } }) + "\n";
  const fd = fs.openSync(file, "a");
  try {
    for (let i = 0; i < 5000; i += 1) fs.writeSync(fd, filler);
  } finally {
    fs.closeSync(fd);
  }
  const modulePath = path.resolve(__dirname, "../packages/execution-engine/src/run-report.js");
  const script = `const {summarizeRunTelemetry}=require(${JSON.stringify(modulePath)});` +
    `const s=summarizeRunTelemetry(${JSON.stringify(root)},${JSON.stringify(task)},null,Date.parse(${JSON.stringify(start.timestamp)}));` +
    `console.log(JSON.stringify(s));`;
  const summary = JSON.parse(execFileSync(process.execPath, ["--max-old-space-size=32", "-e", script], { encoding: "utf8" }));
  assert.equal(summary.executionEvent.session_id, "session");
  assert.deepEqual(summary.executionEvent.attributes.changed_paths, ["spec.md"]);
  assert.equal(summary.traceEventCount, 2);
  assert.equal(summary.sessionEventCount, 2);
  assert.equal(summary.startedAt, start.timestamp);
  const { summarizeRunTelemetry } = require("../packages/execution-engine/src/run-report");
  assert.equal(summarizeRunTelemetry(root, "A different task", null, Date.now()).executionEvent, null);
  fs.appendFileSync(file, "{broken\n");
  assert.throws(() => summarizeRunTelemetry(root, task, null, Date.now()), /Invalid telemetry JSONL/);
});

test("telemetry reads and prunes incrementally across UTF-8 chunk boundaries without whole-file strings", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-streaming-telemetry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = recordEvent(root, { event_name: "streaming.current", payload: { text: "original" } });
  const file = path.join(root, ".mcpee/telemetry/events/copilot.jsonl");
  const expired = { ...current, event_id: "expired", timestamp: "2000-01-01T00:00:00.000Z" };
  const before = JSON.stringify({ ...current, payload: { text: "" } });
  const offset = Buffer.byteLength(before.slice(0, before.indexOf('"text":""') + 8));
  const value = "x".repeat(65535 - offset) + "\u00e1\ud83d\ude00" + "y".repeat(70000);
  const retained = { ...current, payload: { text: value } };
  fs.writeFileSync(file, `${JSON.stringify(retained)}\r\n\n${JSON.stringify(expired)}\r\n`);
  const originalRead = fs.readFileSync;
  const mockedRead = t.mock.method(fs, "readFileSync", function (filename, ...args) {
    assert.notEqual(filename, file, "Telemetry must not load the complete file into one string.");
    return originalRead.call(this, filename, ...args);
  });
  assert.equal(pruneExpiredTelemetry(root), 1);
  assert.deepEqual(readEvents(root), [retained]);
  assert.equal(evaluateTelemetryIntegrity(root).status, "passed");
  mockedRead.mock.restore();
  const valid = fs.readFileSync(file, "utf8");
  fs.appendFileSync(file, "{broken");
  assert.throws(() => pruneExpiredTelemetry(root), /Invalid telemetry JSONL.*:2:/);
  assert.equal(fs.readFileSync(file, "utf8"), valid + "{broken");
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith(".tmp")), false);
});

test("telemetry reads avoid rewriting the journal on every call while filtering expired events", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-telemetry-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const event = recordEvent(root, { event_name: "test.current" });
  const file = path.join(root, ".mcpee/telemetry/events/copilot.jsonl");
  fs.appendFileSync(file, `${JSON.stringify({ ...event, event_id: "old", timestamp: "2000-01-01T00:00:00.000Z" })}\n`);
  fs.writeFileSync(`${file}.last-pruned`, "current");
  const size = fs.statSync(file).size;
  assert.deepEqual(readEvents(root).map(item => item.event_id), [event.event_id]);
  assert.equal(fs.statSync(file).size, size);
  assert.equal(pruneExpiredTelemetry(root), 1);
});

test("telemetry retention batches writes and avoids temporary copies when nothing expires", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-telemetry-batch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = recordEvent(root, { event_name: "test.current" });
  const file = path.join(root, ".mcpee/telemetry/events/copilot.jsonl");
  const events = Array.from({ length: 4000 }, (_, index) => ({
    ...current, event_id: `current-${index}`, payload: { text: "retained" },
  }));
  fs.writeFileSync(file, `${JSON.stringify({ ...current, event_id: "expired", timestamp: "2000-01-01T00:00:00.000Z" })}\n${events.map(event => JSON.stringify(event)).join("\n")}\n`);
  const originalWrite = fs.writeFileSync;
  let writes = 0;
  const writeMock = t.mock.method(fs, "writeFileSync", function (fileOrFd, ...args) {
    if (typeof fileOrFd === "number") writes += 1;
    return originalWrite.call(this, fileOrFd, ...args);
  });
  assert.equal(pruneExpiredTelemetry(root), 1);
  writeMock.mock.restore();
  assert.ok(writes < 20, `Expected buffered retention writes, got ${writes}`);
  assert.deepEqual(readEvents(root), events);
  const originalOpen = fs.openSync;
  const openMock = t.mock.method(fs, "openSync", function (filename, ...args) {
    assert.ok(!String(filename).endsWith(".tmp"), "No temporary copy is needed when all events are retained.");
    return originalOpen.call(this, filename, ...args);
  });
  assert.equal(pruneExpiredTelemetry(root), 0);
  openMock.mock.restore();
});

test("concurrent processes recover an abandoned telemetry lock without losing events", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-telemetry-stale-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  recordEvent(root, { event_name: "test.initial" });
  const lock = path.join(root, ".mcpee/telemetry/events/copilot.jsonl.lock");
  fs.writeFileSync(lock, "2147483647\n");
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(lock, old, old);
  const { spawn } = require("node:child_process");
  const modulePath = path.resolve(__dirname, "../packages/core/src/telemetry.js");
  const run = name => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e",
      "require(process.argv[1]).recordEvent(process.argv[2], {event_name: process.argv[3]})",
      modulePath, root, name], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", data => { errors += data; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(errors)));
  });
  await Promise.all([run("test.one"), run("test.two")]);
  assert.deepEqual(readEvents(root).map(event => event.event_name).sort(), ["test.initial", "test.one", "test.two"]);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(`${lock}.recovery`), false);
});

test("old locks belonging to live processes are not stolen", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-telemetry-live-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  recordEvent(root, { event_name: "test.initial" });
  const lock = path.join(root, ".mcpee/telemetry/events/copilot.jsonl.lock");
  fs.writeFileSync(lock, `${process.pid}\n`);
  const old = new Date(Date.now() - 6 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(new Error("stop test"), { code: "EPERM" }); });
  const wait = t.mock.method(Atomics, "wait", () => { throw new Error("live lock retained"); });
  assert.throws(() => recordEvent(root, { event_name: "test.contended" }), /live lock retained/);
  assert.equal(fs.readFileSync(lock, "utf8").trim(), String(process.pid));
  kill.mock.restore();
  wait.mock.restore();
});

test("redaction preserves only numeric telemetry measures, never token-shaped credentials", () => {
  const metrics = {
    input_tokens: 123, output_tokens: 5, inputTokens: 12, cacheReadTokens: 6,
    context_estimated_tokens: 40, prompt_estimated_tokens: 100,
    estimated_tokens: 0, max_tokens: 4000, current_tokens: 80, token_limit: 128000,
    cache_read_tokens: 3, authorization_duration_ms: 10,
    input_token_events: 4, output_token_events: 4, input_tokens_total: 1234,
  };
  assert.deepEqual(redact(metrics), metrics);
  for (const key of ["token", "GITHUB_TOKEN", "api_key", "authorization", "context_estimated_tokens"]) {
    assert.equal(redact({ [key]: "sensitive-value" })[key], "[REDACTED]");
  }
  assert.equal(redact({ estimated_tokens: -1 }).estimated_tokens, "[REDACTED]");
  assert.equal(redact({ input_tokens: { secret: "sensitive" } }).input_tokens, "[REDACTED]");
});

test("layer evidence records empty consultations and failures rather than claiming use", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-layer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  withTelemetryContext({ trace_id: "layer-trace" }, () => {
    assert.deepEqual(observeLayer(root, "memory", () => [], result => ({
      consulted: true, selected_count: result.length,
    })), []);
    assert.throws(() => observeLayer(root, "knowledge.lexical", () => {
      throw new Error("index unavailable");
    }), /index unavailable/);
  });
  const events = readEvents(root);
  assert.equal(events.length, 4);
  assert.equal(events[1].attributes.selected_count, 0);
  assert.equal(events[1].attributes.consulted, true);
  assert.equal(events[1].parent_id, events[0].event_id);
  assert.equal(events[3].attributes.outcome, "failure");
  assert.equal(events.every(event => event.trace_id === "layer-trace"), true);
});

test("redaction remains stable across nested quoted tool output and persisted validation", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-redaction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const value of ["token = [REDACTED]tail')", "token = 'private-value')", 'API_KEY=\\"private-value\\"']) {
    const safe = redact(value);
    assert.equal(redact(safe), safe);
    assert.doesNotMatch(safe, /private-value|tail/);
    recordEvent(root, { event_name: "copilot.tool.completed", payload: { textResultForLlm: value } });
  }
  assert.equal(evaluateTelemetryIntegrity(root).status, "passed");
});

test("OpenTelemetry SDK materializes correlated OTLP spans locally without prompt content", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-otel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const timestamp = Date.now() - 10_000;
  const start = recordEvent(root, {
    event_name: "context.layer.started", trace_id: "test-request", timestamp: new Date(timestamp).toISOString(),
    attributes: { layer: "memory" }, payload: { task: "PRIVATE_PROMPT" },
  });
  const finish = recordEvent(root, {
    event_name: "context.layer.completed", trace_id: "test-request", parent_id: start.event_id,
    timestamp: new Date(timestamp + 1000).toISOString(),
    attributes: { layer: "memory", outcome: "failure", consulted: true, selected_count: 0 },
    payload: { error: "PRIVATE_ERROR" },
  });
  recordEvent(root, {
    event_name: "copilot.sdk.assistant.usage", trace_id: "test-request",
    timestamp: new Date(timestamp + 2000).toISOString(), parent_id: start.event_id,
    attributes: { input_tokens: 42, output_tokens: 7, model: "test-model" },
    payload: { content: "PRIVATE_RESPONSE" },
  });
  recordEvent(root, {
    event_name: "copilot.sdk.assistant.reasoning", trace_id: "test-request",
    payload: { content: "PRIVATE_REASONING" },
  });
  const events = [start, finish, ...readEvents(root).slice(2)];
  const report = await buildOtlpTraceExport(events);
  const spans = report.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  assert.equal(new Set(spans.map(span => span.traceId)).size, 1);
  for (const span of spans) {
    assert.match(span.traceId, /^[a-f0-9]{32}$/);
    assert.match(span.spanId, /^[a-f0-9]{16}$/);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    if (span.parentSpanId) assert.ok(spans.some(parent => parent.spanId === span.parentSpanId));
  }
  const layer = spans.find(span => span.name === "context.layer.started");
  assert.equal(BigInt(layer.endTimeUnixNano) - BigInt(layer.startTimeUnixNano), 1_000_000_000n);
  assert.equal(layer.status.code, 2);
  const usage = spans.find(span => span.name === "copilot.sdk.assistant.usage");
  assert.equal(usage.attributes.find(a => a.key === "gen_ai.usage.input_tokens").value.intValue, "42");
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|reasoning/);
  const exportPath = await writeLocalOtlpExport(root, "traces/otlp.json", events);
  assert.ok(JSON.parse(fs.readFileSync(exportPath, "utf8")).resourceSpans.length);
  await assert.rejects(writeLocalOtlpExport(root, "traces/otlp.json", events), /overwrite/);
  await assert.rejects(writeLocalOtlpExport(root, "../outside.json", events), /inside the project/);
});

test("trace CLI exports standard OTLP without mixing in the private JSONL envelope", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpee-otlp-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  recordEvent(root, { event_name: "mcp.tool.started", trace_id: "wanted", payload: { task: "PRIVATE" } });
  recordEvent(root, { event_name: "mcp.tool.started", trace_id: "excluded" });
  execFileSync(process.execPath, [
    path.resolve(__dirname, "../packages/cli/bin/mcpee.js"), "trace", "--project", root,
    "--trace-id", "wanted", "--otlp", "traces.json",
  ], { stdio: "pipe" });
  const report = JSON.parse(fs.readFileSync(path.join(root, "traces.json"), "utf8"));
  assert.equal(report.schema_version, undefined);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|excluded/);
  assert.equal(report.resourceSpans[0].scopeSpans[0].spans.length, 2);
});
