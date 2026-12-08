/**
 * Controlled Local Write Tools (`fs_write`, `fs_patch`) + Deterministic Unified Diff Generator.
 * Zero runtime dependencies.
 *
 * Security invariants:
 * - BOTH `fs_write` and `fs_patch` are strictly `risk: "write"` (NEVER exposed in `none`/`readonly`,
 *   NEVER auto-executed even in `turbo`, always parked in `WAITING_HUMAN` with Unified Diff preview).
 * - Enforces strict `wsRoot` containment even for non-existent target files (resolving deepest
 *   existing parent via `realpathSync` and rejecting ANY symlink along the path).
 * - Hard-blocks all `isDeniedCredentialPath` targets (`.env*`, `.git/config`, `.ssh/`, `*.pem`, etc.)
 *   — NEVER writable even with human approval.
 * - Writes atomically (`tmp` in same directory, `0o644` non-executable, `fsyncSync`, `renameSync`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ToolSandboxError,
  getDeniedCredentialReason,
} from "./sandbox.mjs";

export const NEW_FILE_SENTINEL = "__NEW_FILE__";
export const MAX_WRITE_BYTES = 262_144; // 256 KiB

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function splitDiffLines(text) {
  if (text === null || text === undefined || text === "") return [];
  const norm = String(text).replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineOps(beforeLines, afterLines) {
  const n = beforeLines.length;
  const m = afterLines.length;

  // Trim identical prefix & suffix first to keep DP tiny and fast
  let prefix = 0;
  while (prefix < n && prefix < m && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = beforeLines.slice(prefix, n - suffix);
  const midB = afterLines.slice(prefix, m - suffix);
  const ops = [];

  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: " ", line: beforeLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  if (midA.length === 0 && midB.length === 0) {
    // Identical
  } else if (midA.length * midB.length <= 250_000) {
    // Classic deterministic LCS DP on middle changed span
    const rows = midA.length;
    const cols = midB.length;
    const dp = new Int32Array((rows + 1) * (cols + 1));
    const stride = cols + 1;

    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midA[i] === midB[j]) {
        ops.push({ type: " ", line: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: "-", line: midA[i], oldLine: prefix + i + 1, newLine: null });
        i += 1;
      } else {
        ops.push({ type: "+", line: midB[j], oldLine: null, newLine: prefix + j + 1 });
        j += 1;
      }
    }
    while (i < rows) {
      ops.push({ type: "-", line: midA[i], oldLine: prefix + i + 1, newLine: null });
      i += 1;
    }
    while (j < cols) {
      ops.push({ type: "+", line: midB[j], oldLine: null, newLine: prefix + j + 1 });
      j += 1;
    }
  } else {
    // Large file fallback: emit changed middle as single delete+insert block
    for (let i = 0; i < midA.length; i += 1) {
      ops.push({ type: "-", line: midA[i], oldLine: prefix + i + 1, newLine: null });
    }
    for (let j = 0; j < midB.length; j += 1) {
      ops.push({ type: "+", line: midB[j], oldLine: null, newLine: prefix + j + 1 });
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = n - suffix + k;
    const newIdx = m - suffix + k;
    ops.push({ type: " ", line: beforeLines[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  return ops;
}

/**
 * Deterministic Unified Diff generator (`--- a/<rel>`, `+++ b/<rel>`, `@@ -a,b +c,d @@`).
 * Returns a bounded string with truncation notice if line count exceeds `maxLines`.
 */
