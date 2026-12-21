"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const FILE = ".mcpee/state/proposal-identities.json";
const LOCK = ".mcpee/state/proposal-identities.lock";
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const casePattern = /^UC-\d{3}$/;

function readIdentities(root) {
  const file = projectPath(root, FILE);
  if (!fs.existsSync(file)) return { generated_by: "mcpee", version: 1, next: 1, entries: [] };
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.generated_by !== "mcpee" || state.version !== 1 || !Number.isSafeInteger(state.next) ||
      state.next < 1 || !Array.isArray(state.entries)) {
    throw new Error(`Invalid proposal identity registry: ${FILE}`);
  }
  const keys = new Set(), numbers = new Set();
  for (const entry of state.entries) {
    if (!entry || typeof entry.feature !== "string" || !slugPattern.test(entry.feature) ||
        typeof entry.case_id !== "string" || !casePattern.test(entry.case_id) ||
        !Number.isSafeInteger(entry.number) || entry.number < 1 || entry.number >= state.next ||
        entry.view && (typeof entry.view.path !== "string" ||
          !/^docs\/specifications\/(?:proposed|reviewed|approved)\/proposals\/(?:P|R|A|ESPEC)\d+ - [a-z0-9-]+\.md$/.test(entry.view.path) ||
          !/^[a-f0-9]{64}$/.test(entry.view.sha256 || "") ||
          !/^[a-f0-9]{64}$/.test(entry.view.case_sha256 || "") ||
          !["P", "R", "A", "ESPEC"].some(prefix => entry.view.id === proposalId(entry.number, prefix))) ||
        keys.has(`${entry.feature}\0${entry.case_id}`) || numbers.has(entry.number)) {
      throw new Error(`Invalid or duplicate proposal identity in ${FILE}.`);
    }
    keys.add(`${entry.feature}\0${entry.case_id}`);
    numbers.add(entry.number);
  }
  return state;
}

function identityIndex(root) {
  return new Map(readIdentities(root).entries.map(entry => [`${entry.feature}\0${entry.case_id}`, entry]));
}

function proposalId(number, prefix = "P") {
  if (!Number.isSafeInteger(number) || number < 1 || !["P", "R", "A", "ESPEC"].includes(prefix)) {
    throw new Error("Invalid proposal identity or state prefix.");
  }
  return `${prefix}${String(number).padStart(2, "0")}`;
}

