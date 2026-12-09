/**
 * Unified, sandboxed file & folder mounting + zero-dependency ZIP archiver for web-ai-subagent v2.6.0.
 * Zero runtime dependencies. Node 22+ ESM.
 *
 * Security invariants:
 * - Reuses `src/safety/sandbox.mjs`, `src/tools/sandbox.mjs`, and `src/tools/redactor.mjs`.
 * - Hard-forbids `/` (drive roots), `$HOME`, OS/Library dirs, internal `$stateDir`,
 *   and credential directories (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`).
 * - Canonicalizes every directory & child entry via `fs.realpathSync` to block symlink escape.
 * - Filters out `.env*`, `*.pem`, `*.key`, `.git/`, `node_modules/`, FIFOs/sockets, and oversized binaries.
 * - Enforces max file count, max single file size, and max total bytes.
 * - Scrubs accidental inline secrets via `redactSecrets()` when staging text copies / ZIP archives.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { getRealHome, resolveStateDir } from "./config/paths.mjs";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_FILE_BYTES,
  getDefaultAllowedRoots,
  isSubPath,
  validateSandboxedFilePath,
} from "./safety/sandbox.mjs";
import { getDeniedCredentialReason } from "./tools/sandbox.mjs";
import { redactSecrets } from "./tools/redactor.mjs";
import { PreconditionError } from "./run-spec.mjs";

export const DEFAULT_MAX_FOLDER_FILES = 120;
export const DEFAULT_MAX_FOLDER_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_MAX_FOLDER_SINGLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_MAX_BINARY_FILE_BYTES = 1 * 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_FOLDER_DEPTH = 10;
export const DEFAULT_DIRECT_UPLOAD_MAX_FILES = 6;
export const DEFAULT_DIRECT_UPLOAD_MAX_BYTES = 512 * 1024; // 512 KiB

export const IGNORED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".idea",
  ".vscode",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  "coverage",
  ".turbo",
  ".parcel-cache",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
  "pods",
  "deriveddata",
]);

const CREDENTIAL_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker"]);
const SAFE_DOTFILES = new Set([".gitignore", ".dockerignore", ".editorconfig"]);
const IGNORED_FILE_NAMES = new Set([".ds_store", "thumbs.db"]);

// --- Zero-dependency CRC-32 & standard PKZIP encoder ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const yr = Math.max(1980, Math.min(2107, date.getFullYear()));
  const mo = date.getMonth() + 1;
  const da = date.getDate();
  const hr = date.getHours();
  const mi = date.getMinutes();
  const se = Math.floor(date.getSeconds() / 2);
  const dosTime = (hr << 11) | (mi << 5) | se;
  const dosDate = ((yr - 1980) << 9) | (mo << 5) | da;
  return { dosTime, dosDate };
}

/**
 * Create a standards-compliant PKZIP archive Buffer with zero external dependencies.
 *
 * @param {Array<{ name: string, data: Buffer | string, mtime?: Date }>} entries
 * @returns {Buffer}
 */
