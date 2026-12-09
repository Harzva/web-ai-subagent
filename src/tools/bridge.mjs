/**
 * Layer 2 — Declarative Local CLI Bridge (`tool-bridge.json` + hardened `markitdown`/`aihot` presets).
 * Zero runtime dependencies.
 *
 * Security invariants:
 * - Loads `tool-bridge.json` ONLY from explicit `--tool-config <path>` or
 *   `~/.config/web-ai-subagent/tool-bridge.json` — NEVER auto-discovers inside `--workspace`.
 * - Probes binaries at startup; never advertises unavailable binaries in tool manifests.
 * - Executes strictly via `child_process.execFile(bin, argv, { shell: false, stdio: ["ignore", "pipe", "pipe"], ... })`
 *   with a scrubbed minimal `env` (`PATH`, `HOME`, `LANG`, `TMPDIR` + explicit `envAllowlist`).
 * - Rejects Windows `.cmd`/`.bat` shims (Node 22 CVE-2024-27980).
 * - Scrubs BOTH `stdout` and `stderr` through `redactor.mjs`.
 * - User-defined entries default to `risk: "exec"` if omitted (fail-safe).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { ToolSandboxError, assertReadableWorkspaceFile, isDeniedCredentialPath } from "./sandbox.mjs";
import { redactSecrets } from "./redactor.mjs";
import { validateToolArgs } from "./schema.mjs";

const VALID_RISKS = new Set(["read", "write", "exec"]);
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_SHIM_RE = /\.(?:cmd|bat)$/i;

function isExecutableBinary(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  if (process.platform === "win32" && WINDOWS_SHIM_RE.test(candidate)) {
    return false; // Avoid Windows .cmd/.bat shims without shell:true (CVE-2024-27980)
  }
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether a binary exists and is executable on the host.
 */
