"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function isCurrentSourceDocument(projectRoot, document) {
  if (!document || typeof document.source_path !== "string" ||
      typeof document.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(document.sha256)) return false;
  const root = path.resolve(projectRoot);
  const sourcePath = document.source_path.replace(/\\/g, "/");
  if (path.posix.isAbsolute(sourcePath) || /^[A-Za-z]:\//.test(sourcePath) || sourcePath.startsWith("//")) return false;
  const absolute = path.resolve(root, ...sourcePath.split("/"));
  const relative = path.relative(root, absolute);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return false;

  let current = root;
  const segments = relative.split(path.sep).filter(Boolean);
  try {
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = fs.lstatSync(current, { bigint: true });
      if (stat.isSymbolicLink() || (index < segments.length - 1 && !stat.isDirectory())) return false;
    }
    const stat = fs.statSync(absolute, { bigint: true });
    if (!stat.isFile()) return false;
    if (Number.isSafeInteger(document.size_bytes) &&
        typeof document.mtime_ns === "string" && typeof document.ctime_ns === "string" &&
        stat.size === BigInt(document.size_bytes) &&
        stat.mtimeNs.toString() === document.mtime_ns &&
        stat.ctimeNs.toString() === document.ctime_ns) return true;

    const digest = crypto.createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
    return digest === document.sha256;
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR", "EINVAL"].includes(error.code)) return false;
    throw error;
  }
}

module.exports = { isCurrentSourceDocument };
