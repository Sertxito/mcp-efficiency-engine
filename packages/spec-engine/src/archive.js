"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { projectPath, ensureDirectory } = require("./brownfield");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const ROOT = "docs/specifications/history";
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function inventory(root, relative) {
  const result = [];
  function collect(file) {
    const filename = projectPath(root, file);
    const stat = fs.lstatSync(filename);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(filename).sort()) collect(`${file}/${name}`);
    } else if (stat.isFile()) {
      result.push({ path: file, sha256: hash(fs.readFileSync(filename)) });
    } else {
      throw new Error(`Unsupported artifact in specification archive: ${file}`);
    }
  }
  collect(relative);
  return result;
}

function archives(root) {
  const directory = projectPath(root, ROOT);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && uuidPattern.test(entry.name))
    .map(entry => {
      const base = `${ROOT}/${entry.name}`;
      const filename = projectPath(root, `${base}/archive.json`);
      if (!fs.existsSync(filename) && !fs.readdirSync(projectPath(root, base)).length) return null;
      const record = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (record.generated_by !== "mcpee" || record.kind !== "predecessor-archive" ||
          record.version !== 1 || record.id !== entry.name || !slugPattern.test(record.slug || "") ||
          !slugPattern.test(record.successor || "") ||
          !["preparing", "archived", "restoring", "restored"].includes(record.state) ||
          !Array.isArray(record.moves) || !record.moves.length ||
          !Array.isArray(record.blocked_sessions) ||
          record.blocked_sessions.some(id => !uuidPattern.test(id)) ||
          record.moves.some(move => typeof move.from !== "string" ||
            !(move.from === `docs/specifications/approved/${record.slug}` ||
              move.from === `docs/specifications/reviewed/${record.slug}` ||
              move.from === `docs/specifications/reviewed/${record.successor}` ||
              /^docs\/specifications\/approved\/A\d+ - [a-z0-9-]+\.md$/.test(move.from)) ||
            move.to !== `${base}/original/${move.from}` || !Array.isArray(move.files) || !move.files.length ||
            move.files.some(item => typeof item.path !== "string" ||
              !(item.path === move.from || item.path.startsWith(`${move.from}/`)) ||
              !/^[a-f0-9]{64}$/.test(item.sha256 || "")))) {
        throw new Error(`Invalid specification archive evidence: ${base}`);
      }
      return { ...record, base };
    }).filter(Boolean);
}

function activeArchives(root) {
  return archives(root).filter(record => record.state !== "restored");
}

