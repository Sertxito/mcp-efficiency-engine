"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const FILE = ".mcpee/state/specification-supersessions.json";
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function readSupersessions(root) {
  const file = projectPath(root, FILE);
  if (!fs.existsSync(file)) return [];
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.generated_by !== "mcpee" || state.version !== 1 || !Array.isArray(state.records)) {
    throw new Error("Invalid specification supersession registry.");
  }
  const outgoing = new Map();
  for (const record of state.records) {
    if (!record || !Number.isSafeInteger(record.previous?.number) || record.previous.number < 1 ||
        !Number.isSafeInteger(record.successor?.number) || record.successor.number < 1 ||
        record.previous.number === record.successor.number ||
        [record.previous, record.successor].some(item =>
          typeof item.feature !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.feature) ||
          !/^UC-\d{3}$/.test(item.case_id || "") ||
          !/^[a-f0-9]{64}$/.test(item.case_sha256 || "") ||
          !/^[a-f0-9]{64}$/.test(item.specification_sha256 || "")) ||
        typeof record.reviewer !== "string" || !record.reviewer.trim() ||
        typeof record.reason !== "string" || !record.reason.trim() ||
        outgoing.has(record.previous.number)) {
      throw new Error("Invalid or conflicting specification supersession record.");
    }
    outgoing.set(record.previous.number, record.successor.number);
  }
  for (const number of outgoing.keys()) {
    const visited = new Set();
    for (let current = number; outgoing.has(current); current = outgoing.get(current)) {
      if (visited.has(current)) throw new Error("Cyclic specification supersession history.");
      visited.add(current);
    }
  }
  return state.records;
}

function supersessionFor(root, number) {
  if (!number) return null;
  const records = readSupersessions(root);
  const record = records.find(item => item.previous.number === number);
  if (!record) return null;
  const { featureStatus } = require("./lifecycle");
  const matches = binding => {
    const status = featureStatus(root, binding.feature, undefined, { ignoreSupersessions: true });
    const item = status.case_reviews.find(entry => entry.proposal_number === binding.number);
    if (!item?.published) return false;
    let caseHash = binding.case_sha256;
    let specificationHash = binding.specification_sha256;
    const { lifecycle } = require("./lifecycle").readFeature(root, binding.feature);
    for (const transition of lifecycle.transitions || []) {
      if (caseHash === item.sha256 && specificationHash === status.reviews.specification.sha256) break;
      if (!transition.report || !/^\.mcpee\/reports\/specification-moves\/[0-9a-f-]+\.json$/.test(transition.report)) continue;
      if (!/^[a-f0-9]{64}$/.test(transition.report_sha256 || "")) continue;
      const reportBytes = fs.readFileSync(projectPath(root, transition.report));
      if (hash(reportBytes) !== transition.report_sha256) {
        throw new Error(`Supersession relocation evidence changed: ${transition.report}`);
      }
      const report = JSON.parse(reportBytes.toString("utf8"));
      if (report.generated_by !== "mcpee" || report.feature !== binding.feature ||
          !["canonical-case-move", "specification-relocation"].includes(report.kind) ||
          !Array.isArray(report.specification_artifacts) || !Array.isArray(report.cases)) continue;
      const change = report.cases.find(entry => entry.id === binding.case_id);
      if (!change || change.previous_sha256 !== caseHash) continue;
      const previous = hash(JSON.stringify(report.specification_artifacts.map(file => [file.from, file.previous_sha256])));
      if (previous !== specificationHash) continue;
      const next = hash(JSON.stringify(report.specification_artifacts.map(file => [file.to, file.sha256])));
      if (!/^[a-f0-9]{64}$/.test(change.sha256)) throw new Error("Invalid supersession relocation evidence.");
      caseHash = change.sha256;
      specificationHash = next;
    }
    return caseHash === item.sha256 && specificationHash === status.reviews.specification.sha256;
  };
  const chain = [];
  for (let edge = record; edge; edge = records.find(item => item.previous.number === edge.successor.number)) {
    chain.push(edge);
  }
  return { ...record, current: chain.every(edge => matches(edge.previous) && matches(edge.successor)),
    current_successor: chain.at(-1).successor };
}

