"use strict";

const fs = require("node:fs");
const { projectPath } = require("./brownfield");

const SPEC_ROOT = "docs/specifications";
const STATES = ["proposed", "reviewed", "approved"];
const CURRENT_CASES = `${SPEC_ROOT}/current`;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function rootDirectories(root) {
  return [...STATES.map(state => `${SPEC_ROOT}/${state}`), "specs"].flatMap(parent => {
    if (!fs.existsSync(projectPath(root, parent))) return [];
    return fs.readdirSync(projectPath(root, parent), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && slugPattern.test(entry.name) &&
        ![...STATES, "readme"].includes(entry.name))
      .map(entry => ({ slug: entry.name, directory: `${parent}/${entry.name}` }));
  });
}

function atomicDirectories(root, parents = rootDirectories(root)) {
  return parents.flatMap(({ directory }) => {
    const parent = `${directory}/.atomic`;
    if (!fs.existsSync(projectPath(root, parent))) return [];
    return fs.readdirSync(projectPath(root, parent), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && slugPattern.test(entry.name) &&
        fs.existsSync(projectPath(root, `${parent}/${entry.name}/manifest.json`)))
      .map(entry => ({ slug: entry.name, directory: `${parent}/${entry.name}` }));
  });
}

function workspace(slug, root) {
  if (typeof slug !== "string" || !slugPattern.test(slug) ||
      [...STATES, "readme"].includes(slug)) {
    throw new Error("Specification ID must be a lowercase descriptive slug, not an internal directory name.");
  }
  const candidates = [...STATES.map(state => `${SPEC_ROOT}/${state}/${slug}`), `specs/${slug}`];
  const existing = root ? candidates.filter(directory =>
    fs.existsSync(projectPath(root, `${directory}/spec.md`)) ||
    fs.existsSync(projectPath(root, `${directory}/manifest.json`))) : [];
  if (root && /^(?:a|espec)\d+-/.test(slug)) {
    existing.push(...atomicDirectories(root).filter(item => item.slug === slug).map(item => item.directory));
  }
  if (existing.length > 1) throw new Error(`Specification ${slug} exists in multiple states: ${existing.join(", ")}. Reconcile the duplicate before continuing.`);
  if (root && !existing.length) {
    const archived = require("./archive").activeArchives(root).find(item => item.slug === slug);
    if (archived) throw new Error(`Specification ${slug} is archived at ${archived.base}; restore it before using its previous paths.`);
  }
  return existing[0] || `${SPEC_ROOT}/proposed/${slug}`;
}

function featureDirectories(root) {
  const parents = rootDirectories(root);
  return [...parents.filter(({ directory }) => fs.existsSync(projectPath(root, `${directory}/spec.md`))),
    ...atomicDirectories(root, parents)];
}

function currentBundlePath(root, slug, directory, file) {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^(?:${SPEC_ROOT}/(?:${STATES.join("|")})|specs)/${escaped}(/.*)?$`).exec(file);
  if (!match) return file;
  let rest = match[1] || "";
  if (/^\/reviews(?:\/|$)/.test(rest) && !fs.existsSync(projectPath(root, `${directory}/reviews`)) &&
      fs.existsSync(projectPath(root, `${directory}/history`))) rest = rest.replace(/^\/reviews/, "/history");
  return `${directory}${rest}`;
}

function numberedCasePath(id, name) {
  const prefix = /^(ESPEC|P|R|A)\d+$/.exec(id)?.[1];
  if (!prefix || typeof name !== "string" || !slugPattern.test(name)) {
    throw new Error("Invalid numbered specification case path.");
  }
  const parent = prefix === "ESPEC" ? CURRENT_CASES
    : `${SPEC_ROOT}/${{ P: "proposed", R: "reviewed", A: "approved" }[prefix]}`;
  return `${parent}/${id} - ${name}.md`;
}

function isOwnedNumberedCase(root, slug, item) {
  const entry = require("./proposal-identities").identityIndex(root).get(`${slug}\0${item.id}`);
  if (!entry || typeof item.path !== "string" || typeof item.name !== "string") return false;
  return ["P", "R", "A", "ESPEC"].some(prefix =>
    item.path === numberedCasePath(require("./proposal-identities").proposalId(entry.number, prefix), item.name));
}

module.exports = { SPEC_ROOT, STATES, workspace, featureDirectories, rootDirectories, atomicDirectories, currentBundlePath,
  numberedCasePath, isOwnedNumberedCase };