function writeRecord(root, record) {
  const filename = projectPath(root, `${record.base}/archive.json`);
  const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
  const { base, ...value } = record;
  try {
    fs.writeFileSync(temporary, json(value), { flag: "wx" });
    renameAtomicSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function interruptedSessions(root) {
  const relative = ".mcpee/state/resumable-sessions";
  const directory = projectPath(root, relative);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith(".json")).map(name => {
    const file = `${relative}/${name}`;
    const record = JSON.parse(fs.readFileSync(projectPath(root, file), "utf8"));
    if (!uuidPattern.test(record.session_id || "") || name !== `${record.session_id}.json` ||
        !["running", "resuming", "interrupted", "completed"].includes(record.status)) {
      throw new Error(`Invalid resumable session: ${file}`);
    }
    if (record.status === "running" || record.status === "resuming" ||
        fs.existsSync(projectPath(root, `${file}.lock`))) {
      throw new Error(`A resumable session may be active: ${record.session_id}. Finish it before archiving.`);
    }
    return record;
  }).filter(record => record.status === "interrupted").map(record => record.session_id).sort();
}

function previewArchive(root, { slug, successor, reviewer, reason }) {
  if (!slugPattern.test(slug || "") || !slugPattern.test(successor || "") || slug === successor ||
      typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 160 || /[\r\n]/.test(reviewer) ||
      typeof reason !== "string" || !reason.trim() || reason.length > 4000) {
    throw new Error("Archiving requires the predecessor, successor, reviewer and explicit owner instruction.");
  }
  const api = require("./lifecycle");
  if (activeArchives(root).some(item => item.slug === slug)) throw new Error(`Specification ${slug} is already archived.`);
  const statuses = api.listFeatures(root);
  const old = statuses.find(item => item.id === slug);
  const current = statuses.find(item => item.id === successor);
  if (!old || !current || old.pending_successor?.slug !== successor ||
      old.pending_successor.publication !== "created" || !old.specification_approved ||
      !current.specification_approved || old.reviews.specification.sha256 !== old.pending_successor.specification_sha256 ||
      current.successor_of?.feature !== slug ||
      current.successor_of.specification_sha256 !== old.reviews.specification.sha256 ||
      old.drift.length || current.drift.length || current.pending_decisions || current.unreconciled_decisions ||
      old.authoritative || old.implementation_verified || old.case_reviews.some(item => item.published || item.superseded) ||
      old.reviews.plan.approved || old.reviews.tasks.approved) {
    throw new Error("Only an unchanged, unimplemented predecessor with an approved linked successor can be archived.");
  }
  const feature = api.readFeature(root, slug);
  if (feature.directory !== `docs/specifications/approved/${slug}` ||
      Object.keys(feature.lifecycle.case_publications || {}).length ||
      old.case_reviews.length !== current.case_reviews.length ||
      old.case_reviews.some(item => !current.case_reviews.some(candidate => candidate.id === item.id))) {
    throw new Error("The predecessor has unsupported publications, location or case lineage.");
  }
  const { isOwnedNumberedCase } = require("./storage");
  if (feature.manifest.cases.some(item => !isOwnedNumberedCase(root, slug, item))) {
    throw new Error("The predecessor has cases that are not exclusively owned numbered files.");
  }
  const from = [feature.directory, ...feature.manifest.cases.map(item => item.path)];
  for (const id of [slug, successor]) {
    const orphan = `docs/specifications/reviewed/${id}`;
    if (!fs.existsSync(projectPath(root, orphan))) continue;
    const entries = fs.readdirSync(projectPath(root, orphan), { withFileTypes: true });
    const metadata = `${orphan}/lifecycle.json`;
    if (entries.some(item => item.name !== "lifecycle.json" && item.name !== "history") ||
        !fs.existsSync(projectPath(root, metadata)) ||
        entries.some(item => item.name === "history" &&
          (!item.isDirectory() || fs.readdirSync(projectPath(root, `${orphan}/history`)).length)) ||
        entries.some(item => item.name === "lifecycle.json" && !item.isFile())) {
      throw new Error(`Reviewed directory contains additional artifacts: ${orphan}. Preserve and reconcile it before archiving.`);
    }
    const lifecycle = JSON.parse(fs.readFileSync(projectPath(root, metadata), "utf8"));
    if (lifecycle.generated_by !== "mcpee" || !lifecycle.approvals || Object.keys(lifecycle.approvals).length) {
      throw new Error(`Reviewed directory contains non-orphan approval evidence: ${orphan}.`);
    }
    from.push(orphan);
  }
  for (const status of statuses.filter(item => item.id !== slug && item.status !== "unvalidated-manual-draft")) {
    const other = api.readFeature(root, status.id);
    const document = other.manifest.document
      ? JSON.parse(fs.readFileSync(projectPath(root, other.manifest.document), "utf8")) : null;
    const cases = [...other.manifest.cases, ...(document?.use_cases || [])];
    if (other.manifest.cases.some(item => from.includes(item.path)) ||
        cases.some(item => (item.external_dependencies || []).some(dep => dep.feature === slug)) ||
        (other.manifest.sources || []).some(source =>
          from.some(file => [source.path, source.original_path].some(value =>
            typeof value === "string" && (value === file || value.startsWith(`${file}/`))))) ||
        other.lifecycle.proposal_lineage?.feature === slug ||
        status.id !== successor && other.lifecycle.successor_of?.feature === slug) {
      throw new Error(`Specification ${status.id} depends on the predecessor; reconcile it before archiving.`);
    }
  }
  if (require("./supersession").readSupersessions(root).some(item =>
    item.previous.feature === slug || item.successor.feature === slug)) {
    throw new Error("The predecessor participates in formal supersession evidence and cannot be archived.");
  }
  const moves = from.map(file => ({ from: file, files: inventory(root, file) }));
  const successorFeature = api.readFeature(root, successor);
  const successorPaths = [successorFeature.directory, ...successorFeature.manifest.cases
    .map(item => item.path).filter(file => !file.startsWith(`${successorFeature.directory}/`))];
  const preview = { slug, successor, reviewer: reviewer.trim(), reason: reason.trim(),
    predecessor_sha256: old.reviews.specification.sha256,
    successor_sha256: current.reviews.specification.sha256,
    successor_plan_sha256: current.reviews.plan.sha256, successor_tasks_sha256: current.reviews.tasks.sha256,
    successor_artifacts: successorPaths.map(file => ({ path: file, files: inventory(root, file) })),
    moves, blocked_sessions: interruptedSessions(root) };
  return { ...preview, confirm_sha256: hash(JSON.stringify(preview)) };
}

function assertInventory(root, move, atDestination) {
  const actual = inventory(root, atDestination ? move.to : move.from);
  const expected = move.files.map(item => ({
    path: atDestination ? `${move.to}${item.path.slice(move.from.length)}` : item.path, sha256: item.sha256,
  }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Specification archive content changed: ${atDestination ? move.to : move.from}`);
  }
}

function restoreMoves(root, record) {
  for (const move of [...record.moves].reverse()) {
    const from = projectPath(root, move.from), to = projectPath(root, move.to);
    const original = fs.existsSync(from), archived = fs.existsSync(to);
    if (original === archived) throw new Error(`Cannot safely restore ${move.from}: source and archive conflict or are missing.`);
    assertInventory(root, move, archived);
  }
  for (const move of [...record.moves].reverse()) {
    const from = projectPath(root, move.from), to = projectPath(root, move.to);
    if (!fs.existsSync(to)) continue;
    ensureDirectory(root, path.posix.dirname(move.from));
    fs.renameSync(to, from);
    assertInventory(root, move, false);
  }
}

function refreshAfterArchive(root) {
  const api = require("./lifecycle");
  api.refreshWorkspaceIndex(root, { synchronizeCases: false });
  api.refreshCanonicalRetrieval(root, { refreshNavigation: false });
  return require("../../documentation-engine/src/generate").refreshSourceCatalog(root);
}

function archivePredecessor(root, input) {
  const api = require("./lifecycle");
  return api.withProjectAdmission(root, "specification archive", "specification-archive", () => {
    const { confirmSha256, ...selection } = input;
    const preview = previewArchive(root, selection);
    if (confirmSha256 !== preview.confirm_sha256) throw new Error("The archive preview changed; inspect it again.");
    const id = crypto.randomUUID(), base = `${ROOT}/${id}`;
    ensureDirectory(root, base);
    const { confirm_sha256, moves, ...details } = preview;
    const record = { generated_by: "mcpee", kind: "predecessor-archive", version: 1, id, base,
      state: "preparing", ...details, created_at: new Date().toISOString(),
      moves: moves.map(move => ({ ...move, to: `${base}/original/${move.from}` })) };
    try {
      writeRecord(root, record);
    } catch (error) {
      try {
        fs.rmdirSync(projectPath(root, base));
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Archive setup failed; inspect ${base}.`);
      }
      throw error;
    }
    try {
      for (const move of record.moves) {
        assertInventory(root, move, false);
        ensureDirectory(root, path.posix.dirname(move.to));
        if (fs.existsSync(projectPath(root, move.to))) throw new Error(`Archive destination already exists: ${move.to}`);
        fs.renameSync(projectPath(root, move.from), projectPath(root, move.to));
        assertInventory(root, move, true);
      }
      const after = api.featureStatus(root, record.successor);
      if (!after.specification_approved || after.reviews.specification.sha256 !== record.successor_sha256 ||
          after.reviews.plan.sha256 !== record.successor_plan_sha256 ||
          after.reviews.tasks.sha256 !== record.successor_tasks_sha256 ||
          record.successor_artifacts.some(item =>
            JSON.stringify(inventory(root, item.path)) !== JSON.stringify(item.files))) {
        throw new Error("Successor changed during archival.");
      }
      const links = record.moves.map(move => `- [${move.from}](original/${move.from.split("/").map(encodeURIComponent).join("/")}${move.from.startsWith("docs/specifications/reviewed/") ? "/lifecycle.json" : move.from.endsWith(`/${record.slug}`) ? "/spec.md" : ""})`);
      fs.writeFileSync(projectPath(root, `${base}/README.md`), [
        "# Previous specification / Especificacion anterior", "",
        `Archived predecessor: ${record.slug}; successor: ${record.successor}.`,
        "The original approval and files are preserved. Archiving is not formal supersession.",
        "Restore this archive before using an interrupted session that predates the move.",
        "Original relative links to sources outside this archive may require restoration.", "", ...links, "",
      ].join("\n"), { flag: "wx" });
      record.state = "archived";
      writeRecord(root, record);
    } catch (error) {
      try {
        restoreMoves(root, record);
        record.state = "restored";
        writeRecord(root, record);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `Archive incomplete; preserve ${base} and use archive restore.`);
      }
      throw error;
    }
    let catalog;
    try {
      catalog = refreshAfterArchive(root);
    } catch (error) {
      throw new Error(`Archive persisted at ${base}, but navigation or retrieval refresh failed: ${error.message}`, { cause: error });
    }
    return { status: "archived", predecessor: record.slug, successor: record.successor,
      history: `${base}/README.md`, blocked_sessions: record.blocked_sessions.length,
      ...(catalog.status === "preserved" ? { warning: `Owner-edited ${catalog.path} was preserved and may contain historical paths.` } : {}) };
  });
}