function withIdentityLock(root, callback) {
  ensureDirectory(root, ".mcpee/state");
  const lock = projectPath(root, LOCK);
  let descriptor;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      descriptor = fs.openSync(lock, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (attempt === 99) throw new Error(`Proposal identity registry is busy: ${LOCK}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return callback(readIdentities(root));
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function writeIdentities(root, state) {
  const temporary = projectPath(root, `${FILE}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" });
    renameAtomicSync(temporary, projectPath(root, FILE));
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function ensureIdentities(root, cases) {
  if (!Array.isArray(cases) || cases.some(item => !item || typeof item.feature !== "string" ||
      !slugPattern.test(item.feature) || typeof item.case_id !== "string" || !casePattern.test(item.case_id))) {
    throw new Error("Proposal identities require valid feature and case IDs.");
  }
  return withIdentityLock(root, state => {
    const existing = new Set(state.entries.map(entry => `${entry.feature}\0${entry.case_id}`));
    const added = [];
    for (const item of cases) {
      const key = `${item.feature}\0${item.case_id}`;
      if (existing.has(key)) continue;
      const entry = { feature: item.feature, case_id: item.case_id, number: state.next++ };
      state.entries.push(entry);
      added.push(entry);
      existing.add(key);
    }
    if (added.length) writeIdentities(root, state);
    return { added, total: state.entries.length };
  });
}

function registerExistingProposals(root) {
  const { featureDirectories } = require("./storage");
  const { readFeature, featureStatus, refreshWorkspaceIndex } = require("./lifecycle");
  const features = featureDirectories(root).sort((a, b) => a.slug.localeCompare(b.slug))
    .filter(({ directory }) => fs.existsSync(projectPath(root, `${directory}/manifest.json`)))
    .map(({ slug }) => ({ slug, ...readFeature(root, slug) }))
    .filter(({ lifecycle }) => !lifecycle.proposal_lineage);
  const cases = features.flatMap(({ slug, manifest }) => manifest.cases.map(item => ({ feature: slug, case_id: item.id })));
  const result = ensureIdentities(root, cases);
  refreshWorkspaceIndex(root);
  const legacy = features.filter(({ lifecycle }) => Object.keys(lifecycle.case_publications || {}).length)
    .flatMap(({ slug }) => featureStatus(root, slug).case_reviews.filter(item => item.legacy_published_case_path)
      .map(item => ({ feature: slug, case_id: item.id, path: item.path,
        published_path: item.legacy_published_case_path })));
  return { ...result, ...(legacy.length ? { preserved_legacy_publications: legacy } : {}) };
}

function resolveSelection(root, proposals, prefix) {
  if (!Array.isArray(proposals) || !proposals.length || proposals.length > 5000 ||
      proposals.some(item => !item || typeof item.id !== "string" ||
        typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(proposals.map(item => item.id)).size !== proposals.length) {
    throw new Error("Select unique proposal IDs and exact current case digests.");
  }
  const entries = readIdentities(root).entries;
  const byId = new Map(entries.map(entry => [proposalId(entry.number, prefix), entry]));
  const groups = new Map();
  const { featureStatus } = require("./lifecycle");
  for (const selected of proposals) {
    const entry = byId.get(selected.id);
    if (!entry) throw new Error(`Unknown ${prefix} proposal: ${selected.id}.`);
    let group = groups.get(entry.feature);
    if (!group) {
      const status = featureStatus(root, entry.feature);
      group = { slug: entry.feature, sha256: status.reviews.specification.sha256, case_ids: [], expected_proposals: [], status };
      groups.set(entry.feature, group);
    }
    const current = group.status.case_reviews.find(item => item.id === entry.case_id);
    if (!current || current.proposal_id !== selected.id || current.sha256 !== selected.sha256) {
      throw new Error(`Proposal ${selected.id} changed state or content; inspect current status before retrying.`);
    }
    group.case_ids.push(entry.case_id);
    group.expected_proposals.push({ case_id: entry.case_id, id: selected.id, sha256: selected.sha256 });
  }
  return [...groups.values()].map(({ status, ...selection }) => selection);
}

function reviewProposals(root, { proposals, reviewer }) {
  return require("./lifecycle").reviewSpecifications(root, {
    specifications: resolveSelection(root, proposals, "P"), reviewer,
  });
}

function matchesCaseApproval(root, entry, current, expectedSha256, reviewer, reason) {
  const approval = current?.approval;
  if (!current?.approved || !approval?.snapshot || approval.reviewer !== reviewer.trim() ||
      approval.reason !== reason.trim()) return false;
  const snapshot = JSON.parse(fs.readFileSync(projectPath(root, approval.snapshot), "utf8"));
  return snapshot.generated_by === "mcpee" && snapshot.kind === "atomic-case-approval" &&
    snapshot.feature === entry.feature && snapshot.case_id === entry.case_id &&
    snapshot.proposal_number === entry.number && snapshot.sha256 === expectedSha256 &&
    snapshot.reviewer === approval.reviewer && snapshot.reason === approval.reason;
}

function approveProposals(root, { proposals, reviewer, reason }) {
  if (!Array.isArray(proposals) || !proposals.length || proposals.length > 5000 ||
      proposals.some(item => !item || typeof item.id !== "string" ||
        typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(proposals.map(item => item.id)).size !== proposals.length) {
    throw new Error("Select unique proposal IDs and exact current case digests.");
  }
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
    throw new Error("Case approval requires an accountable reviewer and an explicit approval instruction.");
  }
  const api = require("./lifecycle");
  const entries = new Map(readIdentities(root).entries.map(entry => [proposalId(entry.number, "R"), entry]));
  const statuses = new Map(), pending = [], selected = [];
  for (const proposal of proposals) {
    const entry = entries.get(proposal.id);
    if (!entry) throw new Error(`Unknown R proposal: ${proposal.id}.`);
    if (!statuses.has(entry.feature)) statuses.set(entry.feature, api.featureStatus(root, entry.feature));
    const current = statuses.get(entry.feature).case_reviews.find(item => item.id === entry.case_id);
    if (current?.proposal_id === proposal.id && current.sha256 === proposal.sha256) {
      pending.push(proposal);
    } else if (!matchesCaseApproval(root, entry, current, proposal.sha256, reviewer, reason)) {
      throw new Error(`Proposal ${proposal.id} changed state or content; inspect current status before retrying.`);
    }
    selected.push(entry);
  }
  if (pending.length) {
    api.approveCases(root, { selections: resolveSelection(root, pending, "R"), reviewer, reason });
  }
  return { status: "completed", results: [...new Set(selected.map(entry => entry.feature))]
    .map(slug => api.featureStatus(root, slug)) };
}

module.exports = {
  readIdentities, identityIndex, proposalId, ensureIdentities, registerExistingProposals,
  resolveSelection, reviewProposals, approveProposals, withIdentityLock, writeIdentities,
};
