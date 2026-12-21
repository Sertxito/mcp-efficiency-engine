"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { forEachEvent } = require("../../core/src/telemetry");

const RUN_REPORTS = ".mcpee/reports/runs";
const RUN_STAGES = [
  "understand",
  "analyze",
  "plan",
  "execute",
  "validate",
  "document",
  "observe",
  "learn",
];

function summarizeRunTelemetry(projectRoot, task, sessionId, since = null) {
  const taskHash = crypto.createHash("sha256").update(task).digest("hex");
  let executionEvent = null;
  forEachEvent(projectRoot, event => {
    if (event.event_name !== "copilot.execution.completed" ||
        (sessionId ? event.session_id !== sessionId : event.attributes?.task_sha256 !== taskHash) ||
        (since !== null && Date.parse(event.timestamp) < since - 1000)) return;
    if (!executionEvent || since !== null) executionEvent = event;
  });
  let traceEventCount = 0, sessionEventCount = 0, startedAt = null;
  let executionStartedEvent = null, cliStartedEvent = null, transferApprovalEvent = null;
  const effectiveSessionId = sessionId || (since !== null ? executionEvent?.session_id : null);
  if (executionEvent?.trace_id || effectiveSessionId) {
    forEachEvent(projectRoot, event => {
      const inTrace = executionEvent?.trace_id && event.trace_id === executionEvent.trace_id;
      if (inTrace) {
        traceEventCount += 1;
        if (event.event_name === "mcpee.cli.run.started") cliStartedEvent = event;
        if (event.event_name === "copilot.data_transfer.approval") transferApprovalEvent = event;
      }
      if (effectiveSessionId && event.session_id === effectiveSessionId) {
        sessionEventCount += 1;
        if (event.event_name === "copilot.execution.started") {
          if (!startedAt) startedAt = event.timestamp;
          if (!executionEvent || Date.parse(event.timestamp) <= Date.parse(executionEvent.timestamp)) {
            if (!executionStartedEvent || Date.parse(event.timestamp) > Date.parse(executionStartedEvent.timestamp)) {
              executionStartedEvent = event;
            }
          }
        }
      }
    });
  }
  return {
    executionEvent, executionStartedEvent, cliStartedEvent, transferApprovalEvent,
    traceEventCount, sessionEventCount, startedAt,
  };
}

