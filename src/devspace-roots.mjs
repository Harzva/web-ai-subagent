import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getRealHome } from "./config/paths.mjs";

const EXACT_BLOCKED_PATHS = new Set([
  "/",
  "/Users",
  "/Volumes",
  "/System",
  "/Library",
  "/Applications",
  "/private",
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/dev",
  "/cores",
  "/opt",
  "/var",
  "/private/var",
  "/tmp",
  "/private/tmp",
]);

const BLOCKED_PREFIXES = [
  "/System/",
  "/Library/",
  "/Applications/",
  "/private/etc/",
  "/etc/",
  "/usr/",
  "/bin/",
  "/sbin/",
  "/dev/",
  "/var/",
  "/private/var/",
];

const SENSITIVE_HOME_SUBDIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".devspace",
  ".cloudflared",
  ".codex",
  ".gemini",
  ".harvis",
  "Library",
];

export function stripJsonc(text) {
  const src = String(text || "");
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const nxt = src[i + 1] || "";
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && nxt === "/") {
      i += 1;
      while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 1;
      while (i + 2 < src.length && !(src[i + 1] === "*" && src[i + 2] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
  }
  let cleaned = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inStr) {
      cleaned += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (j < out.length && (out[j] === "}" || out[j] === "]")) continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function resolveRealOrAbs(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function expandHome(raw, homeDir) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/")) return path.join(homeDir, s.slice(2));
  return s;
}

function isSubPath(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getBlockedReason(rawPath, { homeDir = getRealHome() } = {}) {
  const abs = path.resolve(expandHome(rawPath, homeDir));
  const real = resolveRealOrAbs(abs);
  const homeAbs = path.resolve(homeDir);
  const homeReal = resolveRealOrAbs(homeAbs);
  const targets = real === abs ? [abs] : [abs, real];

  for (const t of targets) {
    if (EXACT_BLOCKED_PATHS.has(t) || t === homeAbs || t === homeReal) {
      return `Refusing blocked root/home/system path for DevSpace: ${t}`;
    }
    for (const prefix of BLOCKED_PREFIXES) {
      if (t.startsWith(prefix)) {
        return `Refusing system directory for DevSpace: ${t}`;
      }
    }
    for (const h of [homeAbs, homeReal]) {
      for (const sub of SENSITIVE_HOME_SUBDIRS) {
        const sensitive = path.join(h, sub);
        if (t === sensitive || t.startsWith(sensitive + path.sep)) {
          return `Refusing sensitive credential/config directory for DevSpace: ${t}`;
        }
      }
    }
  }
  return null;
}

export function resolveDevspacePaths(opts = {}) {
  const homeDir = opts.homeDir || getRealHome();
  const configPath =
    opts.configPath ||
    process.env.DEVSPACE_CONFIG_PATH ||
    path.join(homeDir, ".devspace", "config.jsonc");
  const binPath =
    opts.devspaceRootsBin ||
    process.env.DEVSPACE_ROOTS_BIN ||
    path.join(homeDir, ".local", "bin", "devspace-roots");
  return { homeDir, configPath, binPath };
}

export function getDevspaceAllowedRoots(opts = {}) {
  const { homeDir, configPath } = resolveDevspacePaths(opts);
  if (!configPath || !fs.existsSync(configPath)) return [];
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(stripJsonc(raw));
    const list = parsed?.workspaces?.allowedRoots;
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (typeof item !== "string" || !item.trim()) continue;
      const abs = path.resolve(expandHome(item, homeDir));
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function isPathCoveredByRoots(targetDir, roots = []) {
  if (!targetDir || !Array.isArray(roots) || roots.length === 0) return null;
  const targetAbs = path.resolve(targetDir);
  const targetReal = resolveRealOrAbs(targetAbs);
  for (const r of roots) {
    if (!r) continue;
    const rootAbs = path.resolve(r);
    const rootReal = resolveRealOrAbs(rootAbs);
    if (isSubPath(targetAbs, rootAbs) || isSubPath(targetReal, rootReal)) {
      return rootAbs;
    }
  }
  return null;
}

export function getDevspaceRootsStatus(opts = {}) {
  const { homeDir, configPath, binPath } = resolveDevspacePaths(opts);
  const roots = getDevspaceAllowedRoots({ homeDir, configPath });
  const hasConfig = fs.existsSync(configPath);
  const hasBin = Boolean(binPath && fs.existsSync(binPath));
  let publicBaseUrl = null;
  let serverPort = 7676;
  if (hasConfig) {
    try {
      const parsed = JSON.parse(stripJsonc(fs.readFileSync(configPath, "utf8")));
      publicBaseUrl = parsed?.server?.publicBaseUrl || null;
      if (Number(parsed?.server?.port) > 0) serverPort = Number(parsed.server.port);
    } catch {
      // ignore
    }
  }
  return {
    available: hasConfig || hasBin,
    has_config: hasConfig,
    has_bin: hasBin,
    config_path: hasConfig ? configPath : null,
    public_base_url: publicBaseUrl,
    port: serverPort,
    roots,
    root_count: roots.length,
  };
}

export function ensureDevspaceWorkspaceRoot(rawDir, opts = {}) {
  const { homeDir, configPath, binPath } = resolveDevspacePaths(opts);
  const autoAdd = opts.autoAdd !== false;
  if (typeof rawDir !== "string" || !rawDir.trim()) {
    return { ok: false, status: "invalid", path: null, reason: "Workspace directory is empty." };
  }
  const abs = path.resolve(expandHome(rawDir, homeDir));
  const blockReason = getBlockedReason(abs, { homeDir });
  if (blockReason) {
    return { ok: false, status: "blocked", path: abs, reason: blockReason };
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { ok: false, status: "not_found", path: abs, reason: `Workspace directory does not exist: ${abs}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, status: "not_directory", path: abs, reason: `Workspace path is not a directory: ${abs}` };
  }
  const realDir = resolveRealOrAbs(abs);
  const realBlock = getBlockedReason(realDir, { homeDir });
  if (realBlock) {
    return { ok: false, status: "blocked", path: realDir, reason: realBlock };
  }

  const currentRoots = getDevspaceAllowedRoots({ homeDir, configPath });
  const coveredBy = isPathCoveredByRoots(realDir, currentRoots);
  if (coveredBy) {
    return {
      ok: true,
      status: "already_allowed",
      path: realDir,
      covered_by: coveredBy,
      roots: currentRoots,
      message: `DevSpace already authorizes ${realDir} (via ${coveredBy}).`,
    };
  }

  if (!autoAdd) {
    return {
      ok: false,
      status: "not_allowed",
      path: realDir,
      roots: currentRoots,
      reason: `Path ${realDir} is not in DevSpace allowedRoots.`,
    };
  }

  if (!binPath || !fs.existsSync(binPath)) {
    return {
      ok: false,
      status: "unavailable",
      path: realDir,
      roots: currentRoots,
      reason: `devspace-roots CLI not found at ${binPath}.`,
    };
  }

  try {
    const stdout = execFileSync(binPath, ["add", realDir], {
      encoding: "utf8",
      timeout: Number(opts.timeoutMs) || 25_000,
      env: {
        ...process.env,
        HOME: homeDir,
        ...(opts.configPath ? { DEVSPACE_CONFIG_DIR: path.dirname(opts.configPath) } : {}),
      },
    });
    let parsed = null;
    try {
      parsed = JSON.parse(String(stdout || "").trim());
    } catch {
      parsed = null;
    }
    const nextRoots = Array.isArray(parsed?.roots)
      ? parsed.roots.map((r) => (typeof r === "string" ? r : r?.path)).filter(Boolean)
      : getDevspaceAllowedRoots({ homeDir, configPath });
    const nowCovered = isPathCoveredByRoots(realDir, nextRoots);
    const addedList = Array.isArray(parsed?.added) ? parsed.added : [];
    const ok = Boolean(nowCovered || addedList.length > 0 || parsed?.ok);
    return {
      ok,
      status: addedList.length > 0 ? "added_and_reloaded" : nowCovered ? "already_allowed" : "add_failed",
      path: realDir,
      covered_by: nowCovered || realDir,
      added: addedList,
      restart: parsed?.restart || null,
      roots: nextRoots,
      message: parsed?.message || `Added ${realDir} to DevSpace allowedRoots.`,
    };
  } catch (err) {
    const errMsg = String(err?.stderr || err?.message || err).trim();
    return {
      ok: false,
      status: "add_failed",
      path: realDir,
      roots: currentRoots,
      reason: errMsg || "Failed to execute devspace-roots add.",
    };
  }
}