export function buildUnifiedDiff(
  relPath,
  beforeText,
  afterText,
  { maxLines = 160, contextLines = 3 } = {}
) {
  const safeMax = Math.max(12, Number(maxLines) || 160);
  const ctx = Math.max(0, Math.min(10, Number(contextLines) ?? 3));
  const normRel = String(relPath || "file").replace(/\\/g, "/");
  const isNewFile = beforeText === null || beforeText === undefined;

  const beforeLines = isNewFile ? [] : splitDiffLines(beforeText);
  const afterLines = splitDiffLines(afterText);

  const out = [
    isNewFile ? "--- /dev/null" : `--- a/${normRel}`,
    `+++ b/${normRel}`,
  ];

  if (isNewFile) {
    out.push(`@@ -0,0 +1,${afterLines.length} @@`);
    for (const line of afterLines) {
      out.push(`+${line}`);
    }
  } else {
    const ops = computeLineOps(beforeLines, afterLines);
    const changedIndices = [];
    for (let i = 0; i < ops.length; i += 1) {
      if (ops[i].type !== " ") changedIndices.push(i);
    }

    if (changedIndices.length === 0) {
      out.push("@@ -0,0 +0,0 @@");
      out.push(" (no changes)");
    } else {
      const hunks = [];
      let hStart = Math.max(0, changedIndices[0] - ctx);
      let hEnd = Math.min(ops.length - 1, changedIndices[0] + ctx);

      for (let k = 1; k < changedIndices.length; k += 1) {
        const nextStart = Math.max(0, changedIndices[k] - ctx);
        const nextEnd = Math.min(ops.length - 1, changedIndices[k] + ctx);
        if (nextStart <= hEnd + 1) {
          hEnd = Math.max(hEnd, nextEnd);
        } else {
          hunks.push([hStart, hEnd]);
          hStart = nextStart;
          hEnd = nextEnd;
        }
      }
      hunks.push([hStart, hEnd]);

      for (const [start, end] of hunks) {
        const slice = ops.slice(start, end + 1);
        let oldStart = 0;
        let oldCount = 0;
        let newStart = 0;
        let newCount = 0;

        for (const op of slice) {
          if (op.type === " " || op.type === "-") {
            if (oldStart === 0 && op.oldLine !== null) oldStart = op.oldLine;
            oldCount += 1;
          }
          if (op.type === " " || op.type === "+") {
            if (newStart === 0 && op.newLine !== null) newStart = op.newLine;
            newCount += 1;
          }
        }
        if (oldStart === 0) oldStart = 1;
        if (newStart === 0) newStart = 1;

        out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (const op of slice) {
          out.push(`${op.type}${op.line}`);
        }
      }
    }
  }

  if (out.length > safeMax) {
    const omitted = out.length - safeMax;
    return [...out.slice(0, safeMax), `... [TRUNCATED: ${omitted} diff lines omitted]`].join("\n");
  }
  return out.join("\n");
}

function countDiffStats(beforeText, afterText) {
  const isNewFile = beforeText === null || beforeText === undefined;
  const beforeLines = isNewFile ? [] : splitDiffLines(beforeText);
  const afterLines = splitDiffLines(afterText);
  if (isNewFile) {
    return { addedLines: afterLines.length, removedLines: 0, isNewFile: true };
  }
  const ops = computeLineOps(beforeLines, afterLines);
  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === "+") addedLines += 1;
    else if (op.type === "-") removedLines += 1;
  }
  return { addedLines, removedLines, isNewFile: false };
}

/**
 * Resolve and validate a writable workspace path, including non-existent new file targets.
 * - Rejects paths escaping `wsRoot` (lexical + `realpathSync` on deepest existing parent).
 * - Rejects ANY symlink along the target path or parent chain.
 * - Hard-blocks all `isDeniedCredentialPath` targets (NEVER writable even with approval).
 */
