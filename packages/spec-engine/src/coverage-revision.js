"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { projectPath } = require("./brownfield");
const { readFeature } = require("./lifecycle");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function prepare(root, { slug, decisionId, sections, evidence = [] }) {
  if (!Array.isArray(sections) || !Array.isArray(evidence) ||
      sections.some(item => !item || Object.keys(item).sort().join(",") !== "line,path,reason,status,use_cases") ||
      evidence.some(item => !item || Object.keys(item).sort().join(",") !== "case_id,line,path,quote")) {
    throw new Error("Provide coverage sections and evidence as arrays.");
  }
  sections = sections.map(item => ({ path: item.path, line: item.line, status: item.status,
    use_cases: item.use_cases, reason: item.reason }));
  evidence = evidence.map(item => ({ case_id: item.case_id, path: item.path, line: item.line, quote: item.quote }));
  const { directory, manifest } = readFeature(root, slug);
  if (manifest.document !== `${directory}/specification.json`) {
    throw new Error("Coverage correction requires a structured specification.");
  }
  const original = JSON.parse(fs.readFileSync(projectPath(root, manifest.document), "utf8"));
  const candidate = structuredClone(original);
  for (const section of sections) {
    const index = candidate.coverage.findIndex(item => item.path === section?.path && item.line === section?.line);
    if (index < 0) throw new Error("Coverage correction references an unknown source section.");
    candidate.coverage[index] = section;
  }
  for (const item of evidence) {
    const useCase = candidate.use_cases.find(entry => entry.id === item?.case_id);
    if (!useCase) throw new Error("Coverage evidence references an unknown use case.");
    useCase.evidence.push({ path: item.path, line: item.line, quote: item.quote });
  }
  const functional = require("./functional");
  const sources = functional.prepareRecordedFunctionalSources(root, manifest.sources);
  const options = { reviseCoverage: { decisionId, sections, evidence } };
  const response = JSON.stringify(candidate);
  const prepared = functional.publishFunctionalSpec(root, response, sources, { ...options, prepareOnly: true });
  if (!prepared.revision || !prepared.reconciliationPreview) {
    throw new Error("Coverage correction did not produce a reviewable revision.");
  }
  const preview = {
    feature: slug, decision_id: decisionId, answer: prepared.reconciliationPreview.answer,
    sections: sections.map(item => ({
      before: original.coverage.find(entry => entry.path === item.path && entry.line === item.line), after: item,
    })),
    evidence_additions: evidence,
    revision_sha256: prepared.revision.sha256,
    affected_paths: prepared.revision.output_sha256.filter(item => {
      const file = projectPath(root, item.path);
      return !fs.existsSync(file) || hash(fs.readFileSync(file)) !== item.sha256;
    }).map(item => item.path),
    invalidated_paths: prepared.revision.invalidated_paths,
    authorization: { requires_human_confirmation: true, grants_specification_approval: false },
  };
  return { preview: { ...preview, confirm_sha256: hash(JSON.stringify(preview)) }, response, sources, options };
}

function previewCoverageRevision(root, input) {
  return prepare(root, input).preview;
}

async function confirmCoverageRevision(root, { confirmSha256, ...input }) {
  const prepared = prepare(root, input);
  if (confirmSha256 !== prepared.preview.confirm_sha256) {
    throw new Error("The coverage correction or specification changed; inspect and confirm a new preview.");
  }
  return require("./functional").publishFunctionalSpecWithApproval(root, prepared.response, prepared.sources,
    prepared.options, async revision => {
      if (revision.sha256 !== prepared.preview.revision_sha256) {
        throw new Error("Coverage correction changed after confirmation; inspect a new preview.");
      }
      return true;
    });
}

module.exports = { previewCoverageRevision, confirmCoverageRevision };
