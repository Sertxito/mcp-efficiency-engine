"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { projectPath, ensureDirectory } = require("./brownfield");
const { SPEC_ROOT, STATES, featureDirectories } = require("./storage");
const { renameAtomicSync } = require("../../core/src/atomic-file");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function removeEmptyDirectories(root, relative) {
  const filename = projectPath(root, relative);
  if (!fs.existsSync(filename)) return;
  for (const entry of fs.readdirSync(filename, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirectories(root, `${relative}/${entry.name}`);
  }
  if (!fs.readdirSync(filename).length) fs.rmdirSync(filename);
}

function rebaseMarkdown(root, content, from, to, relocate) {
  return content.replace(/(\]\()([^)\s]+)(\))/g, (match, start, link, end) => {
    if (/^(?:[a-z]+:|#|\/)/i.test(link)) return match;
    const [reference, fragment] = link.split("#", 2);
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), decodeURIComponent(reference)));
    projectPath(root, resolved);
    const rebased = path.posix.relative(path.posix.dirname(to), relocate(resolved));
    return `${start}${rebased.split("/").map(encodeURIComponent).join("/")}${fragment ? `#${fragment}` : ""}${end}`;
  });
}

function relocateDocuments(root, from, to, { destinations = [], rewriteJson = false } = {}) {
  const originals = new Map();
  const collect = relative => {
    for (const entry of fs.readdirSync(projectPath(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      const filename = projectPath(root, file);
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile()) originals.set(file, fs.readFileSync(filename));
      else throw new Error(`Unsupported artifact in documentation migration: ${file}`);
    }
  };
  collect(from);
  const relocate = file => {
    const mapping = [[from, to], ...destinations].find(([source]) => file === source || file.startsWith(`${source}/`));
    return mapping ? `${mapping[1]}${file.slice(mapping[0].length)}` : file;
  };
  const rewritePaths = value => {
    if (typeof value === "string") return relocate(value);
    if (Array.isArray(value)) return value.map(rewritePaths);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewritePaths(item)]));
    return value;
  };
  const outputs = new Map([...originals].map(([file, bytes]) => {
    const target = relocate(file);
    const markdownRelocate = reference => ["specs/README.md", "specs/MCPEE.md"].includes(reference)
      ? require("./lifecycle").navigationTarget(root) : relocate(reference);
    const content = file.endsWith(".md") ? Buffer.from(rebaseMarkdown(root, bytes.toString("utf8"), file, target, markdownRelocate))
      : rewriteJson && file.endsWith(".json") ? Buffer.from(json(rewritePaths(JSON.parse(bytes.toString("utf8"))))) : bytes;
    return [target, content];
  }));
  for (const [file, bytes] of outputs) {
    const filename = projectPath(root, file);
    if (fs.existsSync(filename) && !fs.readFileSync(filename).equals(bytes)) {
      throw new Error(`Documentation migration conflicts with existing content: ${file}`);
    }
  }
  const reportPath = `.mcpee/reports/specification-moves/${crypto.randomUUID()}.json`;
  const created = [];
  try {
    for (const [file, bytes] of outputs) {
      if (fs.existsSync(projectPath(root, file))) continue;
      ensureDirectory(root, path.posix.dirname(file));
      fs.writeFileSync(projectPath(root, file), bytes, { flag: "wx" });
      created.push(file);
    }
    ensureDirectory(root, path.posix.dirname(reportPath));
    fs.writeFileSync(projectPath(root, reportPath), json({
      generated_by: "mcpee", kind: "documentation-migration", from, to, authority_granted: false,
      moved_at: new Date().toISOString(),
      files: [...originals].map(([file, bytes]) => ({
        from: file, to: relocate(file), previous_sha256: hash(bytes), sha256: hash(outputs.get(relocate(file))),
      })),
    }), { flag: "wx" });
    created.push(reportPath);
    for (const [file, bytes] of originals) {
      if (!fs.readFileSync(projectPath(root, file)).equals(bytes)) throw new Error(`Documentation changed during migration: ${file}`);
    }
  } catch (error) {
    for (const file of created.reverse()) fs.unlinkSync(projectPath(root, file));
    removeEmptyDirectories(root, to);
    throw error;
  }
  for (const file of originals.keys()) fs.unlinkSync(projectPath(root, file));
  removeEmptyDirectories(root, from);
  return { path: to, status: "moved-preserving-evidence", report: reportPath };
}

