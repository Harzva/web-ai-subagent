import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { inferArtifactKindAndMime, isIncompleteDownloadName } from "./types.mjs";

function makeArtifactError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code || "ERR_FILE_INVALID";
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

/**
 * Sanitize an untrusted artifact filename into a safe single-segment basename.
 * Never allows traversal, hidden dotfiles, control chars, or shell metacharacters.
 */
export function sanitizeArtifactFilename(rawName, fallbackName = "artifact.bin") {
  let base = String(rawName || "").trim();
  // Strip any URL query/fragment or directory prefixes
  base = base.replace(/[?#].*$/, "");
  base = base.replace(/\\/g, "/");
  base = path.posix.basename(base);
  // Remove null bytes, control chars, and unsafe filesystem characters
  base = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, "-")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .trim();

  if (!base || base === "." || base === "..") {
    return fallbackName;
  }

  // Enforce reasonable length preserving extension
  const ext = path.extname(base).slice(0, 16);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const safeStem = (stem || "artifact").slice(0, Math.max(1, 120 - ext.length));
  return `${safeStem}${ext}`;
}

/**
 * Ensure a safe, collision-free, non-escaping absolute download path strictly inside jobDownloadsDir.
 * Verifies containment via fs.realpathSync and adds -2, -3 suffixes on collision.
 */
export function ensureSafeDownloadPath(jobDownloadsDir, rawFilename) {
  fs.mkdirSync(jobDownloadsDir, { recursive: true });
  const rootReal = fs.realpathSync(jobDownloadsDir);
  const safeName = sanitizeArtifactFilename(rawFilename);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;

  for (let suffix = 1; suffix <= 999; suffix += 1) {
    const candidateName = suffix === 1 ? safeName : `${stem}-${suffix}${ext}`;
    const candidatePath = path.resolve(rootReal, candidateName);
    const rel = path.relative(rootReal, candidatePath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw makeArtifactError(
        "PATH_SANDBOX_BLOCKED",
        `Refused artifact download path outside job downloads directory: ${rawFilename}`
      );
    }
    if (!fs.existsSync(candidatePath)) {
      return {
        filename: candidateName,
        path: candidatePath,
        dir: rootReal,
      };
    }
  }

  const randName = `${stem}-${crypto.randomBytes(4).toString("hex")}${ext}`;
  const fallbackPath = path.resolve(rootReal, randName);
  return {
    filename: randName,
    path: fallbackPath,
    dir: rootReal,
  };
}

/**
 * Finalize a downloaded artifact on disk: enforce non-executable mode (0o644),
 * compute exact size_bytes & sha256, and return structured metadata for handoff.
 */
export function finalizeDownloadedFile(filePath, meta = {}) {
  const realPath = fs.realpathSync(path.resolve(String(filePath)));
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw makeArtifactError("ERR_FILE_INVALID", `Downloaded artifact is not a regular file: ${realPath}`);
  }
  // Never leave downloaded artifacts executable
  try {
    fs.chmodSync(realPath, 0o644);
  } catch {
    // non-fatal on filesystems without POSIX chmod
  }

  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(realPath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }

  const filename = path.basename(realPath);
  const inferred = inferArtifactKindAndMime(filename);

  return {
    filename,
    path: realPath,
    size_bytes: stat.size,
    sha256: hash.digest("hex"),
    kind: meta.kind || inferred.kind,
    mime: meta.mime || inferred.mime,
    source: meta.source || "browser_download",
  };
}

/**
 * List and finalize all completed regular files inside a job's downloads directory.
 */
export function listJobDownloads(jobDownloadsDir, { deduplicateBySha = false } = {}) {
  if (!jobDownloadsDir || !fs.existsSync(jobDownloadsDir)) return [];
  let rootReal;
  try {
    rootReal = fs.realpathSync(jobDownloadsDir);
  } catch {
    return [];
  }

  let entries = [];
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  const seenShas = new Set();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (isIncompleteDownloadName(entry.name)) continue;
    const fullPath = path.join(rootReal, entry.name);
    try {
      const meta = finalizeDownloadedFile(fullPath, { source: "browser_download" });
      if (deduplicateBySha && seenShas.has(meta.sha256)) {
        continue;
      }
      seenShas.add(meta.sha256);
      items.push(meta);
    } catch {
      // skip unreadable/disappeared entries
    }
  }
  items.sort((a, b) => a.filename.localeCompare(b.filename));
  return items;
}
