"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { projectPath } = require("./brownfield");
const { withIdentityLock, writeIdentities } = require("./proposal-identities");
const { moveCanonicalCases } = require("./canonical-case-moves");

const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function syncProposalViews(root, features) {
  const byFeature = new Map(features.filter(feature =>
    feature.status !== "unvalidated-manual-draft" && !feature.proposal_lineage)
    .map(feature => [feature.id, feature]));
  return withIdentityLock(root, state => {
    const obsolete = [], groups = new Map();
    for (const entry of state.entries) {
      const selected = byFeature.get(entry.feature)?.case_reviews.find(item => item.id === entry.case_id);
      if (!selected || selected.published) continue;
      if (!groups.has(entry.feature)) groups.set(entry.feature, []);
      if (!selected.proposal_id?.startsWith("ESPEC")) {
        groups.get(entry.feature).push({ case_id: entry.case_id, id: selected.proposal_id });
      }
      for (const view of [entry.view, ...(entry.view_history || [])].filter(Boolean)) {
        const file = view.archive || view.path;
        if (typeof file !== "string" ||
            !(file === entry.view?.path && /^docs\/specifications\/(?:proposed|reviewed|approved)\/proposals\/(?:P|R|A|ESPEC)\d+ - [a-z0-9-]+\.md$/.test(file) ||
              /^\.mcpee\/reports\/proposal-view-history\/[0-9a-f-]+\.md$/.test(file))) {
          throw new Error(`Invalid legacy proposal view for ${entry.feature}/${entry.case_id}.`);
        }
        const bytes = fs.readFileSync(projectPath(root, file));
        if (hash(bytes) !== view.sha256) {
          throw new Error(`Managed proposal view was edited: ${file}; preserve and reconcile it before migration.`);
        }
        obsolete.push({ file, bytes });
      }
    }
    for (const [slug, selections] of groups) {
      if (selections.length) moveCanonicalCases(root, slug, selections);
    }
    for (const [slug] of byFeature) {
      const status = require("./lifecycle").featureStatus(root, slug);
      const { manifest } = require("./lifecycle").readFeature(root, slug);
      const pending = status.case_reviews.filter(item => item.published &&
        item.path !== require("./storage").numberedCasePath(item.proposal_id,
          manifest.cases.find(entry => entry.id === item.id).name));
      if (!pending.length) continue;
      if (status.implementation_verified) {
        moveCanonicalCases(root, slug, pending.map(item => ({ case_id: item.id, id: item.proposal_id })),
          { verifiedFeaturePromotion: true });
        continue;
      }
      for (const item of pending) {
        const publication = require("./lifecycle").readFeature(root, slug).lifecycle.case_publications?.[item.id];
        if (!publication) {
          throw new Error(`Cannot relocate verified case ${slug}/${item.id}: its current implementation evidence is stale.`);
        }
        moveCanonicalCases(root, slug, [{ case_id: item.id, id: item.proposal_id }],
          { verifiedPromotion: true, references: [publication.feature] });
      }
    }
    if (obsolete.length) {
      const removed = [];
      try {
        for (const item of obsolete) {
          if (!fs.readFileSync(projectPath(root, item.file)).equals(item.bytes)) {
            throw new Error(`Managed proposal view changed during migration: ${item.file}`);
          }
          fs.unlinkSync(projectPath(root, item.file));
          removed.push(item);
        }
        for (const entry of state.entries) {
          const selected = byFeature.get(entry.feature)?.case_reviews.find(item => item.id === entry.case_id);
          if (!selected || selected.published) continue;
          if (entry.view_history?.length) {
            entry.retired_views = [...(entry.retired_views || []), ...entry.view_history.map(view => ({
              id: view.id, path: view.path, sha256: view.sha256, retired_at: view.archived_at,
            }))];
            delete entry.view_history;
          }
          if (entry.view) {
            entry.retired_views = [...(entry.retired_views || []), {
              id: entry.view.id, path: entry.view.path, sha256: entry.view.sha256,
              retired_at: new Date().toISOString(),
            }];
            delete entry.view;
          }
        }
        for (const directory of [
          "docs/specifications/proposed/proposals", "docs/specifications/reviewed/proposals",
          "docs/specifications/approved/proposals", ".mcpee/reports/proposal-view-history",
        ]) {
          const filename = projectPath(root, directory);
          if (fs.existsSync(filename) && fs.readdirSync(filename).length === 0) {
            try { fs.rmdirSync(filename); }
            catch (error) { if (error.code !== "ENOTEMPTY") throw error; }
          }
        }
        writeIdentities(root, state);
      } catch (error) {
        try {
          for (const item of removed) fs.writeFileSync(projectPath(root, item.file), item.bytes, { flag: "wx" });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Legacy view migration failed and rollback was incomplete.");
        }
        throw error;
      }
    }
    const paths = new Map();
    for (const [slug] of groups) {
      const { manifest } = require("./lifecycle").readFeature(root, slug);
      for (const item of manifest.cases) paths.set(`${slug}\0${item.id}`, { path: item.path });
    }
    return paths;
  });
}

module.exports = { syncProposalViews };
