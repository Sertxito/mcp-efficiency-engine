"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const MAX_RESULTS = 30;

async function inspectRepository(projectRoot, { signal } = {}) {
  const { stdout } = await exec("git", [
    "--no-pager", "-c", "core.fsmonitor=false", "status",
    "--porcelain=v2", "-z", "--branch", "--ahead-behind", "--no-renames",
    "--untracked-files=all", "--ignore-submodules=dirty",
  ], {
    cwd: projectRoot,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal,
  });
  const result = {
    branch: null, head: null, upstream: null, ahead: null, behind: null,
    tracked_changes: 0, staged_changes: 0, conflicts: 0,
    tracked_deletions: { count: 0, paths: [] },
    untracked: { count: 0, groups: [], other_count: 0 },
    remote_checked: false,
    scope: "Local worktree and cached upstream only. Ignored files and nested submodule dirt are not included. Groups are an inventory, not ignore or staging recommendations.",
  };
  const groups = new Map();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("# branch.head ")) result.branch = entry.slice(14);
    else if (entry.startsWith("# branch.oid ")) result.head = entry.slice(13);
    else if (entry.startsWith("# branch.upstream ")) result.upstream = entry.slice(18);
    else if (entry.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(entry);
      if (match) [result.ahead, result.behind] = match.slice(1).map(Number);
    } else if (entry.startsWith("? ")) {
      const parts = entry.slice(2).split("/");
      const group = parts.length > 2 ? parts.slice(0, 2).join("/") + "/"
        : parts.length === 2 ? parts[0] + "/" : "(root files)";
      groups.set(group, (groups.get(group) || 0) + 1);
      result.untracked.count++;
    } else if (entry.startsWith("u ")) {
      result.conflicts++;
      result.tracked_changes++;
    } else if (entry.startsWith("1 ")) {
      const match = /^1 (\S{2})(?: \S+){6} ([\s\S]+)$/.exec(entry);
      if (!match) throw new Error("Unrecognized Git status entry.");
      const [, status, file] = match;
      result.tracked_changes++;
      if (status[0] !== ".") result.staged_changes++;
      if (status.includes("D")) {
        result.tracked_deletions.count++;
        if (result.tracked_deletions.paths.length < MAX_RESULTS) result.tracked_deletions.paths.push(file);
      }
    } else if (!entry.startsWith("# ")) {
      throw new Error("Unrecognized Git status record.");
    }
  }
  if (result.branch === null || result.head === null) throw new Error("Git did not return branch status.");
  result.untracked.groups = [...groups].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_RESULTS).map(([path, count]) => ({ path, count }));
  result.untracked.other_count = result.untracked.count - result.untracked.groups.reduce((sum, group) => sum + group.count, 0);
  return result;
}

module.exports = { inspectRepository };