function restoreArchive(root, { slug }) {
  if (!slugPattern.test(slug || "")) throw new Error("A valid archived specification ID is required.");
  const api = require("./lifecycle");
  return api.withProjectAdmission(root, "specification archive restoration", "specification-archive-restore", () => {
    const matches = activeArchives(root).filter(item => item.slug === slug);
    if (matches.length !== 1) throw new Error(`Expected one active archive for ${slug}; found ${matches.length}.`);
    interruptedSessions(root);
    const record = matches[0];
    record.state = "restoring";
    writeRecord(root, record);
    restoreMoves(root, record);
    const status = api.featureStatus(root, slug);
    if (!status.specification_approved || status.reviews.specification.sha256 !== record.predecessor_sha256) {
      throw new Error(`Restored specification ${slug} does not match its original approval; preserve ${record.base} for recovery.`);
    }
    record.state = "restored";
    writeRecord(root, record);
    let catalog;
    try {
      catalog = refreshAfterArchive(root);
    } catch (error) {
      throw new Error(`Archive was restored, but navigation or retrieval refresh failed: ${error.message}`, { cause: error });
    }
    return { status: "restored", predecessor: slug, history: `${record.base}/README.md`,
      ...(catalog.status === "preserved" ? { warning: `Owner-edited ${catalog.path} was preserved and may contain historical paths.` } : {}) };
  });
}

module.exports = { activeArchives, previewArchive, archivePredecessor, restoreArchive };