export function createZipBuffer(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = String(entry.name || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!cleanName || cleanName.includes("..")) continue;
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data ?? ""), "utf8");
    const checksum = crc32(rawBuf);

    let compBuf = rawBuf;
    let method = 0; // stored
    if (rawBuf.length > 0) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        compBuf = deflated;
        method = 8; // deflate
      }
    }

    const { dosTime, dosDate } = toDosTimeDate(entry.mtime instanceof Date ? entry.mtime : new Date());
    const flags = 0x0800; // UTF-8 filename encoding

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, compBuf);

    // Central Directory File Header (46 bytes + filename)
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4); // version made by
    cdfh.writeUInt16LE(20, 6); // version needed
    cdfh.writeUInt16LE(flags, 8);
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt16LE(dosTime, 12);
    cdfh.writeUInt16LE(dosDate, 14);
    cdfh.writeUInt32LE(checksum, 16);
    cdfh.writeUInt32LE(compBuf.length, 20);
    cdfh.writeUInt32LE(rawBuf.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30); // extra len
    cdfh.writeUInt16LE(0, 32); // comment len
    cdfh.writeUInt16LE(0, 34); // disk start
    cdfh.writeUInt16LE(0, 36); // internal attrs
    cdfh.writeUInt32LE(0, 38); // external attrs
    cdfh.writeUInt32LE(offset, 42); // relative offset of LFH

    centralParts.push(cdfh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const entryCount = centralParts.length / 2;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

// --- Path & Folder Security Validation ---

function resolveRealOrAbs(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function sanitizeArchiveSlug(rawName) {
  const cleaned = String(rawName || "folder")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "folder";
}

function isBufferBinary(buf) {
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Validate a directory path for mounting (`--dir`, `--folder`, or `--file <dir>`).
 * Strictly blocks `/`, `$HOME`, OS/Library directories, credential directories,
 * internal `$stateDir`, symlink escapes, and out-of-root paths.
 */
export function validateMountedDirPath(rawDir, opts = {}) {
  const errCode = opts.errorCode || "ERR_FILE_INVALID";
  if (typeof rawDir !== "string" || !rawDir.trim()) {
    throw new PreconditionError(errCode, "Directory path must be a non-empty string.");
  }
  const trimmed = rawDir.trim();
  if (trimmed.includes("\0")) {
    throw new PreconditionError(errCode, "Directory path contains NUL byte.");
  }

  const realHome = getRealHome();
  const expanded =
    trimmed === "~"
      ? realHome
      : trimmed.startsWith("~/")
        ? path.join(realHome, trimmed.slice(2))
        : trimmed;
  const absCandidate = path.resolve(expanded);

  let realPath;
  try {
    realPath = fs.realpathSync(absCandidate);
  } catch {
    throw new PreconditionError(errCode, `Directory not found or inaccessible: ${rawDir}`);
  }

  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw new PreconditionError(errCode, `Unable to stat directory: ${rawDir}`);
  }

  if (!stat.isDirectory()) {
    throw new PreconditionError(errCode, `Path is not a directory: ${rawDir}`);
  }

  const parsedRoot = path.parse(realPath).root;
  if (realPath === parsedRoot || realPath === "/") {
    throw new PreconditionError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Refusing to mount filesystem root "${realPath}".`
    );
  }

  const forbiddenHomes = new Set([resolveRealOrAbs(os.homedir()), resolveRealOrAbs(realHome)]);
  if (forbiddenHomes.has(realPath)) {
    throw new PreconditionError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Refusing to mount home directory "${realPath}". Point --dir/--folder to a specific project subdirectory.`
    );
  }

  const stateDir = resolveStateDir(opts.stateDir);
  const stateRealRoot = resolveRealOrAbs(stateDir);
  const stagingRoot = resolveRealOrAbs(path.join(stateDir, "staging"));
  const inStaging = isSubPath(realPath, stagingRoot);
  if (!inStaging && isSubPath(realPath, stateRealRoot)) {
    throw new PreconditionError(
      errCode,
      `Access denied to internal state directory: ${rawDir}`
    );
  }

  const deniedPrefixes = [
    path.join(realHome, "Library"),
    path.join(realHome, ".ssh"),
    path.join(realHome, ".aws"),
    path.join(realHome, ".gnupg"),
    path.join(realHome, ".kube"),
    path.join(realHome, ".docker"),
    path.join(realHome, ".config", "gcloud"),
    "/etc",
    "/private/etc",
    "/private/var/db",
    "/System",
    "/usr/sbin",
    "/sbin",
  ].map(resolveRealOrAbs);

  for (const denied of deniedPrefixes) {
    if (isSubPath(realPath, denied)) {
      throw new PreconditionError(
        errCode,
        `Access denied to sensitive system/credential directory: ${rawDir}`
      );
    }
  }

  const parts = realPath.split(path.sep).filter(Boolean);
  for (const seg of parts) {
    if (CREDENTIAL_DIR_NAMES.has(seg.toLowerCase())) {
      throw new PreconditionError(
        errCode,
        `Access denied to sensitive credential directory (${seg}): ${rawDir}`
      );
    }
  }

  const credReason = getDeniedCredentialReason(realPath, path.basename(realPath));
  if (credReason) {
    throw new PreconditionError(
      errCode,
      `Access denied to credential directory (${credReason}): ${rawDir}`
    );
  }

  if (opts.enforceAllowedRoots && !inStaging) {
    const allowedRoots = opts.allowedRoots || getDefaultAllowedRoots({ stateDir, extraDirs: opts.extraDirs });
    const ok = allowedRoots.some((root) => isSubPath(realPath, root));
    if (!ok) {
      throw new PreconditionError(
        errCode,
        `Directory path is outside allowed roots (configure --allow-dir or WAR_ALLOWED_ROOTS): ${rawDir}`
      );
    }
  }

  return {
    path: realPath,
    name: path.basename(realPath),
    kind: "directory",
    staged: inStaging,
  };
}

/**
 * Inspect whether a path is a file or directory and validate it through the appropriate sandbox.
 */
export function validateLocalAttachmentPath(rawPath, opts = {}) {
  const errCode = opts.errorCode || "ERR_FILE_INVALID";
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new PreconditionError(errCode, "Attachment path must be a non-empty string.");
  }
  const trimmed = rawPath.trim();
  const realHome = getRealHome();
  const expanded =
    trimmed === "~"
      ? realHome
      : trimmed.startsWith("~/")
        ? path.join(realHome, trimmed.slice(2))
        : trimmed;
  const absCandidate = path.resolve(expanded);

  let isDir = false;
  try {
    const real = fs.realpathSync(absCandidate);
    const st = fs.statSync(real);
    isDir = st.isDirectory();
  } catch {
    // Let validateSandboxedFilePath produce the canonical error
    isDir = false;
  }

  if (isDir) {
    return validateMountedDirPath(rawPath, opts);
  }
  const fileInfo = validateSandboxedFilePath(rawPath, {
    ...opts,
    errorCode: errCode,
  });
  return {
    ...fileInfo,
    kind: "file",
  };
}

