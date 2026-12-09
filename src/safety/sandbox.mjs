import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRealHome, resolveStateDir } from "../config/paths.mjs";
import { getDevspaceAllowedRoots } from "../devspace-roots.mjs";
import { SAFETY_ERROR_CODES } from "./types.mjs";

export const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB per file
export const MAX_TOTAL_FILE_BYTES = 200 * 1024 * 1024; // 200 MiB per job

const CREDENTIAL_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker"]);

function makeSandboxError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code || SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

function resolveRealOrAbs(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isSubPath(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasDotSegment(targetPath, stagingRoot) {
  let checkPath = targetPath;
  if (stagingRoot && isSubPath(targetPath, stagingRoot)) {
    checkPath = path.relative(stagingRoot, targetPath);
  }
  const parts = checkPath.split(path.sep).filter(Boolean);
  return parts.some((seg) => seg.startsWith("."));
}

function isCredentialBlacklisted(realPath, realHome) {
  const base = path.basename(realPath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) {
    return `Access denied to environment secret file (${base})`;
  }
  const parts = realPath.split(path.sep).filter(Boolean);
  for (const seg of parts) {
    if (CREDENTIAL_DIR_NAMES.has(seg.toLowerCase())) {
      return `Access denied to sensitive credential directory (${seg})`;
    }
  }
  const explicitCredentialDirs = [
    path.join(realHome, ".ssh"),
    path.join(realHome, ".aws"),
    path.join(realHome, ".gnupg"),
  ].map(resolveRealOrAbs);
  for (const dir of explicitCredentialDirs) {
    if (isSubPath(realPath, dir)) {
      return `Access denied to credential directory (${dir})`;
    }
  }
  return null;
}

export function getDefaultAllowedRoots({ stateDir, extraDirs = [] } = {}) {
  const realHome = getRealHome();
  const resolvedState = resolveStateDir(stateDir);
  const envRoots = String(process.env.WAR_ALLOWED_ROOTS || process.env.WEB_AI_ALLOWED_ROOTS || "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  let devspaceRoots = [];
  try {
    devspaceRoots = getDevspaceAllowedRoots({ homeDir: realHome });
  } catch {
    devspaceRoots = [];
  }
  const candidates = [
    path.join(resolvedState, "staging"),
    path.join(realHome, "Downloads"),
    path.join(realHome, "Desktop"),
    path.join(realHome, "Documents"),
    path.join(realHome, "WorkBuddy"),
    os.tmpdir(),
    ...envRoots,
    ...devspaceRoots,
    ...(Array.isArray(extraDirs) ? extraDirs : []),
  ];
  const roots = [];
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const resolved = fs.realpathSync(path.resolve(dir));
      if (!seen.has(resolved)) {
        seen.add(resolved);
        roots.push(resolved);
      }
    } catch {
      // skip non-existent root
    }
  }
  return roots;
}

/**
 * Hard Invariant file path sandbox (NEVER relaxed in TURBO mode):
 * - Canonicalizes via fs.realpathSync (defeats symlink escapes)
 * - Rejects non-regular files (dirs, sockets, FIFOs, devices)
 * - Blocks credential directories (~/.ssh, ~/.aws, ~/.gnupg, .env*)
 * - Blocks sensitive OS paths (~/Library, /etc, /private/etc, /private/var/db, /System, /sbin, /usr/sbin)
 * - Blocks internal $stateDir files (allowing only $stateDir/staging uploads)
 * - Enforces allowedRoots when enforceAllowedRoots=true and per-file byte ceiling
 */
export function validateSandboxedFilePath(rawPath, opts = {}) {
  const errCode = opts.errorCode || "ERR_FILE_INVALID";
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw makeSandboxError(errCode, "File path must be a non-empty string.");
  }
  const trimmed = rawPath.trim();
  const realHome = getRealHome();
  const expanded = trimmed.startsWith("~/") ? path.join(realHome, trimmed.slice(2)) : trimmed;
  const absCandidate = path.resolve(expanded);

  let realPath;
  try {
    realPath = fs.realpathSync(absCandidate);
  } catch {
    throw makeSandboxError(errCode, `File not found or inaccessible: ${rawPath}`);
  }

  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw makeSandboxError(errCode, `Unable to stat file: ${rawPath}`);
  }

  if (!stat.isFile()) {
    throw makeSandboxError(
      errCode,
      `Path is not a regular file (directories, FIFOs, sockets, and devices are rejected): ${rawPath}`
    );
  }

  const stateDir = resolveStateDir(opts.stateDir);
  const stateRealRoot = resolveRealOrAbs(stateDir);
  const stagingRoot = resolveRealOrAbs(path.join(stateDir, "staging"));
  const inStaging = isSubPath(realPath, stagingRoot);

  // Hard deny internal $stateDir files (locks, ledgers, job prompts/states) except staged uploads
  if (!inStaging && isSubPath(realPath, stateRealRoot)) {
    throw makeSandboxError(
      errCode,
      `Access denied to internal state directory path (stage files under staging/ instead): ${rawPath}`
    );
  }

  // Hard deny sensitive OS/library and credential directories (NEVER relaxed even in turbo mode)
  const deniedPrefixes = [
    path.join(realHome, "Library"),
    "/etc",
    "/private/etc",
    "/private/var/db",
    "/System",
    "/usr/sbin",
    "/sbin",
  ].map(resolveRealOrAbs);

  if (!inStaging) {
    const credErr = isCredentialBlacklisted(realPath, realHome);
    if (credErr) {
      throw makeSandboxError(errCode, `${credErr}: ${rawPath}`);
    }
    for (const denied of deniedPrefixes) {
      if (isSubPath(realPath, denied)) {
        throw makeSandboxError(errCode, `Access denied to sensitive system/library path: ${rawPath}`);
      }
    }
    if (!opts.allowHidden && hasDotSegment(realPath, stagingRoot)) {
      throw makeSandboxError(
        errCode,
        `Access denied to hidden dot-file or dot-directory (e.g. .ssh, .aws, .env): ${rawPath}`
      );
    }
  }

  if (opts.enforceAllowedRoots && !inStaging) {
    const allowedRoots = opts.allowedRoots || getDefaultAllowedRoots({ stateDir, extraDirs: opts.extraDirs });
    const ok = allowedRoots.some((root) => isSubPath(realPath, root));
    if (!ok) {
      throw makeSandboxError(
        errCode,
        `File path is outside allowed roots (configure --allow-dir or WAR_ALLOWED_ROOTS): ${rawPath}`
      );
    }
  }

  const maxFileBytes = Number(opts.maxFileBytes) > 0 ? Number(opts.maxFileBytes) : MAX_FILE_BYTES;
  if (stat.size > maxFileBytes) {
    throw makeSandboxError(
      errCode,
      `File exceeds per-file size limit (${stat.size} > ${maxFileBytes} bytes): ${path.basename(realPath)}`
    );
  }

  return {
    path: realPath,
    name: path.basename(realPath),
    size: stat.size,
    staged: inStaging,
  };
}

export function assertFilesSandboxed(filePaths = [], opts = {}) {
  const list = Array.isArray(filePaths) ? filePaths : [];
  const validated = [];
  let totalBytes = 0;
  const maxTotal = Number(opts.maxTotalFileBytes) > 0 ? Number(opts.maxTotalFileBytes) : MAX_TOTAL_FILE_BYTES;
  for (const f of list) {
    const info = validateSandboxedFilePath(f, opts);
    totalBytes += info.size;
    if (totalBytes > maxTotal) {
      throw makeSandboxError(
        opts.errorCode || "ERR_FILE_INVALID",
        `Total attached files size exceeds ${maxTotal} bytes (${totalBytes} bytes).`
      );
    }
    validated.push(info);
  }
  return validated;
}
