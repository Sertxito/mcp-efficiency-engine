"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const digestPattern = /^[a-f0-9]{64}$/;

function withLock(root, slug, action) {
  ensureDirectory(root, ".mcpee/state/runs");
  const file = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try {
    descriptor = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`MCPEE run admission is busy; retry successor creation after the current operation finishes: ${file}`);
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid,
      kind: "successor-creation", feature: slug }));
    for (const name of fs.readdirSync(projectPath(root, ".mcpee/state/runs")).filter(item => item.endsWith(".json"))) {
      const run = JSON.parse(fs.readFileSync(projectPath(root, `.mcpee/state/runs/${name}`), "utf8"));
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Successor creation cannot run during active run ${run.run_id}; wait for it to finish.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    return action();
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(file);
  }
}

function readPredecessor(root, slug, expectedDigest, { pending = false } = {}) {
  const api = require("./lifecycle");
  const feature = api.readFeature(root, slug);
  const status = api.featureStatus(root, slug);
  if (!status.specification_approved || status.reviews.specification.sha256 !== expectedDigest ||
      status.drift.length || status.pending_decisions || status.deferred_decisions ||
      status.deferred_sections || status.unreconciled_decisions !== (pending ? 1 : 0)) {
    throw new Error("The predecessor approval, sources or decisions changed; inspect its current status before continuing.");
  }
  const { directory, manifest, lifecycle } = feature;
  if (manifest.document !== `${directory}/specification.json`) {
    throw new Error("The approved predecessor must have a structured specification.");
  }
  const documentBytes = fs.readFileSync(projectPath(root, manifest.document));
  if (hash(documentBytes) !== manifest.document_sha256 ||
      hash(fs.readFileSync(projectPath(root, manifest.index))) !== manifest.index_sha256 ||
      manifest.cases.some(item => hash(fs.readFileSync(projectPath(root, item.path))) !== item.sha256)) {
    throw new Error("The predecessor has unreviewed changes; preserve them before creating a successor.");
  }
  const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${directory}/decisions.json`), "utf8"));
  if (!Array.isArray(decisions) ||
      fs.readFileSync(projectPath(root, `${directory}/decisions.md`), "utf8") !== api.renderDecisions(decisions) ||
      decisions.some(item => !/^Q-\d+$/.test(item.id || "")) ||
      new Set(decisions.map(item => item.id)).size !== decisions.length) {
    throw new Error("The predecessor decision register is inconsistent; preserve it for review.");
  }
  const confirmed = api.confirmedDecisionReconciliations(root, directory, manifest, lifecycle, decisions);
  const document = JSON.parse(documentBytes);
  const inherited = decisions.map(item => {
    if (!confirmed.has(item.id)) return item;
    const mapping = document.decision_reconciliation.find(entry => entry.id === item.id);
    if (!mapping) throw new Error(`Missing predecessor reconciliation for ${item.id}.`);
    return { ...item, status: "historical", historical_reason: "reconciled-into-current-specification",
      reconciled_to: mapping.targets };
  });
  return { ...feature, status, document, decisions, inherited };
}

function seedSuccessor(root, document, lineage) {
  const api = require("./lifecycle");
  const pending = api.readFeature(root, lineage.feature).lifecycle.pending_successor;
  if (!pending || pending.slug !== document.slug ||
      pending.specification_sha256 !== lineage.specification_sha256) {
    throw new Error("The successor is not bound to a pending predecessor decision.");
  }
  const source = readPredecessor(root, lineage.feature, lineage.specification_sha256, { pending: true });
  const expected = structuredClone(source.document);
  expected.slug = pending.slug;
  const owner = pending.decision.scope === "product" ? expected
    : expected.use_cases.find(item => item.id === pending.decision.scope);
  if (!owner) throw new Error("The successor decision scope is no longer present.");
  owner.open_questions.push(pending.decision.question);
  if (!isDeepStrictEqual(expected, document)) {
    throw new Error("The initial successor must preserve the predecessor requirements and recorded decision.");
  }
  return [...source.inherited, pending.decision];
}

function createSuccessor(root, { slug, successor, question, answer, reviewer, scope = "product", confirmSha256 }) {
  if (typeof slug !== "string" || !slugPattern.test(slug) ||
      typeof successor !== "string" || !slugPattern.test(successor) || successor === slug ||
      successor.length > 100 || !digestPattern.test(confirmSha256 || "") ||
      typeof question !== "string" || question.trim().length < 8 || question.length > 4000 ||
      typeof answer !== "string" || answer.trim().length < 8 || answer.length > 4000 ||
      typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer)) {
    throw new Error("Provide an approved predecessor digest, a distinct successor slug and the owner's explicit question and answer.");
  }
  return withLock(root, slug, () => {
    const api = require("./lifecycle");
    const feature = api.readFeature(root, slug);
    let pending = feature.lifecycle.pending_successor;
    if (pending) {
      if (pending.slug !== successor || pending.specification_sha256 !== confirmSha256 ||
          pending.decision?.question !== question.trim() || pending.decision?.answer !== answer.trim() ||
          pending.decision?.reviewer !== reviewer.trim() || pending.decision?.scope !== scope) {
        throw new Error("A different successor decision is already pending; preserve it and inspect the predecessor status.");
      }
    } else {
      const source = readPredecessor(root, slug, confirmSha256);
      if (scope !== "product" && !source.document.use_cases.some(item => item.id === scope)) {
        throw new Error("The decision scope is not a predecessor use case.");
      }
      if (source.decisions.some(item => item.scope === scope &&
          item.question.trim().replace(/\s+/g, " ").toLowerCase() === question.trim().replace(/\s+/g, " ").toLowerCase())) {
        throw new Error("The question already exists in the predecessor decision register.");
      }
      const { workspace } = require("./storage");
      if (workspace(successor, root) !== `docs/specifications/proposed/${successor}` ||
          fs.existsSync(projectPath(root, `docs/specifications/proposed/${successor}`))) {
        throw new Error("The successor destination already exists; preserve it and choose a different slug.");
      }
      const number = Math.max(0, ...source.decisions.map(item => Number(item.id.slice(2)))) + 1;
      if (!Number.isSafeInteger(number)) throw new Error("Invalid predecessor decision identity.");
      const now = new Date().toISOString();
      pending = { slug: successor, specification_sha256: confirmSha256,
        decision: { id: `Q-${String(number).padStart(3, "0")}`, scope, question: question.trim(),
          answer: answer.trim(), reviewer: reviewer.trim(), resolution: "resolved", added_at: now, resolved_at: now } };
      const file = projectPath(root, `${source.directory}/lifecycle.json`);
      const original = fs.readFileSync(file);
      if (!isDeepStrictEqual(JSON.parse(original), source.lifecycle)) throw new Error("Predecessor lifecycle changed.");
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, `${JSON.stringify({ ...source.lifecycle, pending_successor: pending }, null, 2)}\n`, { flag: "wx" });
        if (!fs.readFileSync(file).equals(original)) throw new Error("Predecessor lifecycle changed; retry with fresh status.");
        renameAtomicSync(temporary, file);
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
    }
    const lineage = { feature: slug, specification_sha256: confirmSha256 };
    const destination = require("./storage").workspace(successor, root);
    if (fs.existsSync(projectPath(root, `${destination}/lifecycle.json`))) {
      const existing = api.readFeature(root, successor);
      if (!isDeepStrictEqual(existing.lifecycle.successor_of, lineage)) {
        throw new Error("The successor destination contains unrelated or incomplete artifacts; preserve them for recovery.");
      }
      const decisions = JSON.parse(fs.readFileSync(projectPath(root, `${existing.directory}/decisions.json`), "utf8"));
      if (!decisions.some(item => ["id", "scope", "question", "answer", "reviewer", "resolution"]
        .every(key => item[key] === pending.decision[key]))) {
        throw new Error("The successor decision changed; inspect it before continuing.");
      }
      return { predecessor: api.featureStatus(root, slug), successor: api.featureStatus(root, successor), decision: pending.decision };
    }
    try {
      const source = readPredecessor(root, slug, confirmSha256, { pending: true });
      const candidate = structuredClone(source.document);
      candidate.slug = successor;
      const owner = scope === "product" ? candidate : candidate.use_cases.find(item => item.id === scope);
      owner.open_questions.push(pending.decision.question);
      const functional = require("./functional");
      const sources = functional.prepareRecordedFunctionalSources(root, source.manifest.sources);
      const result = functional.publishFunctionalSpec(root, JSON.stringify(candidate), sources, {
        automatic: true, proposalOnly: true, successorLineage: lineage,
      });
      return { predecessor: api.featureStatus(root, slug), successor: result.lifecycle, decision: pending.decision };
    } catch (error) {
      throw new Error(`Successor publication did not complete; the original approval and pending decision were preserved. Retry with the same inputs after resolving the error. ${error.message}`, { cause: error });
    }
  });
}

module.exports = { createSuccessor, seedSuccessor };