export function resolveWritableWorkspacePath(wsRoot, relPath) {
  if (typeof wsRoot !== "string" || !wsRoot.trim()) {
    throw new ToolSandboxError("MISSING_WORKSPACE", "Workspace root is required for write tools.");
  }
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new ToolSandboxError("INVALID_TOOL_ARGS", "Target path must be a non-empty string.");
  }
  const raw = relPath.trim();
  if (raw.includes("\0")) {
    throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", "Target path contains NUL byte.");
  }
  if (raw.startsWith("-")) {
    throw new ToolSandboxError("INVALID_TOOL_ARGS", 'Target path must not start with "-".');
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(wsRoot);
  } catch {
    throw new ToolSandboxError("FORBIDDEN_WORKSPACE_ROOT", "Workspace root does not exist.");
  }

  const candidate = path.resolve(realRoot, raw);
  const lexicalRel = path.relative(realRoot, candidate);
  if (!lexicalRel || lexicalRel === "." || lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    throw new ToolSandboxError(
      "PATH_SANDBOX_BLOCKED",
      `Write target escapes or equals workspace root: ${raw}`,
      { target: raw }
    );
  }

  // Walk every segment from realRoot downward: reject any symlink along the chain
  const segments = lexicalRel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  let deepestExisting = realRoot;
  let missingIndex = segments.length;

  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    let lstat = null;
    try {
      lstat = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        missingIndex = i;
        break;
      }
      throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", `Cannot inspect path segment: ${err?.message || String(err)}`);
    }

    if (lstat.isSymbolicLink()) {
      throw new ToolSandboxError(
        "SYMLINK_WRITE_DENIED",
        `Refused to write through symlink: ${segments.slice(0, i + 1).join("/")}`
      );
    }

    const isLast = i === segments.length - 1;
    if (!isLast && !lstat.isDirectory()) {
      throw new ToolSandboxError(
        "NOT_A_DIRECTORY",
        `Parent path segment is not a directory: ${segments.slice(0, i + 1).join("/")}`
      );
    }
    if (isLast && !lstat.isFile()) {
      throw new ToolSandboxError(
        "NOT_A_REGULAR_FILE",
        `Write target exists and is not a regular file: ${lexicalRel}`
      );
    }
    deepestExisting = cur;
  }

  const exists = missingIndex === segments.length;
  const parentExisting = exists ? path.dirname(deepestExisting) : deepestExisting;
  const parentReal = fs.realpathSync(parentExisting);
  const parentRel = path.relative(realRoot, parentReal);
  if (parentRel !== "" && (parentRel.startsWith("..") || path.isAbsolute(parentRel))) {
    throw new ToolSandboxError(
      "PATH_SANDBOX_BLOCKED",
      `Resolved parent directory escapes workspace root: ${raw}`
    );
  }

  const remainingSegments = exists ? [segments[segments.length - 1]] : segments.slice(missingIndex);
  const targetPath = path.join(parentReal, ...remainingSegments);
  const relPosix = path.relative(realRoot, targetPath).replace(/\\/g, "/");

  if (!relPosix || relPosix === "." || relPosix.startsWith("..") || path.isAbsolute(relPosix)) {
    throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", `Target escapes workspace boundary: ${raw}`);
  }

  const deniedReason = getDeniedCredentialReason(targetPath, relPosix);
  if (deniedReason) {
    throw new ToolSandboxError(
      "CREDENTIAL_PATH_DENIED",
      `Write denied to credential/secret path (${deniedReason}): ${relPosix}`,
      { relPath: relPosix, reason: deniedReason }
    );
  }

  return {
    targetPath,
    relPath: relPosix,
    exists,
    parentDir: path.dirname(targetPath),
    parentExists: missingIndex >= segments.length - 1,
  };
}

