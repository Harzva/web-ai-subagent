import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeStateVolumeError(message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = "STATE_VOLUME_UNMOUNTED";
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

/**
 * Resolve the current user's home directory portably across macOS, Linux, and Windows.
 */
export function getRealHome() {
  const envHome = process.env.WEB_AI_HOME || process.env.HOME || process.env.USERPROFILE;
  if (envHome && envHome.trim()) {
    return path.resolve(envHome.trim());
  }
  return os.homedir();
}

/**
 * Resolve the root directory of the web-ai-subagent / web-ai-research package.
 */
export function resolveSkillRoot() {
  if (process.env.WEB_AI_SKILL_ROOT && process.env.WEB_AI_SKILL_ROOT.trim()) {
    return path.resolve(process.env.WEB_AI_SKILL_ROOT.trim());
  }
  return path.resolve(__dirname, "..", "..");
}

/**
 * Path to the local external-state anchor file ($HOME/.local/state/web-ai-subagent/.external-state-anchor).
 */
export function resolveAnchorFilePath() {
  const base = process.env.XDG_STATE_HOME
    ? path.resolve(process.env.XDG_STATE_HOME)
    : path.join(getRealHome(), ".local", "state");
  return path.join(base, "web-ai-subagent", ".external-state-anchor");
}

/**
 * Read the anchored external state directory path if configured, otherwise null.
 */
export function readExternalStateAnchor() {
  const anchorPath = resolveAnchorFilePath();
  try {
    if (!fs.existsSync(anchorPath)) return null;
    const raw = fs.readFileSync(anchorPath, "utf8");
    const firstLine = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#"));
    return firstLine || null;
  } catch {
    return null;
  }
}

/**
 * Atomically write an external state directory path into the local anchor file.
 */
export function writeExternalStateAnchor(targetDir) {
  if (!targetDir || typeof targetDir !== "string" || !targetDir.trim()) {
    throw new Error("targetDir must be a non-empty path string");
  }
  const resolvedTarget = path.resolve(targetDir.trim());
  const anchorPath = resolveAnchorFilePath();
  fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
  const tmpPath = `${anchorPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, "w", 0o644);
    fs.writeFileSync(fd, `${resolvedTarget}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, anchorPath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return { anchorPath, targetDir: resolvedTarget };
}

/**
 * Extract the external volume mount root if targetPath lives under /Volumes/, /mnt/, or /media/.
 * Returns null for ordinary internal filesystem paths.
 */
export function detectExternalVolumeMountRoot(targetPath) {
  const normalized = path.resolve(String(targetPath || ""));
  const parts = normalized.split(path.sep).filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] === "Volumes" || parts[0] === "mnt") {
    return path.sep + path.join(parts[0], parts[1]);
  }
  if (parts[0] === "media") {
    // Linux /media/<user>/<vol> or /media/<vol>
    if (parts.length >= 3) {
      return path.sep + path.join(parts[0], parts[1], parts[2]);
    }
    return path.sep + path.join(parts[0], parts[1]);
  }
  return null;
}

/**
 * Resolve state directory with strict fail-closed anchor semantics:
 * 1) Explicit overrideDir
 * 2) WEB_AI_SUBAGENT_STATE_DIR or WEB_AI_RESEARCH_STATE_DIR
 * 3) External state anchor file (fail-closed STATE_VOLUME_UNMOUNTED if external volume is absent)
 * 4) $XDG_STATE_HOME/web-ai-subagent or $HOME/.local/state/web-ai-subagent
 */
export function resolveStateDir(overrideDir) {
  if (overrideDir && typeof overrideDir === "string" && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const envDir = process.env.WEB_AI_SUBAGENT_STATE_DIR || process.env.WEB_AI_RESEARCH_STATE_DIR;
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim());
  }

  const anchored = readExternalStateAnchor();
  if (anchored) {
    const resolvedAnchored = path.resolve(anchored);
    const mountRoot = detectExternalVolumeMountRoot(resolvedAnchored);
    if (mountRoot && !fs.existsSync(mountRoot)) {
      throw makeStateVolumeError(
        `Anchored external state volume is not mounted (${mountRoot}). Mount the drive or override with --state-dir / WEB_AI_SUBAGENT_STATE_DIR to prevent split-brain state.`,
        {
          anchor_path: resolveAnchorFilePath(),
          target_dir: resolvedAnchored,
          mount_root: mountRoot,
        }
      );
    }
    return resolvedAnchored;
  }

  if (process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim()) {
    return path.join(path.resolve(process.env.XDG_STATE_HOME.trim()), "web-ai-subagent");
  }
  return path.join(getRealHome(), ".local", "state", "web-ai-subagent");
}

function findExecutableOnPath(binName) {
  const pathEnv = process.env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(sep).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Resolve the ego-browser CLI binary dynamically via env, PATH, or user local bin.
 */
export function resolveEgoBrowserBin() {
  const envBin = process.env.WEB_AI_EGO_BIN || process.env.WEB_AI_RESEARCH_EGO_BIN;
  if (envBin && envBin.trim()) {
    return path.resolve(envBin.trim());
  }
  const onPath = findExecutableOnPath("ego-browser");
  if (onPath) return onPath;

  const homeLocal = path.join(getRealHome(), ".local", "bin", "ego-browser");
  const candidates = [
    homeLocal,
    "/opt/homebrew/bin/ego-browser",
    "/usr/local/bin/ego-browser",
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch {
      // ignore
    }
  }
  return homeLocal;
}

/**
 * Resolve the optional desktop handoff alert helper dynamically via env, PATH, or user local bin.
 */
export function resolveHandoffAlertBin() {
  const envBin = process.env.WEB_AI_ALERT_BIN || process.env.WEB_AI_RESEARCH_ALERT_BIN;
  if (envBin && envBin.trim()) {
    return path.resolve(envBin.trim());
  }
  const onPath = findExecutableOnPath("ego-handoff-alert");
  if (onPath) return onPath;
  return path.join(getRealHome(), ".local", "bin", "ego-handoff-alert");
}
