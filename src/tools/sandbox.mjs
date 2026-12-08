/**
 * Workspace filesystem sandbox and pre-read credential denylist for v2.3.0 Tool Bridge.
 * Zero runtime dependencies.
 *
 * Guarantees:
 * - Rejects `/` (drive roots) and `os.homedir()` as workspace roots.
 * - Uses `realpathSync` + `path.relative` containment (prevents sibling-prefix bugs
 *   like `/ws` vs `/ws-secret` and symlink escapes).
 * - Blocks exact credential artifacts pre-read (`.env*`, `.git/config`, `.ssh/`, `.aws/`,
 *   `.npmrc`, `*.pem`, etc.) WITHOUT wildcard-blocking source files like `secret-redactor.mjs`.
 * - Opens direct file reads with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies
 *   `fstatSync(fd).isFile()` (FIFO hang protection), rejects NUL-byte binaries in first 8 KiB,
 *   and reads via bounded `fs.readSync`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class ToolSandboxError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ToolSandboxError";
    this.code = code || "PATH_SANDBOX_BLOCKED";
    this.category = "PRECONDITION_ERROR";
    this.exitCode = 2;
    this.details = details;
  }
}

const DENIED_EXACT_BASENAMES = new Set([
  ".env",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "kubeconfig",
]);

const DENIED_KEY_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".kdbx",
  ".jks",
]);

const DENIED_SSH_KEY_BASENAME_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i;

const DENIED_PATH_PATTERNS = [
  { regex: /(?:^|\/)\.git\/config$/i, reason: ".git/config" },
  { regex: /(?:^|\/)\.git-credentials$/i, reason: ".git-credentials" },
  { regex: /(?:^|\/)\.ssh(?:\/|$)/i, reason: ".ssh/" },
  { regex: /(?:^|\/)\.aws(?:\/|$)/i, reason: ".aws/" },
  { regex: /(?:^|\/)\.gnupg(?:\/|$)/i, reason: ".gnupg/" },
  { regex: /(?:^|\/)\.kube(?:\/|$)/i, reason: ".kube/" },
  { regex: /(?:^|\/)\.config\/gcloud(?:\/|$)/i, reason: ".config/gcloud/" },
  { regex: /(?:^|\/)\.docker\/config\.json$/i, reason: ".docker/config.json" },
];

function normalizePosix(p) {
  return String(p || "").replace(/\\/g, "/");
}

function getDeniedReasonSingle(candidatePath) {
  const norm = normalizePosix(candidatePath);
  if (!norm) return null;

  for (const pat of DENIED_PATH_PATTERNS) {
    if (pat.regex.test(norm)) return pat.reason;
  }

  const base = path.posix.basename(norm);
  const baseLower = base.toLowerCase();

  if (DENIED_EXACT_BASENAMES.has(baseLower)) {
    return baseLower;
  }
  if (baseLower.startsWith(".env.")) {
    return ".env.*";
  }
  if (DENIED_SSH_KEY_BASENAME_RE.test(base)) {
    return "ssh private/public key";
  }
  const ext = path.posix.extname(baseLower);
  if (ext && DENIED_KEY_EXTENSIONS.has(ext)) {
    return `*${ext}`;
  }
  return null;
}

/**
 * Returns the denylist reason if a path matches an exact credential artifact, or null if allowed.
 * Intentionally does NOT wildcard-block `*secret*` or `*credentials*` source files.
 */
export function getDeniedCredentialReason(realPath, relPath = "") {
  return getDeniedReasonSingle(relPath) || getDeniedReasonSingle(realPath);
}

/**
 * Pre-read Stage-1 credential path denylist predicate.
 */
export function isDeniedCredentialPath(realPath, relPath = "") {
  return Boolean(getDeniedCredentialReason(realPath, relPath));
}

/**
 * Validate and resolve an explicit `--workspace <dir>` root.
 * Hard-rejects filesystem roots (`/`, drive roots) and `os.homedir()`.
 */