/**
 * Recursively scan a validated directory with strict symlink-escape, credential-denylist,
 * build-artifact filtering, binary size cap, max file count, and max total bytes enforcement.
 */
export function scanDirectoryForMount(rawDir, opts = {}) {
  const dirInfo = validateMountedDirPath(rawDir, opts);
  const realRoot = dirInfo.path;

  const maxFiles = Math.max(1, Number(opts.maxFiles) || DEFAULT_MAX_FOLDER_FILES);
  const maxTotalBytes = Math.max(1, Number(opts.maxTotalBytes) || DEFAULT_MAX_FOLDER_BYTES);
  const maxSingleFileBytes = Math.max(
    1,
    Math.min(MAX_FILE_BYTES, Number(opts.maxSingleFileBytes) || DEFAULT_MAX_FOLDER_SINGLE_FILE_BYTES)
  );
  const maxBinaryFileBytes = Math.max(
    1,
    Math.min(maxSingleFileBytes, Number(opts.maxBinaryFileBytes) || DEFAULT_MAX_BINARY_FILE_BYTES)
  );
  const maxDepth = Math.max(1, Number(opts.maxDepth) || DEFAULT_MAX_FOLDER_DEPTH);

  const files = [];
  const skipped = [];
  const visitedDirs = new Set([realRoot]);
  let totalBytes = 0;
  let truncated = false;

  const walk = (currentDir, depth) => {
    if (depth > maxDepth) {
      const rel = path.relative(realRoot, currentDir).replace(/\\/g, "/") || ".";
      skipped.push({ relPath: rel, reason: "max_depth_exceeded" });
      truncated = true;
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const name = entry.name;
      const nameLower = name.toLowerCase();
      const childAbs = path.join(currentDir, name);
      const relPath = path.relative(realRoot, childAbs).replace(/\\/g, "/");

      if (IGNORED_FILE_NAMES.has(nameLower)) {
        skipped.push({ relPath, reason: "ignored_system_file" });
        continue;
      }

      // Check lstat first so symlinks are explicitly inspected and bounded via realpathSync
      let lstat;
      try {
        lstat = fs.lstatSync(childAbs);
      } catch {
        skipped.push({ relPath, reason: "unreadable_entry" });
        continue;
      }

      let realChild = childAbs;
      let stat = lstat;
      if (lstat.isSymbolicLink()) {
        try {
          realChild = fs.realpathSync(childAbs);
          stat = fs.statSync(realChild);
        } catch {
          skipped.push({ relPath, reason: "symlink_escape" });
          continue;
        }
        if (!isSubPath(realChild, realRoot)) {
          skipped.push({ relPath, reason: "symlink_escape" });
          continue;
        }
      } else {
        try {
          realChild = fs.realpathSync(childAbs);
        } catch {
          skipped.push({ relPath, reason: "unreadable_entry" });
          continue;
        }
        if (!isSubPath(realChild, realRoot)) {
          skipped.push({ relPath, reason: "symlink_escape" });
          continue;
        }
      }

      // Always enforce Stage-1 credential denylist (NEVER relaxed)
      const credReason = getDeniedCredentialReason(realChild, relPath);
      if (credReason) {
        skipped.push({ relPath, reason: `credential_denied:${credReason}` });
        continue;
      }

      if (stat.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(nameLower) || CREDENTIAL_DIR_NAMES.has(nameLower)) {
          skipped.push({ relPath: `${relPath}/`, reason: "ignored_dir" });
          continue;
        }
        if (name.startsWith(".") && !opts.allowHidden) {
          skipped.push({ relPath: `${relPath}/`, reason: "hidden_dir" });
          continue;
        }
        if (visitedDirs.has(realChild)) {
          skipped.push({ relPath: `${relPath}/`, reason: "symlink_cycle" });
          continue;
        }
        visitedDirs.add(realChild);
        walk(realChild, depth + 1);
        continue;
      }

      if (!stat.isFile()) {
        skipped.push({ relPath, reason: "non_regular_file" });
        continue;
      }

      if (name.startsWith(".") && !opts.allowHidden && !SAFE_DOTFILES.has(nameLower)) {
        skipped.push({ relPath, reason: "hidden_file" });
        continue;
      }

      if (stat.size > maxSingleFileBytes) {
        skipped.push({ relPath, reason: "file_too_large" });
        truncated = true;
        continue;
      }

      // Probe first 8 KiB for NUL bytes to identify binary files
      let isBinary = false;
      try {
        const probeSize = Math.min(stat.size, 8192);
        if (probeSize > 0) {
          const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
          const fd = fs.openSync(realChild, openFlags);
          try {
            const fst = fs.fstatSync(fd);
            if (!fst.isFile()) {
              skipped.push({ relPath, reason: "non_regular_file" });
              continue;
            }
            const buf = Buffer.allocUnsafe(probeSize);
            const n = fs.readSync(fd, buf, 0, probeSize, 0);
            isBinary = isBufferBinary(buf.subarray(0, n));
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch {
        skipped.push({ relPath, reason: "unreadable_entry" });
        continue;
      }

      if (isBinary && stat.size > maxBinaryFileBytes) {
        skipped.push({ relPath, reason: "oversized_binary" });
        truncated = true;
        continue;
      }

      if (files.length >= maxFiles) {
        skipped.push({ relPath, reason: "max_file_count_exceeded" });
        truncated = true;
        continue;
      }

      if (totalBytes + stat.size > maxTotalBytes) {
        skipped.push({ relPath, reason: "max_total_bytes_exceeded" });
        truncated = true;
        continue;
      }

      totalBytes += stat.size;
      files.push({
        realPath: realChild,
        relPath,
        size: stat.size,
        isBinary,
        mtime: stat.mtime,
      });
    }
  };

  walk(realRoot, 0);

  const result = {
    root: realRoot,
    name: dirInfo.name,
    files,
    skipped,
    totalBytes,
    truncated,
  };
  result.treeMarkdown = buildFolderTreeMarkdown(result);
  return result;
}

function formatHumanBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KiB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MiB`;
}

export function buildFolderTreeMarkdown(scan) {
  const lines = [
    `# Mounted Folder Summary: \`${scan.name}/\``,
    "",
    `- **Included files**: ${scan.files.length} (${formatHumanBytes(scan.totalBytes)})`,
    `- **Filtered / skipped entries**: ${scan.skipped.length}`,
    `- **Truncated by limits**: ${scan.truncated ? "yes" : "no"}`,
    "- **Security filter**: `.env*`, `.ssh/`, `.aws/`, `*.pem`, `*.key`, `.git/`, `node_modules/`, symlink escapes, and oversized binaries are strictly excluded; text copies are scrubbed by Stage-2 secret redactor.",
    "",
    "## Included Files",
    "",
  ];

  if (scan.files.length === 0) {
    lines.push("_(No eligible files found after security filtering.)_");
  } else {
    for (const f of scan.files) {
      lines.push(`- \`${f.relPath}\` (${formatHumanBytes(f.size)}${f.isBinary ? ", binary" : ""})`);
    }
  }

  if (scan.skipped.length > 0) {
    lines.push("", "## Filtered / Excluded Summary", "");
    const reasonCounts = new Map();
    for (const s of scan.skipped) {
      reasonCounts.set(s.reason, (reasonCounts.get(s.reason) || 0) + 1);
    }
    for (const [reason, count] of Array.from(reasonCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`- \`${reason}\`: ${count}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function readRedactedFileData(fileInfo) {
  const raw = fs.readFileSync(fileInfo.realPath);
  if (fileInfo.isBinary) {
    return { data: raw, redactionsCount: 0 };
  }
  const text = raw.toString("utf8");
  const scrubbed = redactSecrets(text);
  if (scrubbed.redactionsCount > 0) {
    return {
      data: Buffer.from(scrubbed.text, "utf8"),
      redactionsCount: scrubbed.redactionsCount,
    };
  }
  return { data: raw, redactionsCount: 0 };
}

/**
 * Prepare platform-aware upload staging for a single directory.
 *
 * - Gemini / Gemini Plus:
 *   - If `mode === "task"` and `localBridge !== "off"`, prefers native local bridge folder path
 *     while also staging a fallback bundle (`TREE.md` + filtered files or `.zip`).
 *   - Otherwise stages `TREE.md` + key source files (small text folders) or filtered `.zip`.
 * - ChatGPT:
 *   - Stages `TREE.md` + safely filtered `.zip` archive (for silent `setInputFiles` / `Page.fileChooserOpened`).
 * - Claude / DeepSeek:
 *   - Stages `TREE.md` + individual filtered source files for small text folders (<= 6 files, <= 512 KiB),
 *     or `TREE.md` + safely filtered `.zip` for larger folders.
 */
export function stageMountedFolder(rawDir, opts = {}) {
  const provider = String(opts.provider || "gemini").trim().toLowerCase();
  const mode = String(opts.mode || "standard").trim().toLowerCase();
  const localBridge = String(opts.localBridge || "off").trim().toLowerCase();
  const stateDir = resolveStateDir(opts.stateDir);
  const stagingBase = path.join(stateDir, "staging");
  fs.mkdirSync(stagingBase, { recursive: true });

  const scan = scanDirectoryForMount(rawDir, opts);
  const slug = sanitizeArchiveSlug(scan.name);
  const runHash = crypto
    .createHash("sha256")
    .update(`${scan.root}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`)
    .digest("hex")
    .slice(0, 12);
  const bundleDir = path.join(stagingBase, `dir-${slug}-${runHash}`);
  fs.mkdirSync(bundleDir, { recursive: true });

  const treePath = path.join(bundleDir, `${slug}-TREE.md`);
  fs.writeFileSync(treePath, scan.treeMarkdown, { mode: 0o644 });

  const directMaxFiles = Number(opts.directUploadMaxFiles) || DEFAULT_DIRECT_UPLOAD_MAX_FILES;
  const directMaxBytes = Number(opts.directUploadMaxBytes) || DEFAULT_DIRECT_UPLOAD_MAX_BYTES;
  const isSmallTextFolder =
    scan.files.length > 0 &&
    scan.files.length <= directMaxFiles &&
    scan.totalBytes <= directMaxBytes &&
    scan.files.every((f) => !f.isBinary);

  const preferNativeBridge =
    provider === "gemini" && mode === "task" && localBridge !== "off";

  // ChatGPT handles .zip + TREE.md cleanly even for small folders; Gemini/Claude/DeepSeek upload key text files directly for tiny folders.
  const useZipBundle =
    opts.forceZip === true ||
    provider === "chatgpt" ||
    !isSmallTextFolder;

  let strategy;
  if (preferNativeBridge) {
    strategy = useZipBundle
      ? "gemini_local_bridge_with_zip_fallback"
      : "gemini_local_bridge_with_files_fallback";
  } else if (provider === "chatgpt") {
    strategy = "chatgpt_tree_plus_zip";
  } else if (provider === "claude") {
    strategy = useZipBundle ? "claude_tree_plus_zip" : "claude_tree_plus_files";
  } else if (provider === "deepseek") {
    strategy = useZipBundle ? "deepseek_tree_plus_zip" : "deepseek_tree_plus_files";
  } else {
    strategy = useZipBundle ? "gemini_tree_plus_zip" : "gemini_tree_plus_files";
  }

  const stagedFiles = [treePath];
  let zipPath = null;
  let totalRedactions = 0;

  if (scan.files.length > 0) {
    if (useZipBundle) {
      const zipEntries = [
        { name: "TREE.md", data: Buffer.from(scan.treeMarkdown, "utf8") },
      ];
      for (const f of scan.files) {
        const { data, redactionsCount } = readRedactedFileData(f);
        totalRedactions += redactionsCount;
        zipEntries.push({
          name: `${slug}/${f.relPath}`,
          data,
          mtime: f.mtime,
        });
      }
      const zipBuf = createZipBuffer(zipEntries);
      if (zipBuf.length > MAX_FILE_BYTES) {
        throw new PreconditionError(
          "ERR_FILE_INVALID",
          `Packaged folder archive exceeds ${MAX_FILE_BYTES} bytes (${zipBuf.length} bytes): ${scan.name}`
        );
      }
      zipPath = path.join(bundleDir, `${slug}.zip`);
      fs.writeFileSync(zipPath, zipBuf, { mode: 0o644 });
      stagedFiles.push(zipPath);
    } else {
      const usedNames = new Set([path.basename(treePath).toLowerCase()]);
      for (const f of scan.files) {
        const { data, redactionsCount } = readRedactedFileData(f);
        totalRedactions += redactionsCount;
        let flatName = f.relPath.replace(/[\\/]+/g, "__");
        if (usedNames.has(flatName.toLowerCase())) {
          const ext = path.extname(flatName);
          const stem = ext ? flatName.slice(0, -ext.length) : flatName;
          flatName = `${stem}-${crypto.randomBytes(2).toString("hex")}${ext}`;
        }
        usedNames.add(flatName.toLowerCase());
        const outPath = path.join(bundleDir, flatName);
        fs.writeFileSync(outPath, data, { mode: 0o644 });
        stagedFiles.push(outPath);
      }
    }
  }

  return {
    source_dir: scan.root,
    name: scan.name,
    provider,
    strategy,
    native_folder_path: preferNativeBridge ? scan.root : null,
    bundle_dir: bundleDir,
    tree_path: treePath,
    zip_path: zipPath,
    staged_files: stagedFiles,
    included_count: scan.files.length,
    total_bytes: scan.totalBytes,
    skipped_count: scan.skipped.length,
    skipped: scan.skipped.slice(0, 50),
    redactions_count: totalRedactions,
    truncated: scan.truncated,
  };
}

/**
 * Prepare all attached files and mounted directories into a unified, sandbox-verified
 * staging list ready for upload.
 */
export function prepareMountedUploads({
  files = [],
  dirs = [],
  provider = "gemini",
  mode = "standard",
  localBridge = "off",
  stateDir,
  enforceAllowedRoots = false,
  allowedRoots = null,
  extraDirs = [],
  allowHidden = false,
  maxFileBytes,
  maxFiles,
  maxTotalBytes,
  forceZip = false,
} = {}) {
  const fileInputs = Array.isArray(files) ? files.filter(Boolean) : [];
  const dirInputs = Array.isArray(dirs) ? dirs.filter(Boolean) : [];

  const directFiles = [];
  const dirPathsToMount = [];
  const seenFiles = new Set();
  const seenDirs = new Set();

  const commonOpts = {
    stateDir,
    enforceAllowedRoots,
    allowedRoots,
    extraDirs,
    allowHidden,
    maxFileBytes,
  };

  for (const raw of fileInputs) {
    const info = validateLocalAttachmentPath(raw, commonOpts);
    if (info.kind === "directory") {
      if (!seenDirs.has(info.path)) {
        seenDirs.add(info.path);
        dirPathsToMount.push(info.path);
      }
    } else if (!seenFiles.has(info.path)) {
      seenFiles.add(info.path);
      directFiles.push(info);
    }
  }

  for (const rawDir of dirInputs) {
    const info = validateMountedDirPath(rawDir, commonOpts);
    if (!seenDirs.has(info.path)) {
      seenDirs.add(info.path);
      dirPathsToMount.push(info.path);
    }
  }

  const mountedDirs = [];
  const stagedUploadPaths = directFiles.map((f) => f.path);
  let totalUploadBytes = directFiles.reduce((acc, f) => acc + (Number(f.size) || 0), 0);

  for (const dirPath of dirPathsToMount) {
    const staged = stageMountedFolder(dirPath, {
      ...commonOpts,
      provider,
      mode,
      localBridge,
      maxFiles,
      maxTotalBytes,
      forceZip,
    });
    mountedDirs.push(staged);
    for (const sp of staged.staged_files) {
      if (!stagedUploadPaths.includes(sp)) {
        try {
          totalUploadBytes += fs.statSync(sp).size;
        } catch {
          // ignore
        }
        stagedUploadPaths.push(sp);
      }
    }
  }

  if (totalUploadBytes > MAX_TOTAL_FILE_BYTES) {
    throw new PreconditionError(
      "ERR_FILE_INVALID",
      `Total mounted upload size exceeds ${MAX_TOTAL_FILE_BYTES} bytes (${totalUploadBytes} bytes).`
    );
  }

  return {
    directFiles,
    mountedDirs,
    filePaths: stagedUploadPaths,
    dirPaths: dirPathsToMount,
    totalUploadBytes,
  };
}