function readExistingUtf8AndHash(targetPath) {
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(targetPath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new ToolSandboxError("NOT_A_REGULAR_FILE", "Target is not a regular file.");
    }
    if (st.size > MAX_WRITE_BYTES * 4) {
      throw new ToolSandboxError(
        "WRITE_FILE_TOO_LARGE",
        `Existing file exceeds editable size ceiling (${st.size} bytes).`
      );
    }
    const buf = fs.readFileSync(fd);
    if (buf.subarray(0, 8192).includes(0)) {
      throw new ToolSandboxError("BINARY_FILE_UNSUPPORTED", "Refused to edit binary file (NUL byte detected).");
    }
    return {
      text: buf.toString("utf8"),
      sha256: sha256Hex(buf),
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function applyPatchEdits(beforeText, args) {
  const edits = [];
  if (Array.isArray(args.edits) && args.edits.length > 0) {
    for (let i = 0; i < args.edits.length; i += 1) {
      const item = args.edits[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new ToolSandboxError("INVALID_TOOL_ARGS", `edits[${i}] must be an object { target, replacement }.`);
      }
      for (const k of Object.keys(item)) {
        if (k !== "target" && k !== "replacement") {
          throw new ToolSandboxError("INVALID_TOOL_ARGS", `Unexpected key "${k}" in edits[${i}].`);
        }
      }
      if (typeof item.target !== "string" || item.target.length === 0) {
        throw new ToolSandboxError("INVALID_TOOL_ARGS", `edits[${i}].target must be a non-empty string.`);
      }
      if (typeof item.replacement !== "string") {
        throw new ToolSandboxError("INVALID_TOOL_ARGS", `edits[${i}].replacement must be a string.`);
      }
      edits.push({ target: item.target, replacement: item.replacement });
    }
  } else if (typeof args.target === "string" && args.target.length > 0) {
    if (typeof args.replacement !== "string") {
      throw new ToolSandboxError("INVALID_TOOL_ARGS", "fs_patch requires string replacement when target is provided.");
    }
    edits.push({ target: args.target, replacement: args.replacement });
  } else {
    throw new ToolSandboxError(
      "INVALID_TOOL_ARGS",
      "fs_patch requires either { target, replacement } or non-empty edits: [{ target, replacement }]."
    );
  }

  let current = beforeText;
  const replaceAll = Boolean(args.replace_all);

  for (let i = 0; i < edits.length; i += 1) {
    const { target, replacement } = edits[i];
    const idx = current.indexOf(target);
    if (idx === -1) {
      throw new ToolSandboxError(
        "PATCH_TARGET_NOT_FOUND",
        `Patch edit #${i + 1} target text was not found verbatim in file.`
      );
    }
    if (replaceAll) {
      current = current.split(target).join(replacement);
    } else {
      current = current.slice(0, idx) + replacement + current.slice(idx + target.length);
    }
  }

  return { afterText: current, editCount: edits.length };
}

/**
 * Validate a write/patch request and compute Unified Diff preview + baseFileHashes BEFORE parking
 * in WAITING_HUMAN (so invalid/missing patch targets fail fast without interrupting the human).
 */
export function buildWriteApprovalPreview(toolName, args = {}, wsRoot) {
  if (toolName !== "fs_write" && toolName !== "fs_patch") {
    throw new ToolSandboxError("UNKNOWN_WRITE_TOOL", `Unsupported write preview tool: ${toolName}`);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new ToolSandboxError("INVALID_TOOL_ARGS", `${toolName} args must be a JSON object.`);
  }

  const resolved = resolveWritableWorkspacePath(wsRoot, args.path);
  let beforeText = null;
  let beforeHash = NEW_FILE_SENTINEL;
  let afterText = "";

  if (toolName === "fs_write") {
    if (typeof args.content !== "string") {
      throw new ToolSandboxError("INVALID_TOOL_ARGS", "fs_write requires string content.");
    }
    if (args.content.includes("\0")) {
      throw new ToolSandboxError("BINARY_FILE_UNSUPPORTED", "fs_write content must not contain NUL bytes.");
    }
    const contentBytes = Buffer.byteLength(args.content, "utf8");
    if (contentBytes > MAX_WRITE_BYTES) {
      throw new ToolSandboxError(
        "WRITE_CONTENT_TOO_LARGE",
        `fs_write content (${contentBytes} B) exceeds maximum ${MAX_WRITE_BYTES} B.`
      );
    }
    const createDirs = args.create_dirs !== false;
    if (!resolved.parentExists && !createDirs) {
      throw new ToolSandboxError(
        "PARENT_DIR_NOT_FOUND",
        `Parent directory does not exist and create_dirs is false: ${resolved.relPath}`
      );
    }
    if (resolved.exists) {
      const existing = readExistingUtf8AndHash(resolved.targetPath);
      beforeText = existing.text;
      beforeHash = existing.sha256;
    }
    afterText = args.content;
  } else {
    // fs_patch
    if (!resolved.exists) {
      throw new ToolSandboxError(
        "PATH_NOT_FOUND",
        `Cannot patch non-existent file: ${resolved.relPath}`
      );
    }
    const existing = readExistingUtf8AndHash(resolved.targetPath);
    beforeText = existing.text;
    beforeHash = existing.sha256;
    const patched = applyPatchEdits(beforeText, args);
    afterText = patched.afterText;
    const afterBytes = Buffer.byteLength(afterText, "utf8");
    if (afterBytes > MAX_WRITE_BYTES) {
      throw new ToolSandboxError(
        "WRITE_CONTENT_TOO_LARGE",
        `Patched file (${afterBytes} B) exceeds maximum ${MAX_WRITE_BYTES} B.`
      );
    }
  }

  const preview = buildUnifiedDiff(resolved.relPath, beforeText, afterText, { maxLines: 160 });
  const stats = countDiffStats(beforeText, afterText);
  const baseFileHashes = { [resolved.relPath]: beforeHash };
  const affectedFiles = [resolved.relPath];
  const afterSha256 = sha256Hex(Buffer.from(afterText, "utf8"));

  return {
    ok: true,
    tool: toolName,
    relPath: resolved.relPath,
    targetPath: resolved.targetPath,
    parentDir: resolved.parentDir,
    parentExists: resolved.parentExists,
    isNewFile: !resolved.exists,
    preview,
    baseFileHashes,
    affectedFiles,
    stats,
    afterText,
    afterSha256,
  };
}

function writeFileAtomicNonExec(targetPath, contentStr) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `.war-write-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  const buf = Buffer.from(contentStr, "utf8");
  const fd = fs.openSync(tmpPath, "wx", 0o644);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(tmpPath, 0o644);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  fs.renameSync(tmpPath, targetPath);
  return {
    bytesWritten: buf.length,
    sha256: sha256Hex(buf),
  };
}

/**
 * Create the 2 controlled local write tools (`fs_write`, `fs_patch`), both strictly `risk: "write"`.
 */
export function createBuiltinWriteTools({ wsRoot } = {}) {
  if (!wsRoot) return [];

  const fsWriteTool = {
    name: "fs_write",
    description: "Create or overwrite a UTF-8 text file inside the workspace (<= 256 KiB). ALWAYS requires human approval with Unified Diff preview.",
    risk: "write",
    schema: {
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 512, allowLeadingDash: false },
        content: { type: "string", maxLength: MAX_WRITE_BYTES, allowLeadingDash: true },
        create_dirs: { type: "boolean", default: true },
      },
    },
    async execute(args) {
      const plan = buildWriteApprovalPreview("fs_write", args, wsRoot);
      if (!plan.parentExists && args.create_dirs !== false) {
        fs.mkdirSync(plan.parentDir, { recursive: true });
      }
      // Re-resolve after directory creation to guarantee zero symlink race
      const rechecked = resolveWritableWorkspacePath(wsRoot, args.path);
      const written = writeFileAtomicNonExec(rechecked.targetPath, plan.afterText);
      const diffSummary = `${plan.isNewFile ? "created" : "updated"} ${plan.relPath} (+${plan.stats.addedLines}/-${plan.stats.removedLines} lines, ${written.bytesWritten} B)`;
      return {
        ok: true,
        path: plan.relPath,
        bytes_written: written.bytesWritten,
        sha256: written.sha256,
        is_new_file: plan.isNewFile,
        diff_summary: diffSummary,
        text: `fs_write succeeded: ${diffSummary} (sha256=${written.sha256.slice(0, 12)})`,
        truncated: false,
        redactionsCount: 0,
        kinds: [],
      };
    },
  };

  const fsPatchTool = {
    name: "fs_patch",
    description: "Apply exact search-and-replace edit(s) to an existing UTF-8 file inside the workspace. ALWAYS requires human approval with Unified Diff preview.",
    risk: "write",
    schema: {
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 512, allowLeadingDash: false },
        target: { type: "string", minLength: 1, maxLength: MAX_WRITE_BYTES, allowLeadingDash: true },
        replacement: { type: "string", maxLength: MAX_WRITE_BYTES, allowLeadingDash: true },
        edits: { type: "array", maxItems: 20 },
        replace_all: { type: "boolean", default: false },
      },
    },
    async execute(args) {
      const plan = buildWriteApprovalPreview("fs_patch", args, wsRoot);
      const rechecked = resolveWritableWorkspacePath(wsRoot, args.path);
      const written = writeFileAtomicNonExec(rechecked.targetPath, plan.afterText);
      const diffSummary = `patched ${plan.relPath} (+${plan.stats.addedLines}/-${plan.stats.removedLines} lines, ${written.bytesWritten} B)`;
      return {
        ok: true,
        path: plan.relPath,
        bytes_written: written.bytesWritten,
        sha256: written.sha256,
        is_new_file: false,
        diff_summary: diffSummary,
        text: `fs_patch succeeded: ${diffSummary} (sha256=${written.sha256.slice(0, 12)})`,
        truncated: false,
        redactionsCount: 0,
        kinds: [],
      };
    },
  };

  return [fsWriteTool, fsPatchTool];
}