export function assertValidWorkspaceRoot(dir) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw new ToolSandboxError(
      "MISSING_WORKSPACE",
      "Workspace directory is required when workspace tools are enabled (pass --workspace <dir>)."
    );
  }
  const raw = dir.trim();
  if (raw.includes("\0")) {
    throw new ToolSandboxError("FORBIDDEN_WORKSPACE_ROOT", "Workspace path contains NUL byte.");
  }

  const expanded = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  const resolved = path.resolve(expanded);

  let wsRoot;
  try {
    wsRoot = fs.realpathSync(resolved);
  } catch {
    throw new ToolSandboxError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Workspace directory does not exist or is inaccessible: ${raw}`
    );
  }

  let stat;
  try {
    stat = fs.statSync(wsRoot);
  } catch {
    throw new ToolSandboxError("FORBIDDEN_WORKSPACE_ROOT", `Cannot stat workspace directory: ${raw}`);
  }
  if (!stat.isDirectory()) {
    throw new ToolSandboxError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Workspace path must be a directory: ${raw}`
    );
  }

  const parsedRoot = path.parse(wsRoot).root;
  if (wsRoot === parsedRoot || wsRoot === "/") {
    throw new ToolSandboxError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Filesystem root "${wsRoot}" is forbidden as a tool workspace.`
    );
  }

  let homeReal;
  try {
    homeReal = fs.realpathSync(os.homedir());
  } catch {
    homeReal = path.resolve(os.homedir());
  }
  if (wsRoot === homeReal) {
    throw new ToolSandboxError(
      "FORBIDDEN_WORKSPACE_ROOT",
      "User home directory is forbidden as a tool workspace; pass a specific project subdirectory."
    );
  }

  return wsRoot;
}

/**
 * Resolve `relPath` inside `wsRoot` using `realpathSync` + `path.relative` containment.
 * Eliminates sibling-prefix bugs (`/ws` vs `/ws-secret`) and symlink escapes.
 */
export function resolveWorkspacePath(wsRoot, relPath = ".") {
  if (typeof wsRoot !== "string" || !wsRoot.trim()) {
    throw new ToolSandboxError("MISSING_WORKSPACE", "Workspace root is not configured.");
  }
  const target = relPath === undefined || relPath === null || relPath === "" ? "." : String(relPath);
  if (target.includes("\0")) {
    throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", "Path contains NUL byte.");
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(wsRoot);
  } catch {
    throw new ToolSandboxError("FORBIDDEN_WORKSPACE_ROOT", "Workspace root no longer exists.");
  }

  const candidate = path.resolve(realRoot, target);
  let realPath;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    throw new ToolSandboxError("PATH_NOT_FOUND", `Path not found inside workspace: ${target}`);
  }

  const rel = path.relative(realRoot, realPath);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new ToolSandboxError(
      "PATH_SANDBOX_BLOCKED",
      `Path escapes workspace boundary: ${target}`,
      { target }
    );
  }

  return {
    realPath,
    relPath: rel || ".",
  };
}

/**
 * Resolve a workspace path and enforce the Stage-1 pre-read credential denylist.
 */
export function assertReadableWorkspaceFile(wsRoot, relPath) {
  const { realPath, relPath: rel } = resolveWorkspacePath(wsRoot, relPath);
  const deniedReason = getDeniedCredentialReason(realPath, rel);
  if (deniedReason) {
    throw new ToolSandboxError(
      "CREDENTIAL_PATH_DENIED",
      `Access denied to credential/secret path (${deniedReason}): ${rel}`,
      { relPath: rel, reason: deniedReason }
    );
  }
  return { realPath, relPath: rel };
}

/**
 * Bounded, FIFO-safe, symlink-safe, binary-rejecting text file reader.
 * Opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies `fstatSync(fd).isFile()`,
 * checks first 8 KiB for NUL bytes, and reads only bounded bytes via `fs.readSync`.
 */
export function readBoundedTextFile(
  realPath,
  { startLine = 1, maxLines = 150, maxBytes = 65536 } = {}
) {
  const safeStartLine = Math.max(1, Math.floor(Number(startLine) || 1));
  const safeMaxLines = Math.max(1, Math.min(2000, Math.floor(Number(maxLines) || 150)));
  const safeMaxBytes = Math.max(256, Math.min(256 * 1024, Math.floor(Number(maxBytes) || 65536)));
  // Read enough bytes to reach startLine without OOMing on multi-gigabyte files.
  const hardReadLimit = Math.min(2 * 1024 * 1024, Math.max(safeMaxBytes * 4, 256 * 1024));

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);

  let fd;
  try {
    fd = fs.openSync(realPath, openFlags);
  } catch (err) {
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      throw new ToolSandboxError("SYMLINK_NOT_ALLOWED", "Refused to open symlink directly.");
    }
    throw new ToolSandboxError("FILE_READ_FAILED", `Unable to open file: ${err?.message || String(err)}`);
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new ToolSandboxError(
        "NOT_A_REGULAR_FILE",
        "Refused to read non-regular file (FIFO, socket, device, or directory)."
      );
    }

    const chunks = [];
    let totalRead = 0;
    let reachedEof = false;
    const buf = Buffer.allocUnsafe(8192);

    while (totalRead < hardReadLimit) {
      const toRead = Math.min(buf.length, hardReadLimit - totalRead);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      } catch (err) {
        if (err && (err.code === "EAGAIN" || err.code === "EWOULDBLOCK")) {
          break;
        }
        throw err;
      }
      if (bytesRead <= 0) {
        reachedEof = true;
        break;
      }
      const slice = Buffer.from(buf.subarray(0, bytesRead));
      if (totalRead === 0 && slice.includes(0)) {
        throw new ToolSandboxError(
          "BINARY_FILE_UNSUPPORTED",
          "Refused to read binary file (NUL byte detected in first 8 KiB)."
        );
      }
      chunks.push(slice);
      totalRead += bytesRead;
    }

    const rawText = Buffer.concat(chunks, totalRead).toString("utf8");
    const allLines = rawText.split(/\r?\n/);
    const startIdx = safeStartLine - 1;
    const selected = allLines.slice(startIdx, startIdx + safeMaxLines);

    let out = "";
    let outBytes = 0;
    let linesIncluded = 0;
    let truncated = !reachedEof || startIdx + safeMaxLines < allLines.length;

    for (let i = 0; i < selected.length; i += 1) {
      const piece = (i > 0 ? "\n" : "") + selected[i];
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (outBytes + pieceBytes > safeMaxBytes) {
        const remaining = safeMaxBytes - outBytes;
        if (remaining > 0 && i === 0) {
          out = Buffer.from(piece, "utf8").subarray(0, remaining).toString("utf8");
          linesIncluded = 1;
        }
        truncated = true;
        break;
      }
      out += piece;
      outBytes += pieceBytes;
      linesIncluded += 1;
    }

    return {
      text: out,
      startLine: safeStartLine,
      endLine: linesIncluded > 0 ? safeStartLine + linesIncluded - 1 : safeStartLine,
      totalLinesRead: allLines.length,
      fileSize: st.size,
      truncated,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}