function validateDependencyCycles(root, statuses, records, previous, successor) {
  const outgoing = new Map(records.map(record => [record.previous.number, record.successor.number]));
  outgoing.set(previous.number, successor.number);
  const terminal = number => {
    while (outgoing.has(number)) number = outgoing.get(number);
    return number;
  };
  const identities = new Map(statuses.flatMap(status => (status.case_reviews || []).map(item =>
    [`${status.id}\0${item.id}`, item.proposal_number || `${status.id}\0${item.id}`])));
  const graph = new Map();
  for (const status of statuses) {
    if (status.status === "unvalidated-manual-draft") continue;
    const { manifest } = require("./lifecycle").readFeature(root, status.id);
    const document = manifest.document && JSON.parse(fs.readFileSync(projectPath(root, manifest.document), "utf8"));
    for (const item of [...manifest.cases, ...(document?.use_cases || [])]) {
      const source = identities.get(`${status.id}\0${item.id}`);
      if (typeof source === "number" && terminal(source) !== source) continue;
      if (!Array.isArray(item.dependencies || []) || !Array.isArray(item.external_dependencies || [])) {
        throw new Error(`Cannot inspect malformed prerequisites in ${status.id}/${item.id}.`);
      }
      const edges = graph.get(source) || new Set();
      const references = [
        ...(item.dependencies || []).map(id => ({ feature: status.id, case_id: id })),
        ...(item.external_dependencies || []),
      ];
      for (const reference of references) {
        const target = identities.get(`${reference.feature}\0${reference.case_id}`);
        if (target === undefined) {
          throw new Error(`Cannot inspect prerequisite ${reference.feature}/${reference.case_id}; reconcile it before supersession.`);
        }
        edges.add(typeof target === "number" ? terminal(target) : target);
      }
      graph.set(source, edges);
    }
  }
  const seen = new Set(), active = new Set();
  const visit = node => {
    if (active.has(node)) throw new Error("Supersession would create a circular prerequisite.");
    if (seen.has(node)) return;
    active.add(node);
    for (const next of graph.get(node) || []) visit(next);
    active.delete(node);
    seen.add(node);
  };
  visit(successor.number);
}

function previewSupersession(root, { previous, successor, previousCaseId, successorCaseId, reviewer, reason }) {
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || reason.trim().length < 8 || reason.length > 4000) {
    throw new Error("Supersession requires an accountable reviewer and a specific reason.");
  }
  const { listFeatures, readFeature } = require("./lifecycle");
  const statuses = listFeatures(root);
  const selected = [[previous, previousCaseId], [successor, successorCaseId]].map(([id, caseId]) => {
    const status = statuses.find(item => item.id === id);
    if (!status?.case_reviews || !caseId && status.case_reviews.length !== 1) {
      throw new Error(`Select exactly one case in specification ${id}.`);
    }
    const item = status.case_reviews.find(entry => caseId ? entry.id === caseId : true);
    if (!item?.published || item.superseded) {
      throw new Error(`Specification ${id} must contain an approved and verified published case that is not superseded.`);
    }
    const filename = projectPath(root, item.path);
    if (fs.statSync(filename).size > 256 * 1024) throw new Error(`Specification case ${id}/${item.id} exceeds the 256 KiB preview limit.`);
    const contents = fs.readFileSync(filename);
    if (contents.length > 256 * 1024) throw new Error(`Specification case ${id}/${item.id} changed beyond the preview limit.`);
    return { feature: id, number: item.proposal_number, case_id: item.id, path: item.path,
      case_sha256: item.sha256, specification_sha256: status.reviews.specification.sha256,
      content: contents.toString("utf8") };
  });
  if (selected[0].number === selected[1].number) throw new Error("A case cannot supersede itself.");
  const records = readSupersessions(root);
  if (records.some(record => record.previous.number === selected[0].number)) {
    throw new Error("The selected previous case is already superseded.");
  }
  for (let number = selected[1].number; ;) {
    if (number === selected[0].number) throw new Error("A supersession cannot create a cycle.");
    const next = records.find(record => record.previous.number === number);
    if (!next) break;
    number = next.successor.number;
  }
  const affectedNumbers = new Set([selected[0].number]);
  let added = true;
  while (added) {
    added = false;
    for (const record of records) {
      if (affectedNumbers.has(record.successor.number) && !affectedNumbers.has(record.previous.number)) {
        affectedNumbers.add(record.previous.number);
        added = true;
      }
    }
  }
  const oldCases = new Map(statuses.flatMap(status => {
    const ids = status.case_reviews?.filter(item => affectedNumbers.has(item.proposal_number)).map(item => item.id) || [];
    return ids.length ? [[status.id, new Set(ids)]] : [];
  }));
  if (statuses.some(status => status.case_reviews?.some(item =>
    affectedNumbers.has(item.proposal_number) && item.superseded && !item.superseded.current))) {
    throw new Error("An earlier supersession has stale evidence; reconcile it before extending the chain.");
  }
  const oldFeatures = new Set(oldCases.keys());
  const dependents = statuses.flatMap(status => {
    if (status.status === "unvalidated-manual-draft") return [];
    const { manifest } = readFeature(root, status.id);
    const document = manifest.document && JSON.parse(fs.readFileSync(projectPath(root, manifest.document), "utf8"));
    if (document && !Array.isArray(document.use_cases)) {
      throw new Error(`Cannot inspect dependencies in ${status.id}; preserve and reconcile its specification.`);
    }
    const isAffected = item =>
      (item.external_dependencies || []).some(dependency =>
        oldCases.get(dependency.feature)?.has(dependency.case_id)) ||
      oldCases.has(status.id) && (item.dependencies || []).some(id => oldCases.get(status.id).has(id));
    if (![...manifest.cases, ...(document?.use_cases || [])].some(isAffected)) return [];
    if (document && hash(fs.readFileSync(projectPath(root, manifest.document))) !== manifest.document_sha256 ||
        manifest.cases.some(item => hash(fs.readFileSync(projectPath(root, item.path))) !== item.sha256)) {
      throw new Error(`Dependent specification ${status.id} has unvalidated edits; reconcile them before supersession.`);
    }
    return manifest.cases.filter(isAffected).map(item => ({ feature: status.id, case_id: item.id,
      specification_sha256: status.reviews.specification.sha256,
      case_sha256: status.case_reviews.find(entry => entry.id === item.id).sha256 }));
  });
  validateDependencyCycles(root, statuses, records, selected[0], selected[1]);
  const preview = { previous: selected[0], successor: selected[1], reviewer: reviewer.trim(), reason: reason.trim(),
    previous_features: [...oldFeatures].sort(),
    affected_dependencies: dependents,
    authorization: { requires_human_confirmation: true, grants_approval: false,
      effect: "The previous case becomes historical; the verified successor replaces it for the listed dependencies." } };
  return { ...preview, confirm_sha256: hash(JSON.stringify(preview)) };
}

