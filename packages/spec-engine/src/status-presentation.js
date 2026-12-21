"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { projectPath } = require("./brownfield");

const actions = {
  "synchronize-and-review-source-drift": "Synchronize and review changed sources / Sincronizar y revisar las fuentes modificadas",
  clarify: "Resolve open decisions / Resolver las decisiones pendientes",
  "review-proposed-successor": "Continue with the successor and inspect its current state / Continuar con la sucesora y consultar su estado",
  "resume-successor-creation": "Resume successor creation / Retomar la creacion de la sucesora",
  "reconcile-decisions": "Reconcile resolved decisions / Reconciliar las decisiones resueltas",
  "review-specification": "Review the specification and explicitly approve it if acceptable / Revisar la especificacion y aprobarla expresamente si es correcta",
  "clarify-phase": "Resolve phase questions or risk approvals / Resolver las preguntas o autorizaciones de la fase",
  "review-plan": "Review the plan and explicitly approve it if acceptable / Revisar el plan y aprobarlo expresamente si es correcto",
  "author-plan": "Prepare the plan / Preparar el plan",
  "approve-specification": "Explicitly approve the specification if acceptable / Aprobar expresamente la especificacion si es correcta",
  "review-tasks": "Review the tasks and explicitly approve them if acceptable before implementation / Revisar las tareas y aprobarlas expresamente si son correctas antes de implementar",
  "author-tasks": "Prepare the tasks / Preparar las tareas",
  "implement-and-verify": "Implement and run the planned checks / Implementar y ejecutar las comprobaciones previstas",
  "review-product-acceptance": "Review product acceptance / Revisar la aceptacion del producto",
  "review-supersession-evidence": "Review stale supersession evidence / Revisar la evidencia de sustitucion desactualizada",
  "use-successor": "Use the recorded successor / Usar la sucesora registrada",
  "use-current-cases": "Use the current cases / Usar los casos vigentes",
  "author-and-review-functional-specification": "Complete and review the specification / Completar y revisar la especificacion",
};

function nextAction(feature) {
  return actions[feature.next] || `Inspect status: ${feature.next} / Consultar estado: ${feature.next}`;
}

function groupFeatures(features) {
  const byId = new Map(features.map(feature => [feature.id, feature]));
  const previous = new Set();
  for (const feature of features) {
    const pending = feature.pending_successor;
    const successor = pending?.publication === "created" &&
      feature.next === "review-proposed-successor" &&
      feature.unreconciled_decisions === 1 && !feature.deferred_decisions && !feature.deferred_sections &&
      byId.get(pending.slug);
    if (successor?.successor_of?.feature === feature.id &&
        successor.successor_of.specification_sha256 === pending.specification_sha256) {
      previous.add(feature.id);
    }
  }
  return { focus: features.filter(feature => !previous.has(feature.id)),
    previous: features.filter(feature => previous.has(feature.id)) };
}

function phaseState(review) {
  return !review.present ? "not created / no creado"
    : !review.approved ? "pending review / pendiente de revision"
      : review.validation === "machine-validated" ? "machine-validated / validado automaticamente"
        : "approved / aprobado";
}

function taskCount(root, feature) {
  if (!feature.reviews.tasks.present) return null;
  const relative = `${path.posix.dirname(feature.reviews.tasks.path)}/tasks.json`;
  const filename = projectPath(root, relative);
  if (!fs.existsSync(filename)) return null;
  const tasks = JSON.parse(fs.readFileSync(filename, "utf8")).tasks;
  if (!Array.isArray(tasks)) throw new Error(`Invalid tasks in ${relative}.`);
  return tasks.length;
}

function formatStatus(root, features) {
  const { focus, previous } = groupFeatures(features);
  if (!focus.length && !previous.length) return "No specifications yet / Todavia no hay especificaciones.";
  const format = feature => {
    const cases = feature.case_reviews || [];
    const count = taskCount(root, feature);
    const lines = [
      feature.id,
      `  Specification / Especificacion: ${phaseState(feature.reviews.specification)} — ${feature.reviews.specification.path}`,
      `  Cases / Casos: ${cases.length}${cases.length ? ` (${cases.map(item => item.proposal_id || item.id).join(", ")})` : ""}`,
      `  Plan: ${phaseState(feature.reviews.plan)}${feature.reviews.plan.present ? ` — ${feature.reviews.plan.path}` : ""}`,
      `  Tasks / Tareas${count === null ? "" : ` (${count})`}: ${phaseState(feature.reviews.tasks)}${feature.reviews.tasks.present ? ` — ${feature.reviews.tasks.path}` : ""}`,
      `  Next / Siguiente: ${nextAction(feature)}`,
    ];
    if (feature.successor_of) lines.push(`  Previous specification / Especificacion anterior: ${feature.successor_of.feature} (preserved; not automatically replaced / conservada; no sustituida automaticamente)${feature.predecessor_archive ? ` — ${feature.predecessor_archive}` : ""}`);
    if (feature.pending_successor) lines.push(`  Successor / Sucesora: ${feature.pending_successor.slug} (${feature.pending_successor.publication})`);
    if (feature.drift.length || feature.pending_decisions || feature.unreconciled_decisions || feature.deferred_sections) {
      lines.push(`  Blockers / Bloqueos: source changes=${feature.drift.length}, open decisions=${feature.pending_decisions ?? "unknown"}, unreconciled=${feature.unreconciled_decisions ?? "unknown"}, deferred=${feature.deferred_sections ?? "unknown"}`);
    }
    return lines.join("\n");
  };
  return [...focus.map(format), ...(previous.length
    ? ["Previous specifications remain available and are not automatically replaced / Las especificaciones anteriores se conservan y no se sustituyen automaticamente:",
      ...previous.map(format)] : [])].join("\n\n");
}

module.exports = { nextAction, groupFeatures, phaseState, formatStatus };