export function probeBinaryAvailable(bin, { env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof bin !== "string" || !bin.trim()) return null;
  const raw = bin.trim();

  if (path.isAbsolute(raw) || raw.includes("/") || raw.includes("\\")) {
    const expanded = raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw;
    const resolved = path.resolve(expanded);
    return isExecutableBinary(resolved) ? resolved : null;
  }

  const exts = process.platform === "win32" ? [".exe", ""] : [""];
  const pathDirs = String(env.PATH || env.Path || "")
    .split(path.delimiter)
    .filter(Boolean);
  const extraDirs = [
    path.join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];

  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of exts) {
      const candidate = path.join(dir, `${raw}${ext}`);
      if (isExecutableBinary(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Build a scrubbed minimal environment for child processes.
 * Never leaks ambient secrets (API keys, cloud tokens, etc.) from `process.env`.
 */
export function buildScrubbedChildEnv(envAllowlist = [], baseEnv = process.env) {
  const out = {};
  const minimalKeys =
    process.platform === "win32"
      ? ["PATH", "Path", "HOME", "USERPROFILE", "LANG", "TMPDIR", "TEMP", "TMP", "SystemRoot"]
      : ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

  for (const key of minimalKeys) {
    if (baseEnv[key] !== undefined) out[key] = baseEnv[key];
  }
  if (!out.HOME) out.HOME = os.homedir();
  if (!out.TMPDIR) out.TMPDIR = os.tmpdir();

  if (Array.isArray(envAllowlist)) {
    for (const k of envAllowlist) {
      const key = String(k || "").trim();
      if (key && baseEnv[key] !== undefined) {
        out[key] = baseEnv[key];
      }
    }
  }
  return out;
}

/**
 * Execute a probed local binary strictly with `shell: false`, closed stdin, bounded buffer/timeout,
 * scrubbed minimal env, and pre-egress redaction of BOTH `stdout` and `stderr`.
 */
export function execBridgeCommand({
  bin,
  argv = [],
  cwd = null,
  timeoutMs = 15_000,
  maxBuffer = 262_144,
  envAllowlist = [],
  baseEnv = process.env,
} = {}) {
  if (process.platform === "win32" && WINDOWS_SHIM_RE.test(String(bin || ""))) {
    return Promise.reject(
      new ToolSandboxError(
        "UNSAFE_WINDOWS_SHIM",
        "Refused to execute .cmd/.bat shim without shell; configure the underlying executable directly."
      )
    );
  }

  return new Promise((resolve) => {
    execFile(
      bin,
      Array.isArray(argv) ? argv.map(String) : [],
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: cwd || os.tmpdir(),
        timeout: Math.max(1000, Math.min(600_000, Number(timeoutMs) || 15_000)),
        maxBuffer: Math.max(4096, Math.min(1024 * 1024, Number(maxBuffer) || 262_144)),
        encoding: "utf8",
        env: buildScrubbedChildEnv(envAllowlist, baseEnv),
      },
      (err, stdout, stderr) => {
        const outScrubbed = redactSecrets(stdout || "");
        const errScrubbed = redactSecrets(stderr || "");
        const redactionsCount = outScrubbed.redactionsCount + errScrubbed.redactionsCount;
        const kinds = Array.from(new Set([...outScrubbed.kinds, ...errScrubbed.kinds]));

        const combinedParts = [];
        if (outScrubbed.text.trim()) combinedParts.push(outScrubbed.text.trim());
        if (errScrubbed.text.trim()) combinedParts.push(`[stderr]\n${errScrubbed.text.trim()}`);
        if (err && !errScrubbed.text.trim() && !outScrubbed.text.trim()) {
          const msgScrubbed = redactSecrets(err.message || String(err));
          combinedParts.push(`[error] ${msgScrubbed.text}`);
        }

        resolve({
          ok: !err,
          exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          timedOut: Boolean(err && err.killed),
          stdout: outScrubbed.text,
          stderr: errScrubbed.text,
          text: combinedParts.join("\n") || "(empty output)",
          redactionsCount,
          kinds,
        });
      }
    );
  });
}

/**
 * Load declarative bridge config ONLY from explicit `toolConfigPath` or
 * `~/.config/web-ai-subagent/tool-bridge.json`. NEVER auto-discovers inside `--workspace`.
 */
export function loadBridgeConfig({ toolConfigPath = null, homeDir = os.homedir() } = {}) {
  const defaultPath = path.join(homeDir, ".config", "web-ai-subagent", "tool-bridge.json");
  const isExplicit = Boolean(toolConfigPath && String(toolConfigPath).trim());
  const resolvedPath = isExplicit
    ? path.resolve(
        String(toolConfigPath).trim().startsWith("~/")
          ? path.join(homeDir, String(toolConfigPath).trim().slice(2))
          : String(toolConfigPath).trim()
      )
    : defaultPath;

  if (!fs.existsSync(resolvedPath)) {
    if (isExplicit) {
      throw new ToolSandboxError(
        "TOOL_CONFIG_NOT_FOUND",
        `Explicit --tool-config file not found: ${resolvedPath}`
      );
    }
    return { configPath: null, entries: [], verifyPresets: {} };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    throw new ToolSandboxError(
      "TOOL_CONFIG_INVALID",
      `Failed to parse tool-bridge config (${resolvedPath}): ${err?.message || String(err)}`
    );
  }

  const rawEntries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.tools)
      ? parsed.tools
      : [];

  const entries = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const bin = typeof item.bin === "string" ? item.bin.trim() : "";
    if (!name || !/^[a-z][a-z0-9_-]{1,63}$/.test(name) || !bin) continue;

    // Fail-safe default risk is "exec" if omitted or invalid!
    const risk = VALID_RISKS.has(item.risk) ? item.risk : "exec";
    const rawSchema =
      item.schema && typeof item.schema === "object"
        ? { ...item.schema, additionalProperties: false }
        : { additionalProperties: false, properties: {} };

    const rawTimeout = Number(item.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(600_000, Math.max(1000, Math.floor(rawTimeout)))
        : 15_000;
    const outputFiles = Array.isArray(item.outputFiles)
      ? item.outputFiles.map(String).map((s) => s.trim()).filter(Boolean)
      : [];

    entries.push({
      name,
      description: String(item.description || `Bridged local CLI tool (${name})`),
      bin,
      argsTemplate: Array.isArray(item.argsTemplate) ? item.argsTemplate.map(String) : [],
      schema: rawSchema,
      risk,
      envAllowlist: Array.isArray(item.envAllowlist) ? item.envAllowlist.map(String) : [],
      timeoutMs,
      outputFiles,
    });
  }

  const verifyPresets =
    parsed &&
    !Array.isArray(parsed) &&
    parsed.verifyPresets &&
    typeof parsed.verifyPresets === "object" &&
    !Array.isArray(parsed.verifyPresets)
      ? parsed.verifyPresets
      : {};

  return { configPath: resolvedPath, entries, verifyPresets };
}

function interpolateArgv(argsTemplate, validatedArgs) {
  const argv = [];
  for (const token of argsTemplate) {
    const exactMatch = token.match(/^\{\{([a-zA-Z0-9_]+)\}\}$/);
    if (exactMatch) {
      const val = validatedArgs[exactMatch[1]];
      if (val === undefined || val === null) continue;
      if (Array.isArray(val)) {
        for (const item of val) argv.push(String(item));
      } else {
        argv.push(String(val));
      }
      continue;
    }
    const replaced = token.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, k) => {
      const v = validatedArgs[k];
      return v === undefined || v === null ? "" : String(v);
    });
    argv.push(replaced);
  }
  return argv;
}

/**
 * Create startup-probed built-in safe presets (`skill_markitdown`, `skill_aihot`) and
 * user-configured CLI bridge tools from `tool-bridge.json`.
 */