function writeRunReport(projectRoot, { task, plan, execution, postChange = null, events = [], telemetrySummary = null, context = null }) {
  if (typeof task !== "string" || !plan?.workflow?.id || !plan?.agent?.id ||
      (execution?.sessionId !== null && typeof execution?.sessionId !== "string") ||
      !Array.isArray(execution?.changedPaths) || !Array.isArray(events)) {
    throw new Error("Run report requires a task, routed plan, execution result, and telemetry events.");
  }
  const root = path.resolve(projectRoot);
  const directory = path.join(root, RUN_REPORTS);
  let current = root;
  for (const segment of RUN_REPORTS.split("/")) {
    current = path.join(current, segment);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      throw new Error(`Refusing to write run report through symbolic link: ${current}`);
    }
  }
  fs.mkdirSync(directory, { recursive: true });
  const executionEvent = telemetrySummary ? telemetrySummary.executionEvent : events.find((event) =>
    event.event_name === "copilot.execution.completed" &&
    (execution.sessionId ? event.session_id === execution.sessionId : event.attributes?.task_sha256 ===
      crypto.createHash("sha256").update(task).digest("hex")));
  const traceEventCount = telemetrySummary ? telemetrySummary.traceEventCount
    : executionEvent?.trace_id ? events.filter((event) => event.trace_id === executionEvent.trace_id).length : 0;
  const executionSucceeded = execution.outcome
    ? execution.outcome === "success"
    : executionEvent?.attributes?.outcome === "success";
  const observedExecutionOutcome = execution.outcome || executionEvent?.attributes?.outcome;
  const hasChanges = execution.changedPaths.length > 0;
  const runStartedEvent = telemetrySummary?.cliStartedEvent || [...events].reverse().find((event) =>
    event.event_name === "mcpee.cli.run.started");
  const executionStartedEvent = telemetrySummary?.executionStartedEvent || [...events].reverse().find((event) =>
    event.event_name === "copilot.execution.started" &&
    (!execution.sessionId || event.session_id === execution.sessionId));
  const transferApprovalEvent = telemetrySummary?.transferApprovalEvent || [...events].reverse().find((event) =>
    event.event_name === "copilot.data_transfer.approval");
  const requestedContextMode = context?.requested_mode ||
    execution.contextMode ||
    execution.context_mode ||
    runStartedEvent?.attributes?.context_mode ||
    "not-recorded";
  const usedContextMode = context?.used_mode ||
    execution.usedContextMode ||
    execution.used_context_mode ||
    executionStartedEvent?.attributes?.context_mode ||
    "not-recorded";
  const contextRetrieval = executionStartedEvent?.attributes?.context_retrieval ||
    execution.contextRetrieval ||
    execution.context_retrieval ||
    context?.retrieval ||
    transferApprovalEvent?.attributes?.context_retrieval ||
    null;
  const contextEvidence = {
    requested_mode: requestedContextMode,
    used_mode: usedContextMode,
    retrieval: contextRetrieval,
  };
  const sourceCount = executionStartedEvent?.attributes?.context_source_count ??
    transferApprovalEvent?.attributes?.selected_source_count ?? execution.contextSources;
  const byteCount = executionStartedEvent?.attributes?.context_bytes ??
    transferApprovalEvent?.attributes?.context_bytes ?? execution.contextBytes;
  if (sourceCount !== undefined) contextEvidence.source_count = sourceCount;
  if (byteCount !== undefined) contextEvidence.byte_count = byteCount;
  const workflowEvidence = {
    selected_workflow_id: plan.workflow.id,
    execution_status: observedExecutionOutcome === "success" ? "completed"
      : observedExecutionOutcome ? "failed" : "not-recorded",
    acceptance_status: postChange?.product_acceptance === "verified"
      ? "verified"
      : "not-verified",
  };
  const validationStatus = postChange?.validation?.status;
  const pendingChecks = postChange?.validation?.pending_checks?.length > 0;
  const repositoryImpactNotRequired = plan.workflow.id === "repository-maintenance" &&
    plan.impact_preflight?.status === "not-required";
  const impactNotApplicable = repositoryImpactNotRequired ||
    ["plan", "tasks"].includes(plan.specification_workspace?.requested_stage) &&
    plan.project_stack?.has_code_signals === false;
  const stages = [
    {
      id: "understand",
      status: "completed",
      evidence: [{ kind: "local_routing", workflow_id: plan.workflow.id, agent_id: plan.agent.id }],
    },
    {
      id: "analyze",
      status: impactNotApplicable ? "not_applicable"
        : plan.impact_preflight?.status === "ready" ? "completed" : "blocked",
      evidence: [{
        kind: "impact_preflight",
        status: impactNotApplicable ? "not-applicable" : plan.impact_preflight?.status || "unavailable",
        target_count: plan.impact_preflight?.targets?.length || 0,
      }],
      ...(impactNotApplicable ? {
        reason: repositoryImpactNotRequired ? plan.impact_preflight.reason
          : "Canonical plan/task authoring is documentation-only; application impact analysis does not apply.",
      } : plan.impact_preflight?.status === "ready" ? {} : {
        reason: plan.impact_preflight?.reason || "Impact evidence was not ready.",
      }),
    },
    {
      id: "plan",
      status: "completed",
      evidence: [{ workflow_id: plan.workflow.id, agent_id: plan.agent.id, skill_ids: plan.skills.map((skill) => skill.id) }],
    },
    {
      id: "execute",
      status: executionSucceeded ? "completed" : "failed",
      evidence: [{
        session_id: execution.sessionId,
        outcome: executionSucceeded ? "success" : "failure",
        changed_paths: execution.changedPaths,
      }],
    },
    {
      id: "validate",
      status: validationStatus === "failed" ? "failed" :
        pendingChecks ? "blocked" :
          validationStatus === "blocked" ? "blocked" :
            validationStatus === "passed" ? "completed" : !hasChanges ? "not_applicable" : "blocked",
      evidence: [...(postChange?.validation?.kind === "source-bound-authoring"
        ? [{ kind: "source-bound-authoring", report: postChange.validation.report,
          application_validation: "not-run" }]
        : postChange?.validation?.evaluation_id
        ? [{ evaluation_id: postChange.validation.evaluation_id, report: postChange.validation.report }]
        : []), ...(postChange?.validation?.pending_checks?.length
        ? [{ kind: "pending-canonical-checks", checks: postChange.validation.pending_checks }] : [])],
      ...(validationStatus === "failed" ? { reason: postChange?.validation?.reason || "Validation failed." } :
        pendingChecks ? { reason: postChange?.validation?.reason || "Canonical checks remain pending." } :
        validationStatus === "passed" ? {} :
          validationStatus === "failed" || validationStatus === "blocked"
            ? { reason: postChange?.validation?.reason || "Validation did not complete successfully." }
            : !hasChanges ? { reason: "The session did not report a file mutation." }
              : { reason: "No validation result was recorded." }),
    },
    {
      id: "document",
      status: !hasChanges ? "not_applicable" :
        validationStatus === "passed" && postChange?.documentation?.refreshed ? "completed" : "blocked",
      evidence: postChange?.documentation?.files || [],
      ...(!hasChanges ? { reason: "No validated file changes required documentation refresh." } :
        validationStatus === "passed" && postChange?.documentation?.refreshed ? {} :
          { reason: "Documentation is refreshed only after the routed validation workflow passes." }),
    },
    {
      id: "observe",
      status: executionEvent ? "completed" : "blocked",
      evidence: [{
        telemetry_file: ".mcpee/telemetry/events/copilot.jsonl",
        trace_id: executionEvent?.trace_id || null,
        trace_event_count: traceEventCount,
        session_event_count: typeof execution.sessionId === "string"
          ? telemetrySummary ? telemetrySummary.sessionEventCount
            : events.filter((event) => event.session_id === execution.sessionId).length
          : executionEvent ? 1 : 0,
      }],
      ...(!executionEvent ? { reason: "No persisted Copilot execution event was found." } : {}),
    },
    {
      id: "learn",
      status: postChange?.learning?.proposal_ids?.length ? "completed" : "not_applicable",
      evidence: postChange?.learning?.proposal_ids || [],
      ...(!postChange?.learning?.proposal_ids?.length
        ? { reason: "No new evidence-backed learning proposal was generated." }
        : {}),
    },
  ];
  const hasFailure = stages.some((stage) => stage.status === "failed");
  const hasBlock = stages.some((stage) => stage.status === "blocked");
  const report = {
    schema_version: 1,
    generated_by: "mcpee",
    id: crypto.randomUUID(),
    task_sha256: crypto.createHash("sha256").update(task).digest("hex"),
    workflow_id: plan.workflow.id,
    agent_id: plan.agent.id,
    context: contextEvidence,
    workflow_evidence: workflowEvidence,
    session_id: execution.sessionId,
    trace_id: executionEvent?.trace_id || null,
    trace_event_count: traceEventCount,
    started_at: telemetrySummary ? telemetrySummary.startedAt : events.find((event) =>
      typeof execution.sessionId === "string" &&
      event.event_name === "copilot.execution.started" && event.session_id === execution.sessionId)?.timestamp || null,
    completed_at: new Date().toISOString(),
    status: hasFailure ? "failed" : hasBlock ? "blocked" : "completed",
    stages,
  };
  const destination = path.join(directory, `${report.id}.json`);
  const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    fs.renameSync(temporary, destination);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    throw error;
  }
  return { ...report, file: `${RUN_REPORTS}/${report.id}.json` };
}

module.exports = { RUN_REPORTS, RUN_STAGES, writeRunReport, summarizeRunTelemetry };
