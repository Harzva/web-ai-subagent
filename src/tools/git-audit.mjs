/**
 * Lightweight Workspace Git Audit helpers (`captureWorkspaceBaseline`, `computeWorkspaceChanges`).
 * Zero runtime dependencies. Works cleanly for both Git repositories and non-Git workspaces.
 */

import { execFile } from "node:child_process";

function runGit(args, wsRoot, timeoutMs = 3000) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd: wsRoot,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

function parsePorcelainStatus(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    // Handle rename lines: "old -> new"
    const arrowIdx = filePath.indexOf(" -> ");
    if (arrowIdx !== -1) {
      filePath = filePath.slice(arrowIdx + 4).trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath) {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

/**
 * Capture workspace Git baseline before a tool-enabled run starts.
 */
export async function captureWorkspaceBaseline(wsRoot) {
  if (!wsRoot || typeof wsRoot !== "string") {
    return { gitAvailable: false, head: null, dirtyFiles: [] };
  }
  const check = await runGit(["rev-parse", "--is-inside-work-tree"], wsRoot, 3000);
  if (!check.ok || check.stdout.trim() !== "true") {
    return { gitAvailable: false, head: null, dirtyFiles: [] };
  }

  const [headRes, statusRes] = await Promise.all([
    runGit(["rev-parse", "--short", "HEAD"], wsRoot, 3000),
    runGit(["status", "--porcelain", "-uall"], wsRoot, 3000),
  ]);

  const head = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;
  const dirtyFiles = statusRes.ok
    ? parsePorcelainStatus(statusRes.stdout).map((e) => e.path).sort()
    : [];

  return {
    gitAvailable: true,
    head,
    dirtyFiles,
  };
}

/**
 * Compute audited workspace file changes after a run or approved write tool execution.
 * Combines explicit `writtenRecords` with live `git status --porcelain` & `git diff --stat`.
 */
export async function computeWorkspaceChanges(wsRoot, baseline = null, writtenRecords = []) {
  const createdSet = new Set();
  const modifiedSet = new Set();
  const records = Array.isArray(writtenRecords) ? writtenRecords : [];

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const rel = String(rec.path || rec.relPath || "").trim().replace(/\\/g, "/");
    if (!rel) continue;
    if (rec.is_new_file || rec.isNewFile) {
      createdSet.add(rel);
    } else {
      modifiedSet.add(rel);
    }
  }

  // If a file was created and later patched in the same job, keep it in `created`
  for (const c of createdSet) {
    modifiedSet.delete(c);
  }

  const gitAvailable = Boolean(baseline?.gitAvailable);
  let diffStat = null;

  if (gitAvailable && wsRoot) {
    const baselineDirty = new Set(Array.isArray(baseline?.dirtyFiles) ? baseline.dirtyFiles : []);
    const [statusRes, diffRes] = await Promise.all([
      runGit(["status", "--porcelain", "-uall"], wsRoot, 3000),
      runGit(["diff", "--stat"], wsRoot, 3000),
    ]);

    if (statusRes.ok) {
      const currentEntries = parsePorcelainStatus(statusRes.stdout);
      for (const entry of currentEntries) {
        if (baselineDirty.has(entry.path) && !createdSet.has(entry.path) && !modifiedSet.has(entry.path)) {
          continue; // Pre-existing dirty file untouched by this job
        }
        if (entry.status === "??" || entry.status.includes("A")) {
          if (!modifiedSet.has(entry.path)) createdSet.add(entry.path);
        } else {
          if (!createdSet.has(entry.path)) modifiedSet.add(entry.path);
        }
      }
    }

    if (diffRes.ok && diffRes.stdout.trim()) {
      diffStat = diffRes.stdout.trim().slice(0, 4000);
    }
  }

  const created = Array.from(createdSet).sort();
  const modified = Array.from(modifiedSet).sort();

  if (!diffStat && (created.length > 0 || modified.length > 0)) {
    const parts = [];
    if (created.length > 0) parts.push(`${created.length} created`);
    if (modified.length > 0) parts.push(`${modified.length} modified`);
    diffStat = `${created.length + modified.length} file(s) changed (${parts.join(", ")})`;
  }

  return {
    git_available: gitAvailable,
    head_before: baseline?.head || null,
    created,
    modified,
    diff_stat: diffStat,
    write_count: records.length,
  };
}