function confirmSupersession(root, input) {
  const runs = projectPath(root, ".mcpee/state/runs");
  ensureDirectory(root, ".mcpee/state/runs");
  const lock = projectPath(root, ".mcpee/state/runs/admission.lock");
  let descriptor;
  try { descriptor = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("MCPEE run admission is busy; retry supersession after the current operation finishes.");
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ generated_by: "mcpee", owner_pid: process.pid, kind: "specification-supersession" }));
    for (const filename of fs.readdirSync(runs).filter(file => file.endsWith(".json"))) {
      const run = JSON.parse(fs.readFileSync(projectPath(root, `.mcpee/state/runs/${filename}`), "utf8"));
      if (!["running", "cancelling"].includes(run.status)) continue;
      for (const pid of [run.owner_pid, run.child_pid].filter(Number.isInteger)) {
        try {
          process.kill(pid, 0);
          throw new Error(`Supersession cannot run during active run ${run.run_id}; wait for its terminal result.`);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    const { confirmSha256, ...selection } = input;
    const preview = previewSupersession(root, selection);
    if (confirmSha256 !== preview.confirm_sha256) {
      throw new Error("The supersession preview changed; inspect and confirm it again.");
    }
    const records = readSupersessions(root);
    const { content: _previousContent, ...previous } = preview.previous;
    const { content: _successorContent, ...successor } = preview.successor;
    records.push({ previous, successor, affected_dependencies: preview.affected_dependencies,
      reviewer: preview.reviewer, reason: preview.reason, confirmed_at: new Date().toISOString() });
    const temporary = projectPath(root, `${FILE}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify({ generated_by: "mcpee", version: 1, records }, null, 2)}\n`, { flag: "wx" });
      renameAtomicSync(temporary, projectPath(root, FILE));
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    require("./lifecycle").refreshCanonicalRetrieval(root);
    return { status: "confirmed", previous: preview.previous, successor: preview.successor };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function resolveDependency(root, dependency) {
  const { featureStatus } = require("./lifecycle");
  const status = featureStatus(root, dependency.feature);
  const item = status.case_reviews.find(entry => entry.id === dependency.case_id);
  if (!item || !status.specification_approved ||
      status.reviews.specification.sha256 !== dependency.specification_sha256) {
    throw new Error(`External prerequisite ${dependency.feature}/${dependency.case_id} changed or is not approved.`);
  }
  if (!item.superseded) return { status, item };
  if (!item.superseded.current) throw new Error(`Supersession evidence for ${dependency.feature}/${dependency.case_id} is stale.`);
  const target = item.superseded.current_successor;
  const current = featureStatus(root, target.feature);
  const successor = current.case_reviews.find(entry => entry.proposal_number === target.number);
  if (!successor?.authoritative) throw new Error(`Supersession successor ${target.feature}/${target.case_id} is not authoritative.`);
  return { status: current, item: successor, supersession: item.superseded };
}

module.exports = { readSupersessions, supersessionFor, previewSupersession, confirmSupersession, resolveDependency };