function relocateFeature(root, slug, state) {
  if (!STATES.includes(state)) throw new Error(`Unknown specification document state: ${state}`);
  const lifecycleApi = require("./lifecycle");
  const initial = lifecycleApi.readFeature(root, slug);
  const destination = `${SPEC_ROOT}/${state}/${slug}`;
  const hasAtomicChildren = featureDirectories(root).some(item => item.directory.startsWith(`${initial.directory}/.atomic/`));
  if (initial.lifecycle.pending_successor && initial.directory !== destination &&
      !hasAtomicChildren && !(initial.directory.includes("/.atomic/") && initial.lifecycle.proposal_lineage)) {
    throw new Error(`Cannot relocate ${slug} while its successor is pending: relocation would invalidate the predecessor lineage.`);
  }
  lifecycleApi.migrateReviewHistory(root, slug);
  const before = lifecycleApi.featureStatus(root, slug);
  const { directory, manifest, lifecycle } = lifecycleApi.readFeature(root, slug);
  const previousSpecificationPaths = lifecycleApi.reviewPaths(root, slug, "specification");
  if (directory.includes("/.atomic/") && lifecycle.proposal_lineage) {
    if (state === "approved" && !before.specification_approved) {
      throw new Error("Only explicit specification approval can establish documentary authority; passing checks do not approve requirements.");
    }
    return before;
  }
  const atomicChildren = fs.existsSync(projectPath(root, `${directory}/.atomic`)) &&
    featureDirectories(root).some(item => item.directory.startsWith(`${directory}/.atomic/`));
  if (directory === destination && (!atomicChildren || before.document_state === state)) return before;
  if (state === "approved" && !before.specification_approved) {
    throw new Error("Only explicit specification approval can establish documentary authority; passing checks do not approve requirements.");
  }
  if (atomicChildren) {
    if (before.document_state === state) return before;
    const lifecyclePath = projectPath(root, `${directory}/lifecycle.json`);
    const previous = fs.readFileSync(lifecyclePath);
    if (JSON.stringify(JSON.parse(previous)) !== JSON.stringify(lifecycle)) {
      throw new Error(`Specification changed during state transition: ${slug}`);
    }
    lifecycle.bundle_state = state;
    lifecycle.transitions = [...(lifecycle.transitions || []), {
      from: before.document_state, to: state, at: new Date().toISOString(),
      reason: state === "approved" ? "explicit-specification-approval" : "specification-review",
      ...(state === "approved" ? { reviewer: lifecycle.approvals.specification.reviewer } : {}),
    }];
    const temporary = `${lifecyclePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, json(lifecycle), { flag: "wx" });
      if (!fs.readFileSync(lifecyclePath).equals(previous)) throw new Error(`Specification changed during state transition: ${slug}`);
      renameAtomicSync(temporary, lifecyclePath);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    return lifecycleApi.featureStatus(root, slug);
  }
  if (fs.existsSync(projectPath(root, destination))) throw new Error(`Specification destination already exists: ${destination}`);
  const originals = new Map();
  const collect = relative => {
    for (const entry of fs.readdirSync(projectPath(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`;
      const filename = projectPath(root, file);
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile()) originals.set(file, fs.readFileSync(filename));
      else throw new Error(`Unsupported artifact in specification relocation: ${file}`);
    }
  };
  collect(directory);
  for (const item of manifest.cases) {
    if (item.path.startsWith(`${directory}/`)) continue;
    if (!require("./storage").isOwnedNumberedCase(root, slug, item)) {
      throw new Error(`Canonical case ${item.id} is outside its feature.`);
    }
    originals.set(item.path, fs.readFileSync(projectPath(root, item.path)));
  }
  const relocate = file => file.startsWith(`${directory}/`) ? `${destination}${file.slice(directory.length)}`
    : ["specs/README.md", "specs/MCPEE.md"].includes(file) ? lifecycleApi.navigationTarget(root) : file;
  const outputs = new Map();
  for (const [file, bytes] of originals) {
    const target = relocate(file);
    if (!file.endsWith(".md") || file.startsWith(`${directory}/history/`)) {
      outputs.set(target, bytes);
      continue;
    }
    const content = rebaseMarkdown(root, bytes.toString("utf8"), file, target, relocate);
    outputs.set(target, Buffer.from(content));
  }
  const outputBytes = file => outputs.get(file) || fs.readFileSync(projectPath(root, file));
  manifest.index = relocate(manifest.index);
  if (manifest.document) manifest.document = relocate(manifest.document);
  for (const item of manifest.cases) {
    const original = originals.get(item.path);
    item.path = relocate(item.path);
    const updated = hash(outputBytes(item.path));
    if (hash(original) === item.sha256) item.sha256 = updated;
    else if (updated === item.sha256) throw new Error(`Specification relocation would revive a stale case: ${item.path}`);
  }
  if (manifest.index_sha256) {
    const previousIndex = previousSpecificationPaths[1];
    const updated = hash(outputs.get(manifest.index));
    if (hash(originals.get(previousIndex)) === manifest.index_sha256) manifest.index_sha256 = updated;
    else if (updated === manifest.index_sha256) throw new Error(`Specification relocation would revive a stale index: ${manifest.index}`);
  }
  outputs.set(`${destination}/manifest.json`, Buffer.from(json(manifest)));
  const digest = stage => {
    const paths = stage === "specification"
      ? [`${destination}/manifest.json`, manifest.index, ...manifest.cases.map(item => item.path),
        `${destination}/decisions.json`, `${destination}/decisions.md`, ...(manifest.document ? [manifest.document] : [])]
      : [`${destination}/${stage}.md`, ...(outputs.has(`${destination}/${stage}.json`) ? [`${destination}/${stage}.json`] : [])];
    return hash(JSON.stringify(paths.map(file => {
      return [file, hash(outputBytes(file))];
    })));
  };
  const digests = { specification: digest("specification") };
  for (const stage of ["plan", "tasks"]) {
    const file = `${destination}/${stage}.json`;
    if (outputs.has(file)) {
      const document = JSON.parse(outputs.get(file).toString("utf8"));
      if (document.specification_sha256 === before.reviews.specification.sha256) document.specification_sha256 = digests.specification;
      if (stage === "tasks" && document.plan_sha256 === before.reviews.plan.sha256) document.plan_sha256 = digests.plan;
      outputs.set(file, Buffer.from(json(document)));
    }
    if (outputs.has(`${destination}/${stage}.md`)) digests[stage] = digest(stage);
  }
  const id = crypto.randomUUID();
  const reportPath = `.mcpee/reports/specification-moves/${id}.json`;
  const document = manifest.document ? JSON.parse(outputs.get(manifest.document).toString("utf8")) : null;
  const decisions = JSON.parse(outputs.get(`${destination}/decisions.json`).toString("utf8"));
  const caseTransitions = [];
  for (const item of manifest.cases) {
    const previousCase = before.case_reviews.find(review => review.id === item.id);
    const newDigest = lifecycleApi.caseReviewDigestFrom(outputBytes(item.path), document, decisions, item,
      document ? null : hash(outputs.get(manifest.index)));
    if (previousCase?.reviewed) {
      lifecycle.case_reviews ||= {};
      lifecycle.case_reviews[item.id] ||= {
        reviewer: lifecycle.document_review.reviewer, reviewed_at: lifecycle.document_review.reviewed_at,
      };
      lifecycle.case_reviews[item.id].sha256 = newDigest;
      lifecycle.case_reviews[item.id].relocation = reportPath;
    }
    const approval = lifecycle.case_approvals?.[item.id];
    if (approval) {
      if (approval.sha256 === previousCase?.sha256 && !before.drift.length) {
        approval.relocation = reportPath;
        if (newDigest !== previousCase.sha256) {
          approval.sha256 = newDigest;
          approval.relocations = [...(approval.relocations || []), reportPath];
        }
      }
      if (typeof approval.snapshot === "string") approval.snapshot = relocate(approval.snapshot);
    }
    caseTransitions.push({ id: item.id, from: previousCase.path, to: item.path,
      previous_sha256: previousCase.sha256, sha256: newDigest });
  }
  for (const approval of lifecycle.case_approval_history || []) {
    if (typeof approval.snapshot === "string") approval.snapshot = relocate(approval.snapshot);
  }
  if (lifecycle.document_review?.sha256 === before.reviews.specification.sha256) {
    lifecycle.document_review.sha256 = digests.specification;
    lifecycle.document_review.relocation = reportPath;
  }
  for (const stage of ["specification", "plan", "tasks"]) {
    if (!before.reviews[stage].approved) continue;
    const approval = lifecycle.approvals[stage];
    approval.sha256 = digests[stage];
    if (stage !== "specification") approval.specification_sha256 = digests.specification;
    if (stage === "tasks") approval.plan_sha256 = digests.plan;
    approval.snapshot = relocate(approval.snapshot);
    approval.relocation = reportPath;
  }
  for (const approval of lifecycle.approval_history || []) {
    if (typeof approval.snapshot === "string") approval.snapshot = relocate(approval.snapshot);
  }
  const verificationPath = `${destination}/verification.json`;
  if (before.implementation_verified && outputs.has(verificationPath)) {
    const verification = JSON.parse(outputs.get(verificationPath).toString("utf8"));
    for (const stage of ["specification", "plan", "tasks"]) verification[`${stage}_sha256`] = digests[stage];
    for (const file of verification.files) {
      const target = relocate(file.path);
      if (target !== file.path || outputs.has(target) && hash(outputs.get(target)) !== file.sha256) {
        file.path = target;
        file.sha256 = hash(outputBytes(target));
      }
    }
    outputs.set(verificationPath, Buffer.from(json(verification)));
  }
  lifecycle.transitions = [...(lifecycle.transitions || []), {
    from: before.document_state, to: state, at: new Date().toISOString(), report: reportPath,
    reason: state === "approved" ? "explicit-specification-approval" : "specification-review",
    ...(state === "approved" ? { reviewer: lifecycle.approvals.specification.reviewer } : {}),
  }];
  outputs.set(`${destination}/lifecycle.json`, Buffer.from(json(lifecycle)));
  const specificationPaths = [`${destination}/manifest.json`, manifest.index,
    ...manifest.cases.map(item => item.path).filter(file => file !== manifest.index),
    `${destination}/decisions.json`, `${destination}/decisions.md`, ...(manifest.document ? [manifest.document] : [])];
  const specificationArtifacts = previousSpecificationPaths.map((file, index) => ({
    from: file, to: specificationPaths[index],
    previous_sha256: hash(originals.get(file)), sha256: hash(outputBytes(specificationPaths[index])),
  }));
  if (hash(JSON.stringify(specificationArtifacts.map(file => [file.from, file.previous_sha256]))) !==
      before.reviews.specification.sha256) {
    throw new Error(`Specification changed during relocation: ${slug}`);
  }
  for (const record of require("./supersession").readSupersessions(root)) {
    if (![record.previous.feature, record.successor.feature].includes(slug)) continue;
    if (!require("./supersession").supersessionFor(root, record.previous.number)?.current) {
      throw new Error(`Supersession evidence for ${slug} is stale; reconcile it before relocation.`);
    }
  }
  const report = {
    generated_by: "mcpee", kind: "specification-relocation", id, feature: slug,
    from: directory, to: destination, moved_at: new Date().toISOString(),
    authority_granted: false, authority_preserved: before.authoritative,
    previous_reviews: before.reviews, implementation_verified: before.implementation_verified,
    cases: caseTransitions, specification_artifacts: specificationArtifacts,
    files: [...originals].filter(([file]) => file !== `${directory}/lifecycle.json`).map(([file, bytes]) => ({
      from: file, to: relocate(file), previous_sha256: hash(bytes), sha256: hash(outputs.get(relocate(file))),
    })),
  };
  lifecycle.transitions.at(-1).report_sha256 = hash(json(report));
  outputs.set(`${destination}/lifecycle.json`, Buffer.from(json(lifecycle)));
  ensureDirectory(root, ".mcpee/reports/specification-moves");
  const created = [], replaced = [], removed = [];
  const replace = (file, bytes) => {
    const filename = projectPath(root, file);
    const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, bytes, { flag: "wx" });
      renameAtomicSync(temporary, filename);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  };
  let updated;
  try {
    for (const [file, bytes] of originals) {
      if (!fs.readFileSync(projectPath(root, file)).equals(bytes)) throw new Error(`Specification changed during relocation: ${file}`);
    }
    for (const [file, contents] of outputs) {
      ensureDirectory(root, path.posix.dirname(file));
      if (originals.has(file)) {
        if (!fs.readFileSync(projectPath(root, file)).equals(originals.get(file))) throw new Error(`Specification changed during relocation: ${file}`);
        if (!contents.equals(originals.get(file))) {
          replace(file, contents);
          replaced.push(file);
        }
      } else {
        fs.writeFileSync(projectPath(root, file), contents, { flag: "wx" });
        created.push(file);
      }
    }
    fs.writeFileSync(projectPath(root, reportPath), json(report), { flag: "wx" });
    created.push(reportPath);
    for (const [file, bytes] of originals) {
      const expected = replaced.includes(file) ? outputs.get(file) : bytes;
      if (!fs.readFileSync(projectPath(root, file)).equals(expected)) throw new Error(`Specification changed during relocation: ${file}`);
    }
    for (const file of originals.keys()) {
      if (relocate(file) === file) continue;
      fs.unlinkSync(projectPath(root, file));
      removed.push(file);
    }
    removeEmptyDirectories(root, directory);
    updated = lifecycleApi.featureStatus(root, slug);
  } catch (error) {
    try {
      for (const file of removed.reverse()) {
        ensureDirectory(root, path.posix.dirname(file));
        fs.writeFileSync(projectPath(root, file), originals.get(file), { flag: "wx" });
      }
      for (const file of replaced.reverse()) replace(file, originals.get(file));
      for (const file of created.reverse()) fs.unlinkSync(projectPath(root, file));
      removeEmptyDirectories(root, destination);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Specification relocation failed and rollback was incomplete.");
    }
    throw error;
  }
  return updated;
}

module.exports = { relocateFeature, relocateDocuments, rebaseMarkdown };