export function createBridgeTools({
  wsRoot = null,
  toolConfigPath = null,
  homeDir = os.homedir(),
  env = process.env,
  probeOverrides = null,
} = {}) {
  const probe = (bin) => {
    if (probeOverrides && Object.prototype.hasOwnProperty.call(probeOverrides, bin)) {
      return probeOverrides[bin];
    }
    return probeBinaryAvailable(bin, { env, homeDir });
  };

  const tools = [];

  // Built-in preset 1: skill_markitdown (requires workspace_path inside wsRoot; blocks URL/SSRF & leading dash)
  const markitdownBin = probe("markitdown");
  if (markitdownBin && wsRoot) {
    tools.push({
      name: "skill_markitdown",
      description: "Convert a local document (PDF/DOCX/XLSX/PPTX/HTML) inside the workspace to Markdown via markitdown.",
      risk: "read",
      schema: {
        additionalProperties: false,
        required: ["workspace_path"],
        properties: {
          workspace_path: {
            type: "string",
            minLength: 1,
            maxLength: 512,
            allowLeadingDash: false,
          },
        },
      },
      async execute(args) {
        const rawPath = String(args.workspace_path || "").trim();
        if (URL_SCHEME_RE.test(rawPath) || /^file:/i.test(rawPath) || /^data:/i.test(rawPath)) {
          throw new ToolSandboxError(
            "SSRF_BLOCKED",
            "skill_markitdown only accepts relative workspace file paths (URLs and file:// schemes are blocked)."
          );
        }
        const { realPath } = assertReadableWorkspaceFile(wsRoot, rawPath);
        return execBridgeCommand({
          bin: markitdownBin,
          argv: [realPath],
          cwd: wsRoot,
          timeoutMs: 15_000,
          baseEnv: env,
        });
      },
    });
  }

  // Built-in preset 2: skill_aihot (bounded query <= 200 chars, no leading dash, no URLs)
  const aihotBin = probe("aihot");
  if (aihotBin) {
    tools.push({
      name: "skill_aihot",
      description: "Query recent AI news & product updates from AIHOT using a bounded search query.",
      risk: "read",
      schema: {
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            allowLeadingDash: false,
          },
        },
      },
      async execute(args) {
        const q = String(args.query || "").trim();
        if (URL_SCHEME_RE.test(q) || /\bhttps?:\/\/|\bfile:\/\//i.test(q)) {
          throw new ToolSandboxError(
            "URL_BLOCKED",
            "skill_aihot query must be plain keywords (URLs are disallowed)."
          );
        }
        return execBridgeCommand({
          bin: aihotBin,
          argv: ["search", q],
          cwd: wsRoot || os.tmpdir(),
          timeoutMs: 15_000,
          baseEnv: env,
        });
      },
    });
  }

  // User-configured entries from ~/.config/web-ai-subagent/tool-bridge.json or --tool-config
  const cfg = loadBridgeConfig({ toolConfigPath, homeDir });
  for (const entry of cfg.entries) {
    const resolvedBin = probe(entry.bin);
    if (!resolvedBin) continue; // Never advertise unavailable binaries

    tools.push({
      name: entry.name,
      description: entry.description,
      risk: entry.risk,
      schema: entry.schema,
      async execute(args) {
        const checked = validateToolArgs(entry.schema, args);
        if (!checked.ok) {
          throw new ToolSandboxError("INVALID_TOOL_ARGS", checked.errors.join("; "));
        }
        const argv = interpolateArgv(entry.argsTemplate, checked.value);
        const res = await execBridgeCommand({
          bin: resolvedBin,
          argv,
          cwd: wsRoot || os.tmpdir(),
          timeoutMs: entry.timeoutMs,
          envAllowlist: entry.envAllowlist,
          baseEnv: env,
        });
        if (res.ok && Array.isArray(entry.outputFiles) && entry.outputFiles.length > 0 && wsRoot) {
          const attachments = [];
          const seen = new Set();
          for (const rawRel of entry.outputFiles) {
            const rel = String(rawRel || "").trim();
            if (!rel) continue;
            if (path.isAbsolute(rel)) {
              throw new ToolSandboxError(
                "PATH_SANDBOX_BLOCKED",
                `outputFiles path escapes workspace boundary: ${rel}`
              );
            }
            const lexicalRel = path.relative(path.resolve(wsRoot), path.resolve(wsRoot, rel));
            if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
              throw new ToolSandboxError(
                "PATH_SANDBOX_BLOCKED",
                `outputFiles path escapes workspace boundary: ${rel}`
              );
            }
            if (isDeniedCredentialPath(path.resolve(wsRoot, rel), rel)) {
              throw new ToolSandboxError(
                "CREDENTIAL_PATH_DENIED",
                `Access denied to credential/secret path in outputFiles: ${rel}`
              );
            }
            try {
              const { realPath } = assertReadableWorkspaceFile(wsRoot, rel);
              const st = fs.statSync(realPath);
              if (st.isFile() && !seen.has(realPath)) {
                seen.add(realPath);
                attachments.push(realPath);
              }
            } catch (err) {
              if (err?.code === "PATH_NOT_FOUND") {
                continue;
              }
              throw err;
            }
          }
          res.attachments = attachments;
        }
        return res;
      },
    });
  }

  return tools;
}
