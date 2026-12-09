import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import * as lockStore from "./lock-store.mjs";
import {
  MAX_FILE_BYTES,
  PreconditionError,
  normalizeRunSpec,
} from "./run-spec.mjs";
import {
  resolveEgoBrowserBin as runnerResolveEgoBrowserBin,
  resolveHandoffAlertBin,
  triggerHandoffAlert,
} from "./ego-runner.mjs";
import { cleanExtractedMarkdown, mergeCitations } from "./clipboard-hook.mjs";
import { computeRunTelemetry, summarizeTelemetryLedger } from "./telemetry.mjs";
import {
  DEFAULT_CDP_URL,
  DRIVER_KINDS,
  VALID_DRIVER_KINDS,
} from "./drivers/types.mjs";
import {
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
  HARD_INVARIANTS,
  SAFETY_ERROR_CODES,
  SAFETY_MODES,
  TURBO_LEASE_TTL_MS,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
  VALID_SAFETY_MODES,
} from "./safety/types.mjs";

const {
  TERMINAL_STATUSES,
  VALID_PROVIDERS,
  ensureStateDirs,
  getJobPaths,
  readJsonSafe,
  listJobs,
  reapJobIfZombie,
  getCircuitBreaker,
  resetCircuitBreaker,
  inspectLocks,
  computeElapsedSec,
  isProcessSameInstance,
  releaseProviderLock,
  writeJobState,
  writeJsonAtomic,
  appendEvent,
} = lockStore;

const ALL_PROVIDERS = new Set([...VALID_PROVIDERS, "deepseek", "claude"]);
const PROVIDER_LIST = ["gemini", "chatgpt", "deepseek", "claude"];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, "../bin/cli.mjs");
const HTML_PATH = path.resolve(__dirname, "./web-ui.html");
const EMBED_HTML_PATH = path.resolve(__dirname, "./embed-card.html");

const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,120}$/;
const CALL_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const PNG_NAME_RE = /^[a-zA-Z0-9._-]+\.png$/;

// Dynamic lazy loaders for modular subsystems (cleanly loaded once present on disk)
let _pathsMod = undefined;
const PATHS_MOD_FILE = path.join(__dirname, "config", "paths.mjs");
if (fs.existsSync(PATHS_MOD_FILE)) {
  try {
    _pathsMod = await import(pathToFileURL(PATHS_MOD_FILE).href);
  } catch {
    _pathsMod = null;
  }
}

let _safetyMod = undefined;
async function loadSafetyModule() {
  if (_safetyMod) return _safetyMod;
  const safetyFile = path.join(__dirname, "safety", "index.mjs");
  if (!fs.existsSync(safetyFile)) return null;
  try {
    _safetyMod = await import(pathToFileURL(safetyFile).href);
    return _safetyMod;
  } catch {
    return null;
  }
}

let _driversResolverMod = undefined;
async function loadDriversResolver() {
  if (_driversResolverMod) return _driversResolverMod;
  const resolverFile = path.join(__dirname, "drivers", "resolver.mjs");
  if (!fs.existsSync(resolverFile)) return null;
  try {
    _driversResolverMod = await import(pathToFileURL(resolverFile).href);
    return _driversResolverMod;
  } catch {
    return null;
  }
}

let _sessionsMod = undefined;
async function loadSessionsModule() {
  if (_sessionsMod) return _sessionsMod;
  const sessionsFile = path.join(__dirname, "sessions", "index.mjs");
  if (!fs.existsSync(sessionsFile)) return null;
  try {
    _sessionsMod = await import(pathToFileURL(sessionsFile).href);
    return _sessionsMod;
  } catch {
    return null;
  }
}

let _artifactsMod = undefined;
async function loadArtifactsModule() {
  if (_artifactsMod) return _artifactsMod;
  const artifactsFile = path.join(__dirname, "artifacts", "index.mjs");
  if (!fs.existsSync(artifactsFile)) return null;
  try {
    _artifactsMod = await import(pathToFileURL(artifactsFile).href);
    return _artifactsMod;
  } catch {
    return null;
  }
}

let _toolsMod = undefined;
async function loadToolsModule() {
  if (_toolsMod) return _toolsMod;
  const toolsFile = path.join(__dirname, "tools", "index.mjs");
  if (!fs.existsSync(toolsFile)) return null;
  try {
    _toolsMod = await import(pathToFileURL(toolsFile).href);
    return _toolsMod;
  } catch {
    return null;
  }
}

let _approvalsMod = undefined;
async function loadApprovalsModule() {
  if (_approvalsMod) return _approvalsMod;
  const approvalsFile = path.join(__dirname, "tools", "approvals.mjs");
  if (!fs.existsSync(approvalsFile)) return null;
  try {
    _approvalsMod = await import(pathToFileURL(approvalsFile).href);
    return _approvalsMod;
  } catch {
    return null;
  }
}

function getRealHome() {
  if (_pathsMod && typeof _pathsMod.getRealHome === "function") {
    return _pathsMod.getRealHome();
  }
  return lockStore.getRealHome();
}

function resolveStateDir(overrideDir) {
  if (_pathsMod && typeof _pathsMod.resolveStateDir === "function") {
    return _pathsMod.resolveStateDir(overrideDir);
  }
  return lockStore.resolveStateDir(overrideDir);
}

function resolveEgoBrowserBin() {
  if (_pathsMod && typeof _pathsMod.resolveEgoBrowserBin === "function") {
    return _pathsMod.resolveEgoBrowserBin();
  }
  return runnerResolveEgoBrowserBin();
}

function providerDisplayName(provider) {
  if (provider === "chatgpt") return "ChatGPT";
  if (provider === "deepseek") return "DeepSeek";
  if (provider === "claude") return "Claude";
  return "Gemini";
}

// --- Fallback Session Store (used only if src/sessions/index.mjs is not yet present) ---
function readFallbackSessionsFile(stateDir) {
  const filePath = path.join(stateDir, "sessions.json");
  const raw = readJsonSafe(filePath, null);
  const arr = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : [];
  return { filePath, sessions: arr };
}

async function listSessionsSafe(stateDir, opts = {}) {
  const mod = await loadSessionsModule();
  if (mod && typeof mod.listSessions === "function") {
    return mod.listSessions(stateDir, opts);
  }
  let { sessions } = readFallbackSessionsFile(stateDir);
  if (opts.provider && ALL_PROVIDERS.has(opts.provider)) {
    sessions = sessions.filter((s) => s && s.provider === opts.provider);
  }
  if (opts.topic) {
    const t = String(opts.topic).trim().toLowerCase();
    sessions = sessions.filter((s) => String(s?.topic || "").trim().toLowerCase() === t);
  }
  sessions.sort((a, b) => Date.parse(b?.updated_at || b?.created_at || 0) - Date.parse(a?.updated_at || a?.created_at || 0));
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
  return sessions.slice(0, limit);
}

async function getSessionSafe(stateDir, ref) {
  const mod = await loadSessionsModule();
  if (mod && typeof mod.getSession === "function") {
    return mod.getSession(stateDir, ref);
  }
  const needle = String(ref || "").trim();
  if (!needle) return null;
  const { sessions } = readFallbackSessionsFile(stateDir);
  return (
    sessions.find(
      (s) =>
        s &&
        (s.session_id === needle ||
          s.conversation_id === needle ||
          s.conversation_url === needle ||
          s.last_job_id === needle ||
          (Array.isArray(s.job_ids) && s.job_ids.includes(needle)))
    ) || null
  );
}

async function deleteSessionSafe(stateDir, ref) {
  const mod = await loadSessionsModule();
  if (mod && typeof mod.deleteSession === "function") {
    return mod.deleteSession(stateDir, ref);
  }
  const needle = String(ref || "").trim();
  if (!needle) return { deleted: false, session: null };
  const { filePath, sessions } = readFallbackSessionsFile(stateDir);
  const idx = sessions.findIndex(
    (s) =>
      s &&
      (s.session_id === needle ||
        s.conversation_id === needle ||
        s.conversation_url === needle ||
        s.last_job_id === needle)
  );
  if (idx === -1) return { deleted: false, session: null };
  const [removed] = sessions.splice(idx, 1);
  writeJsonAtomic(filePath, { schema_version: "1.0", updated_at: new Date().toISOString(), sessions });
  return { deleted: true, session: removed };
}

async function listJobDownloadsSafe(jobDir, stateObj, resultObj) {
  const fromResult = Array.isArray(resultObj?.downloaded_files) ? resultObj.downloaded_files : null;
  if (fromResult && fromResult.length > 0) return fromResult;
  const fromState = Array.isArray(stateObj?.downloaded_files) ? stateObj.downloaded_files : null;
  if (fromState && fromState.length > 0) return fromState;

  const downloadsDir = path.join(jobDir, "downloads");
  if (!fs.existsSync(downloadsDir)) return [];

  const mod = await loadArtifactsModule();
  if (mod && typeof mod.listJobDownloads === "function") {
    try {
      return mod.listJobDownloads(downloadsDir);
    } catch {
      // fall through
    }
  }
  try {
    const out = [];
    for (const entry of fs.readdirSync(downloadsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const fullPath = path.join(downloadsDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        out.push({
          filename: entry.name,
          path: fs.realpathSync(fullPath),
          size_bytes: st.size,
          sha256: null,
          kind: /\.(png|jpe?g|webp|gif|svg)$/i.test(entry.name) ? "image" : "file",
          mime: "application/octet-stream",
        });
      } catch {
        // ignore
      }
    }
    return out;
  } catch {
    return [];
  }
}

function fallbackSafetySnapshot(stateDir) {
  const filePath = path.join(stateDir, "safety-state.json");
  const raw = readJsonSafe(filePath, null);
  const now = Date.now();
  let mode = SAFETY_MODES.SAFE;
  let expiresAt = null;
  let remainingMs = 0;

  if (raw && raw.mode === SAFETY_MODES.TURBO) {
    const expMs = Date.parse(raw.turboLeaseExpiresAt || raw.turbo_lease_expires_at || "");
    if (Number.isFinite(expMs) && expMs > now) {
      mode = SAFETY_MODES.TURBO;
      expiresAt = new Date(expMs).toISOString();
      remainingMs = Math.max(0, expMs - now);
    } else {
      try {
        writeJsonAtomic(filePath, {
          mode: SAFETY_MODES.SAFE,
          turboLeaseExpiresAt: null,
          updatedAt: new Date(now).toISOString(),
          source: "auto_revert",
        });
      } catch {
        // ignore
      }
    }
  }

  const policy = mode === SAFETY_MODES.TURBO ? DEFAULT_TURBO_POLICY : DEFAULT_SAFE_POLICY;
  const zeroUsage = { used_1h: 0, limit_1h: policy.maxPerHour, used_24h: 0, limit_24h: policy.maxPerDay, cooldown_remaining_ms: 0 };
  return {
    mode,
    policy,
    turbo_lease_expires_at: expiresAt,
    turbo_remaining_ms: remainingMs,
    hard_invariants: HARD_INVARIANTS,
    risk_acknowledgement_text: TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
    usage: {
      mode,
      limits: { max_per_hour: policy.maxPerHour, max_per_day: policy.maxPerDay },
      providers: {
        gemini: { ...zeroUsage },
        chatgpt: { ...zeroUsage },
        deepseek: { ...zeroUsage },
        claude: { ...zeroUsage },
      },
    },
  };
}

async function getSafetySnapshot(stateDir) {
  const mod = await loadSafetyModule();
  if (mod && typeof mod.getSafetyStatusSnapshot === "function") {
    return mod.getSafetyStatusSnapshot(stateDir);
  }
  return fallbackSafetySnapshot(stateDir);
}

async function applySafetyMode(stateDir, { mode, acceptRisk = false, ttlMs, source = "workbench" } = {}) {
  const normalizedMode = String(mode || "").trim().toLowerCase();
  if (!VALID_SAFETY_MODES.has(normalizedMode)) {
    throw new PreconditionError(
      SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
      `Invalid safety mode "${mode}". Expected "safe" or "turbo".`
    );
  }
  if (normalizedMode === SAFETY_MODES.TURBO && !acceptRisk) {
    throw new PreconditionError(
      SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED,
      "Unlocking Turbo mode requires explicit risk acknowledgement (accept_risk: true)."
    );
  }

  const mod = await loadSafetyModule();
  if (mod && typeof mod.setSafetyMode === "function") {
    mod.setSafetyMode(stateDir, {
      mode: normalizedMode,
      acceptRisk: Boolean(acceptRisk),
      ttlMs: Number(ttlMs) > 0 ? Number(ttlMs) : undefined,
      source,
    });
    return typeof mod.getSafetyStatusSnapshot === "function"
      ? mod.getSafetyStatusSnapshot(stateDir)
      : fallbackSafetySnapshot(stateDir);
  }

  const now = Date.now();
  const effectiveTtl = Number(ttlMs) > 0 ? Math.min(Number(ttlMs), TURBO_LEASE_TTL_MS) : TURBO_LEASE_TTL_MS;
  const expiresAt = normalizedMode === SAFETY_MODES.TURBO ? new Date(now + effectiveTtl).toISOString() : null;
  writeJsonAtomic(path.join(stateDir, "safety-state.json"), {
    mode: normalizedMode,
    acceptRisk: normalizedMode === SAFETY_MODES.TURBO,
    turboLeaseExpiresAt: expiresAt,
    turbo_lease_expires_at: expiresAt,
    updatedAt: new Date(now).toISOString(),
    source,
  });
  return fallbackSafetySnapshot(stateDir);
}

async function probeDriversSafe() {
  const resolver = await loadDriversResolver();
  if (resolver && typeof resolver.probeAvailableDrivers === "function") {
    try {
      return await resolver.probeAvailableDrivers({
        driver: DRIVER_KINDS.AUTO,
        cdpUrl: process.env.WEB_AI_CDP_URL || DEFAULT_CDP_URL,
      });
    } catch {
      // fall through to lightweight fallback
    }
  }
  const egoBin = resolveEgoBrowserBin();
  return {
    ego: {
      kind: "ego",
      available: Boolean(egoBin && fs.existsSync(egoBin)),
      bin: egoBin || null,
    },
    cdp: {
      kind: "cdp",
      available: false,
      endpoint: process.env.WEB_AI_CDP_URL || DEFAULT_CDP_URL,
    },
  };
}

function ensureSavedUsdFields(summary) {
  if (!summary || typeof summary !== "object") return summary;
  const patchBucket = (b) => {
    if (!b || typeof b !== "object") return b;
    if (typeof b.saved_usd_est !== "number") b.saved_usd_est = 0;
    if (b.by_provider && typeof b.by_provider === "object") {
      for (const p of Object.values(b.by_provider)) {
        if (p && typeof p === "object" && typeof p.saved_usd_est !== "number") {
          p.saved_usd_est = 0;
        }
      }
    }
    return b;
  };
  patchBucket(summary.today);
  patchBucket(summary.all_time);
  return summary;
}

function getStagingDirPath(stateDir) {
  if (typeof lockStore.getStagingDir === "function") {
    return lockStore.getStagingDir(stateDir);
  }
  return path.join(stateDir, "staging");
}

function runSafeStagingCleanup(stateDir) {
  try {
    if (typeof lockStore.cleanupStaleStaging === "function") {
      return lockStore.cleanupStaleStaging(stateDir);
    }
  } catch {
    // ignore cleanup failures on startup
  }
  return null;
}

function extractToolLoopMeta(stateObj, resultObj = null) {
  const toolHops = Array.isArray(resultObj?.tool_hops)
    ? resultObj.tool_hops
    : Array.isArray(resultObj?.toolHops)
      ? resultObj.toolHops
      : Array.isArray(stateObj?.tool_hops)
        ? stateObj.tool_hops
        : Array.isArray(stateObj?.toolHops)
          ? stateObj.toolHops
          : [];
  const rawHopCount =
    resultObj?.hop_count ??
    resultObj?.hopCount ??
    stateObj?.hop_count ??
    stateObj?.hopCount ??
    toolHops.length;
  const hopCount = Number.isFinite(Number(rawHopCount)) ? Number(rawHopCount) : toolHops.length;
  const rawRedactions =
    resultObj?.redactions_count ??
    resultObj?.redactionsCount ??
    stateObj?.redactions_count ??
    stateObj?.redactionsCount ??
    toolHops.reduce((acc, h) => acc + (Number(h?.redactions_count ?? h?.redactionsCount) || 0), 0);
  const redactionsCount = Number.isFinite(Number(rawRedactions)) ? Number(rawRedactions) : 0;
  const pendingApproval = stateObj?.pending_approval ?? stateObj?.pendingApproval ?? null;
  const workspaceChanges =
    resultObj?.workspace_changes ??
    resultObj?.workspaceChanges ??
    stateObj?.workspace_changes ??
    stateObj?.workspaceChanges ??
    null;
  const geminiTool =
    resultObj?.gemini_tool ??
    resultObj?.geminiTool ??
    stateObj?.gemini_tool ??
    stateObj?.geminiTool ??
    null;
  const rawGeminiApps =
    resultObj?.gemini_apps ??
    resultObj?.geminiApps ??
    stateObj?.gemini_apps ??
    stateObj?.geminiApps ??
    [];
  const geminiApps = Array.isArray(rawGeminiApps) ? rawGeminiApps : [];
  const geminiPlus = Boolean(
    resultObj?.gemini_plus ??
      resultObj?.geminiPlus ??
      stateObj?.gemini_plus ??
      stateObj?.geminiPlus ??
      Boolean(geminiTool || geminiApps.length > 0)
  );
  const verifyLoop =
    resultObj?.verify_loop ??
    resultObj?.verifyLoop ??
    stateObj?.verify_loop ??
    stateObj?.verifyLoop ??
    null;
  const dirs = Array.isArray(resultObj?.dirs)
    ? resultObj.dirs
    : Array.isArray(stateObj?.dirs)
      ? stateObj.dirs
      : [];
  const mountedDirs = Array.isArray(resultObj?.mounted_dirs)
    ? resultObj.mounted_dirs
    : Array.isArray(stateObj?.mounted_dirs)
      ? stateObj.mounted_dirs
      : [];
  const autoAttachPaths =
    resultObj?.auto_attach_paths ??
    stateObj?.auto_attach_paths ??
    "auto";
  const maxAutoAttachRetries = Number.isInteger(resultObj?.max_auto_attach_retries)
    ? resultObj.max_auto_attach_retries
    : Number.isInteger(stateObj?.max_auto_attach_retries)
      ? stateObj.max_auto_attach_retries
      : 1;
  const autoAttach =
    resultObj?.auto_attach ??
    stateObj?.auto_attach ??
    null;
  return {
    tool_hops: toolHops,
    hop_count: hopCount,
    redactions_count: redactionsCount,
    pending_approval: pendingApproval,
    workspace_changes: workspaceChanges,
    verify_loop: verifyLoop,
    dirs,
    mounted_dirs: mountedDirs,
    auto_attach_paths: autoAttachPaths,
    max_auto_attach_retries: maxAutoAttachRetries,
    auto_attach: autoAttach,
    gemini_plus: geminiPlus,
    gemini_tool: geminiTool,
    gemini_apps: geminiApps,
  };
}

const TOOL_PRESETS_CATALOG = [
  {
    id: "none",
    label: "关闭 (none)",
    description: "默认关闭本地工具桥接，仅运行标准网页子代理会话。",
  },
  {
    id: "readonly",
    label: "只读工作区 (readonly)",
    description: "开放受沙箱约束的只读工具（fs_list / fs_read / fs_grep、受控 skill_list / skill_read 及只读探测预设）。",
  },
  {
    id: "write",
    label: "受控读写 (write · 写入需审批)",
    description: "在只读工作区工具基础上开放 fs_write / fs_patch；所有写入强制先生成 Unified Diff 并进入 WAITING_HUMAN 审批（绝不自动写入）。",
  },
  {
    id: "all",
    label: "全部受控 (all)",
    description: "包含读写工具与用户 tool-bridge.json 中声明的扩展工具；任何 write/exec 调用强制进入 WAITING_HUMAN 人工审批门禁。",
  },
];

const FALLBACK_BUILTIN_TOOLS = [
  { name: "fs_list", risk: "read", category: "builtin-fs", description: "列出工作区目录文件（跳过 .git / node_modules 与目录符号链接）" },
  { name: "fs_read", risk: "read", category: "builtin-fs", description: "按行读取工作区文本文件（凭证路径阻断 + 预出站密钥脱敏）" },
  { name: "fs_grep", risk: "read", category: "builtin-fs", description: "工作区关键字/受控正则检索（2000ms 防 ReDoS 截断）" },
  { name: "skill_list", risk: "read", category: "skills", description: "列出本次显式 --allow-skill 授权的本地技能" },
  { name: "skill_read", risk: "read", category: "skills", description: "读取已授权技能的 SKILL.md 与 references/** 文档" },
];

async function listToolsSafe({ toolsMode, workspace, allowSkills, skillDirs, toolConfigPath } = {}) {
  const mod = await loadToolsModule();
  if (mod && typeof mod.createToolRegistry === "function") {
    try {
      const mode = toolsMode && toolsMode !== "none" ? toolsMode : "readonly";
      const registry = mod.createToolRegistry({
        toolsMode: mode,
        workspace: workspace || undefined,
        allowSkills: Array.isArray(allowSkills) ? allowSkills : [],
        skillDirs: Array.isArray(skillDirs) ? skillDirs : [],
        toolConfigPath: toolConfigPath || undefined,
      });
      const specs = typeof registry?.listToolSpecs === "function"
        ? registry.listToolSpecs()
        : Array.isArray(registry?.tools)
          ? registry.tools.map((t) => ({
              name: t.name,
              description: t.description || "",
              risk: t.risk || "read",
              schema: t.schema || null,
            }))
          : [];
      return {
        source: "registry",
        enabled: Boolean(registry?.enabled),
        workspace: registry?.wsRoot || workspace || null,
        presets: TOOL_PRESETS_CATALOG,
        tools: specs.length > 0 ? specs : FALLBACK_BUILTIN_TOOLS,
      };
    } catch (err) {
      // If workspace was omitted and registry requires it, return catalog + optional bridge probe cleanly
      const bridgeTools = [];
      if (typeof mod.loadBridgeConfig === "function") {
        try {
          const cfg = mod.loadBridgeConfig({ toolConfigPath: toolConfigPath || undefined });
          if (Array.isArray(cfg?.tools)) {
            for (const bt of cfg.tools) {
              bridgeTools.push({
                name: bt.name,
                risk: bt.risk || "exec",
                category: "bridge",
                description: bt.description || "",
                available: bt.available !== false,
              });
            }
          }
        } catch {
          // ignore probe error
        }
      }
      return {
        source: "catalog",
        enabled: false,
        workspace: workspace || null,
        notice: err?.message || null,
        presets: TOOL_PRESETS_CATALOG,
        tools: [...FALLBACK_BUILTIN_TOOLS, ...bridgeTools],
      };
    }
  }
  return {
    source: "fallback",
    enabled: false,
    workspace: workspace || null,
    presets: TOOL_PRESETS_CATALOG,
    tools: FALLBACK_BUILTIN_TOOLS,
  };
}

function spawnDetachedResumeWorker(stateDir, jobId, currentState) {
  const { debugDir } = getJobPaths(stateDir, jobId);
  fs.mkdirSync(debugDir, { recursive: true });
  const workerLogPath = path.join(debugDir, "worker.log");
  const logFd = fs.openSync(workerLogPath, "a", 0o644);
  try {
    const workerArgs = [CLI_PATH, "run", "--job-id", jobId, "--state-dir", stateDir];
    const child = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        HOME: getRealHome(),
        WEB_AI_SUBAGENT_STATE_DIR: stateDir,
        WEB_AI_RESEARCH_STATE_DIR: stateDir,
      },
    });
    child.unref();
    const updatedState = {
      ...(currentState && typeof currentState === "object" ? currentState : {}),
      worker_pid: child.pid,
      updated_at: new Date().toISOString(),
    };
    writeJobState(stateDir, jobId, updatedState);
    return updatedState;
  } finally {
    fs.closeSync(logFd);
  }
}

async function resolveApprovalSafe(stateDir, jobId, callId, { decision, actor = "workbench", resumeRunner } = {}) {
  const normDecision =
    decision === "yes" ? "approve" : decision === "no" ? "deny" : String(decision || "").trim().toLowerCase();
  if (!["approve", "deny", "abort"].includes(normDecision)) {
    throw new PreconditionError("INVALID_DECISION", `decision must be one of: approve, deny, abort (got "${decision || ""}")`);
  }

  const effectiveResumeRunner =
    typeof resumeRunner === "function"
      ? resumeRunner
      : async ({ stateDir: sd, jobId: jid, state: nextState }) =>
          spawnDetachedResumeWorker(sd, jid, nextState);

  const mod = await loadApprovalsModule();
  if (mod && typeof mod.resolveJobApproval === "function") {
    return mod.resolveJobApproval(stateDir, jobId, callId, {
      decision: normDecision,
      actor,
      resumeRunner: effectiveResumeRunner,
    });
  }

  // Minimal atomic CAS fallback only if src/tools/approvals.mjs is not yet present on disk
  const st = reapJobIfZombie(stateDir, jobId);
  if (!st) {
    throw new PreconditionError("JOB_NOT_FOUND", `Job not found: ${jobId}`);
  }
  const pending = st.pending_approval || st.pendingApproval || null;
  const pendingCallId = pending?.call_id || pending?.callId || null;
  if (!pending || pendingCallId !== callId) {
    if (st.status !== "waiting_human") {
      throw new PreconditionError("APPROVAL_CONFLICT", `Job ${jobId} is not awaiting approval (status=${st.status})`);
    }
    throw new PreconditionError("APPROVAL_NOT_FOUND", `Approval call not found: ${callId}`);
  }
  if (st.status !== "waiting_human" || (pending.status && pending.status !== "pending" && pending.status !== "waiting_human")) {
    throw new PreconditionError("APPROVAL_CONFLICT", `Approval ${callId} has already been resolved or job is no longer waiting_human`);
  }

  const nowIso = new Date().toISOString();
  const { jobDir } = getJobPaths(stateDir, jobId);
  const resolvedPending = {
    ...pending,
    status: normDecision === "approve" ? "approved" : normDecision === "deny" ? "denied" : "aborted",
    decision: normDecision,
    actor,
    resolved_at: nowIso,
  };

  if (normDecision === "abort") {
    const nextState = {
      ...st,
      status: "aborted",
      phase: "aborted_by_human",
      reason: "ABORTED_BY_HUMAN",
      pending_approval: resolvedPending,
      completed_at: nowIso,
      updated_at: nowIso,
    };
    writeJobState(stateDir, jobId, nextState);
    appendEvent(jobDir, "TOOL_APPROVAL_RESOLVED", { call_id: callId, tool: pending.tool || null, decision: "abort", actor });
    return { ok: true, job_id: jobId, call_id: callId, decision: "abort", status: "aborted", state: nextState };
  }

  const nextState = {
    ...st,
    status: normDecision === "approve" ? "executing" : "running",
    phase: normDecision === "approve" ? "tool_executing" : "tool_denied_resuming",
    pending_approval: resolvedPending,
    updated_at: nowIso,
  };
  writeJobState(stateDir, jobId, nextState);
  appendEvent(jobDir, "TOOL_APPROVAL_RESOLVED", { call_id: callId, tool: pending.tool || null, decision: normDecision, actor });
  return { ok: true, job_id: jobId, call_id: callId, decision: normDecision, status: nextState.status, state: nextState };
}

function isTerminalStatus(status) {
  return (
    TERMINAL_STATUSES.has(status) ||
    status === "aborted" ||
    status === "aborted_by_human" ||
    status === "failed_precondition"
  );
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function safeTokenMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function hasValidSessionCookie(req, sessionToken) {
  const cookies = parseCookies(req.headers.cookie);
  return safeTokenMatch(cookies.war_sid || "", sessionToken);
}

function isAllowedSecFetchSite(req) {
  const raw = req.headers["sec-fetch-site"];
  if (raw === undefined || raw === null || raw === "") return true;
  const val = String(raw).trim().toLowerCase();
  return val === "none" || val === "same-origin";
}

function isLocalhostRedirectHost(hostHeader, actualPort) {
  const normalized = String(hostHeader || "").trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === `localhost:${actualPort}`) return true;
  if (actualPort === 80 && normalized === "localhost") return true;
  return false;
}

function isCanonicalHost(hostHeader, actualPort) {
  const normalized = String(hostHeader || "").trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === `127.0.0.1:${actualPort}`) return true;
  if (actualPort === 80 && normalized === "127.0.0.1") return true;
  return false;
}

function isCanonicalOrigin(originHeader, actualPort) {
  const normalized = String(originHeader || "").trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === `http://127.0.0.1:${actualPort}`) return true;
  if (actualPort === 80 && normalized === "http://127.0.0.1") return true;
  return false;
}

function sanitizeUploadFileName(rawHeader) {
  let decoded = "upload.bin";
  if (typeof rawHeader === "string" && rawHeader.trim()) {
    try {
      decoded = decodeURIComponent(rawHeader.trim());
    } catch {
      decoded = rawHeader.trim();
    }
  }
  let base = decoded.replace(/\\/g, "/").split("/").pop() || "upload.bin";
  base = base.replace(/[\x00-\x1f\x7f]/g, "").replace(/^\.+/, "").trim();
  if (!base || base === "." || base === "..") {
    base = "upload.bin";
  }
  if (base.length > 180) {
    const ext = path.extname(base).slice(0, 20);
    base = base.slice(0, Math.max(1, 180 - ext.length)) + ext;
  }
  return base;
}

function injectWorkbenchTokenMeta(html, sessionToken) {
  const metaTag = `<meta name="x-workbench-token" content="${sessionToken}" />`;
  const existingRe = /<meta\s+name="x-workbench-token"[^>]*>/i;
  if (existingRe.test(html)) {
    return html.replace(existingRe, () => metaTag);
  }
  if (html.includes("</head>")) {
    return html.replace("</head>", () => `  ${metaTag}\n</head>`);
  }
  return `${metaTag}\n${html}`;
}

function readBodyJson(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function readPromptPreview(stateDir, jobId) {
  try {
    const { promptPath } = getJobPaths(stateDir, jobId);
    if (!fs.existsSync(promptPath)) return "";
    return fs.readFileSync(promptPath, "utf8").trim().replace(/\s+/g, " ").slice(0, 140);
  } catch {
    return "";
  }
}

function readEventsArray(eventsPath) {
  if (!fs.existsSync(eventsPath)) return [];
  try {
    return fs
      .readFileSync(eventsPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function listDebugImages(debugDir) {
  if (!fs.existsSync(debugDir)) return [];
  try {
    return fs
      .readdirSync(debugDir)
      .filter((f) => PNG_NAME_RE.test(f))
      .sort();
  } catch {
    return [];
  }
}

function inspectStagingStats(stateDir) {
  const stagingDir = getStagingDirPath(stateDir);
  if (!fs.existsSync(stagingDir)) {
    return { dir: stagingDir, uploads: 0, total_bytes: 0 };
  }
  let uploads = 0;
  let totalBytes = 0;
  try {
    for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      uploads += 1;
      const subDir = path.join(stagingDir, entry.name);
      try {
        for (const f of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (!f.isFile()) continue;
          try {
            totalBytes += fs.statSync(path.join(subDir, f.name)).size;
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return { dir: stagingDir, uploads, total_bytes: totalBytes };
}

function resolveStagedUploadPaths(stateDir, uploadIds) {
  if (!Array.isArray(uploadIds) || uploadIds.length === 0) return [];
  const stagingDir = getStagingDirPath(stateDir);
  const resolvedPaths = [];
  for (const rawId of uploadIds) {
    const uploadId = String(rawId || "").trim();
    if (!UPLOAD_ID_RE.test(uploadId)) {
      throw new PreconditionError("ERR_FILE_INVALID", `Invalid upload_id: ${uploadId}`);
    }
    const uploadDir = path.join(stagingDir, uploadId);
    if (!fs.existsSync(uploadDir) || !fs.statSync(uploadDir).isDirectory()) {
      throw new PreconditionError("ERR_FILE_INVALID", `Staged upload not found: ${uploadId}`);
    }
    const entries = fs.readdirSync(uploadDir, { withFileTypes: true }).filter((d) => d.isFile());
    if (entries.length === 0) {
      throw new PreconditionError("ERR_FILE_INVALID", `Staged upload contains no file: ${uploadId}`);
    }
    resolvedPaths.push(path.join(uploadDir, entries[0].name));
  }
  return resolvedPaths;
}

function fallbackAbortJob(stateDir, jobId) {
  const st = reapJobIfZombie(stateDir, jobId);
  if (!st) return null;
  if (isTerminalStatus(st.status)) {
    return { already_terminal: true, status: st.status, state: st };
  }

  let signaled = false;
  const workerPid = Number(st.worker_pid);
  if (
    Number.isInteger(workerPid) &&
    workerPid > 0 &&
    workerPid !== process.pid &&
    isProcessSameInstance(workerPid, st.worker_start_time)
  ) {
    try {
      process.kill(workerPid, "SIGTERM");
      signaled = true;
    } catch {
      // ignore if already exited
    }
  }

  if (st.provider) {
    try {
      releaseProviderLock(stateDir, st.provider, jobId);
    } catch {
      // ignore
    }
  }

  const now = new Date().toISOString();
  const next = {
    ...st,
    status: "aborted",
    phase: "aborted",
    error: {
      code: "USER_ABORT",
      message: "Aborted by user request",
      category: "PRECONDITION_ERROR",
    },
    completed_at: now,
    updated_at: now,
  };
  writeJobState(stateDir, jobId, next);
  const { jobDir } = getJobPaths(stateDir, jobId);
  appendEvent(jobDir, "JOB_ABORTED", {
    reason: "USER_ABORT",
    worker_pid: st.worker_pid || null,
    signaled,
  });
  return { already_terminal: false, signaled, status: "aborted", state: next };
}

function appendDriverAndSafetyCliArgs(args, spec, rawBody = {}) {
  const driver = spec?.driver || (typeof rawBody.driver === "string" ? rawBody.driver.trim().toLowerCase() : "");
  if (driver && VALID_DRIVER_KINDS.has(driver)) {
    args.push("--driver", driver);
  }
  const cdpUrl = spec?.cdpUrl || rawBody.cdp_url || rawBody.cdpUrl || "";
  if (typeof cdpUrl === "string" && cdpUrl.trim()) {
    args.push("--cdp-url", cdpUrl.trim());
  }
  const safety = spec?.safety || (typeof rawBody.safety === "string" ? rawBody.safety.trim().toLowerCase() : "");
  if (safety && VALID_SAFETY_MODES.has(safety)) {
    args.push("--safety", safety);
  }
  if (spec?.acceptRisk || rawBody.accept_risk || rawBody.acceptRisk) {
    args.push("--accept-risk");
  }
  if (spec?.headless || rawBody.headless) {
    args.push("--headless");
  }
}

function appendSessionAndArtifactCliArgs(args, spec, rawBody = {}) {
  const session = spec?.session ?? rawBody.session;
  if (typeof session === "string" && session.trim()) {
    args.push("--session", session.trim());
  }
  if (spec?.continueLast || rawBody.continue_last || rawBody.continueLast) {
    args.push("--continue-last");
  }
  const topic = spec?.topic ?? rawBody.topic;
  if (typeof topic === "string" && topic.trim()) {
    args.push("--topic", topic.trim());
  }
  const route = spec?.route ?? rawBody.route;
  if (typeof route === "string" && (route.trim().toLowerCase() === "auto" || route.trim().toLowerCase() === "new")) {
    args.push("--route", route.trim().toLowerCase());
  }
  const downloadArtifacts =
    spec?.downloadArtifacts !== undefined
      ? spec.downloadArtifacts
      : rawBody.download_artifacts !== undefined
        ? rawBody.download_artifacts
        : rawBody.downloadArtifacts;
  if (downloadArtifacts === false) {
    args.push("--no-download-artifacts");
  }
}

function appendToolsCliArgs(args, spec, rawBody = {}) {
  const tools = spec?.tools ?? rawBody.tools;
  if (typeof tools === "string" && tools.trim() && tools.trim().toLowerCase() !== "none") {
    args.push("--tools", tools.trim());
  }
  const workspace = spec?.workspace ?? rawBody.workspace;
  if (typeof workspace === "string" && workspace.trim()) {
    args.push("--workspace", workspace.trim());
  }
  const rawSkillDirs = Array.isArray(spec?.skillDirs)
    ? spec.skillDirs
    : Array.isArray(rawBody.skill_dirs ?? rawBody.skillDirs)
      ? (rawBody.skill_dirs ?? rawBody.skillDirs)
      : typeof rawBody.skill === "string" && rawBody.skill.trim()
        ? [rawBody.skill.trim()]
        : [];
  for (const sd of rawSkillDirs) {
    const s = String(sd || "").trim();
    if (s) args.push("--skill", s);
  }
  const rawAllowSkills = Array.isArray(spec?.allowSkills)
    ? spec.allowSkills
    : Array.isArray(rawBody.allow_skills ?? rawBody.allowSkills)
      ? (rawBody.allow_skills ?? rawBody.allowSkills)
      : typeof (rawBody.allow_skill ?? rawBody.allowSkill) === "string"
        ? String(rawBody.allow_skill ?? rawBody.allowSkill)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
  if (rawAllowSkills.length > 0) {
    args.push("--allow-skill", rawAllowSkills.join(","));
  }
  const maxToolHops = Number(spec?.maxToolHops ?? rawBody.max_tool_hops ?? rawBody.maxToolHops);
  if (Number.isInteger(maxToolHops) && maxToolHops >= 1 && maxToolHops <= 10) {
    args.push("--max-tool-hops", String(maxToolHops));
  }
  const toolConfig = spec?.toolConfig ?? rawBody.tool_config ?? rawBody.toolConfig;
  if (typeof toolConfig === "string" && toolConfig.trim()) {
    args.push("--tool-config", toolConfig.trim());
  }
  const geminiTool = spec?.geminiTool ?? rawBody.gemini_tool ?? rawBody.geminiTool;
  if (typeof geminiTool === "string" && geminiTool.trim()) {
    args.push("--gemini-tool", geminiTool.trim().toLowerCase());
  }
  const rawGeminiApps = Array.isArray(spec?.geminiApps)
    ? spec.geminiApps
    : Array.isArray(rawBody.gemini_apps ?? rawBody.geminiApps)
      ? (rawBody.gemini_apps ?? rawBody.geminiApps)
      : typeof (rawBody.gemini_app ?? rawBody.geminiApp ?? rawBody.gemini_apps) === "string"
        ? String(rawBody.gemini_app ?? rawBody.geminiApp ?? rawBody.gemini_apps)
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : [];
  if (rawGeminiApps.length > 0) {
    args.push("--gemini-app", rawGeminiApps.join(","));
  }
  const verifyPreset = rawBody.verify_preset ?? rawBody.verifyPreset;
  if (typeof verifyPreset === "string" && verifyPreset.trim()) {
    args.push("--verify-preset", verifyPreset.trim());
  }
  const verifyScript = rawBody.verify_script ?? rawBody.verifyScript;
  if (typeof verifyScript === "string" && verifyScript.trim()) {
    args.push("--verify-script", verifyScript.trim());
  }
  const verifyBin = rawBody.verify_bin ?? rawBody.verifyBin;
  if (typeof verifyBin === "string" && verifyBin.trim()) {
    args.push("--verify-bin", verifyBin.trim());
  }
  const rawVerifyArgs = Array.isArray(rawBody.verify_args ?? rawBody.verifyArgs)
    ? (rawBody.verify_args ?? rawBody.verifyArgs)
    : [];
  for (const va of rawVerifyArgs) {
    if (va !== undefined && va !== null && String(va) !== "") {
      args.push("--verify-arg", String(va));
    }
  }
  const rawVerifyFiles = Array.isArray(rawBody.verify_files ?? rawBody.verifyFiles)
    ? (rawBody.verify_files ?? rawBody.verifyFiles)
    : typeof (rawBody.verify_files ?? rawBody.verifyFiles) === "string"
      ? String(rawBody.verify_files ?? rawBody.verifyFiles).split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
      : [];
  for (const vf of rawVerifyFiles) {
    if (typeof vf === "string" && vf.trim()) {
      args.push("--verify-file", vf.trim());
    }
  }
  const verifyMaxRounds = Number(rawBody.verify_max_rounds ?? rawBody.verifyMaxRounds);
  if (Number.isInteger(verifyMaxRounds) && verifyMaxRounds >= 1 && verifyMaxRounds <= 5) {
    args.push("--verify-max-rounds", String(verifyMaxRounds));
  }
  const verifyTimeoutSec = Number(rawBody.verify_timeout_sec ?? rawBody.verifyTimeoutSec);
  if (Number.isInteger(verifyTimeoutSec) && verifyTimeoutSec >= 5 && verifyTimeoutSec <= 600) {
    args.push("--verify-timeout-sec", String(verifyTimeoutSec));
  }
  const verifyPassRegex = rawBody.verify_pass_regex ?? rawBody.verifyPassRegex;
  if (typeof verifyPassRegex === "string" && verifyPassRegex.trim()) {
    args.push("--verify-pass-regex", verifyPassRegex.trim());
  }
  const verifyFailRegex = rawBody.verify_fail_regex ?? rawBody.verifyFailRegex;
  if (typeof verifyFailRegex === "string" && verifyFailRegex.trim()) {
    args.push("--verify-fail-regex", verifyFailRegex.trim());
  }
  const verifyPrompt = rawBody.verify_prompt ?? rawBody.verifyPrompt;
  if (typeof verifyPrompt === "string" && verifyPrompt.trim()) {
    args.push("--verify-prompt", verifyPrompt.trim());
  }
  const verifyCwd = rawBody.verify_cwd ?? rawBody.verifyCwd;
  if (typeof verifyCwd === "string" && verifyCwd.trim()) {
    args.push("--verify-cwd", verifyCwd.trim());
  }
}

async function buildDoctorPayload(stateDir) {
  ensureStateDirs(stateDir);
  const [safety, drivers] = await Promise.all([
    getSafetySnapshot(stateDir),
    probeDriversSafe(),
  ]);
  const egoBin = resolveEgoBrowserBin();
  return {
    ok: true,
    state_dir: stateDir,
    ego_browser_ready: Boolean(egoBin && fs.existsSync(egoBin)),
    handoff_alert_ready: fs.existsSync(resolveHandoffAlertBin()),
    drivers,
    safety,
    staging: inspectStagingStats(stateDir),
    locks: inspectLocks(stateDir),
    circuit_breakers: {
      gemini: getCircuitBreaker(stateDir, "gemini"),
      chatgpt: getCircuitBreaker(stateDir, "chatgpt"),
      deepseek: getCircuitBreaker(stateDir, "deepseek"),
      claude: getCircuitBreaker(stateDir, "claude"),
    },
  };
}

function handleBinaryUpload(req, res, stateDir, maxUploadBytes) {
  return new Promise((resolve) => {
    const effectiveMaxBytes = Number(maxUploadBytes) > 0 ? Number(maxUploadBytes) : MAX_FILE_BYTES;
    const stagingDir = getStagingDirPath(stateDir);
    fs.mkdirSync(stagingDir, { recursive: true });

    const sendPayloadTooLarge = (message) => {
      const errBody = JSON.stringify({
        ok: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message,
          category: "PRECONDITION_ERROR",
        },
      });
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        try {
          req.destroy();
        } catch {
          // ignore
        }
        resolve();
      };
      res.once("finish", done);
      res.once("close", done);
      res.writeHead(413, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "close",
        "Content-Length": Buffer.byteLength(errBody),
      });
      res.end(errBody);
    };

    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > effectiveMaxBytes) {
      req.pause();
      sendPayloadTooLarge(
        `Upload exceeds maximum allowed size (${declaredLength} > ${effectiveMaxBytes} bytes)`
      );
      return;
    }

    const safeBaseName = sanitizeUploadFileName(req.headers["x-file-name"]);
    const uploadId = `upl_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const uploadDir = path.join(stagingDir, uploadId);
    const destPath = path.join(uploadDir, safeBaseName);
    fs.mkdirSync(uploadDir, { recursive: true });

    const hash = crypto.createHash("sha256");
    const ws = fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 });
    let totalBytes = 0;
    let aborted = false;
    let finished = false;

    const cleanupPartial = () => {
      try {
        ws.destroy();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(uploadDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    const finishResolve = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    ws.on("error", (err) => {
      if (aborted || finished) return;
      aborted = true;
      cleanupPartial();
      sendJson(res, 500, {
        ok: false,
        error: { code: "UPLOAD_WRITE_ERROR", message: err?.message || "Failed to write upload" },
      });
      finishResolve();
    });

    req.on("data", (chunk) => {
      if (aborted || finished) return;
      totalBytes += chunk.length;
      if (totalBytes > effectiveMaxBytes) {
        aborted = true;
        req.pause();
        cleanupPartial();
        ws.once("close", () => {
          try {
            fs.rmSync(uploadDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        });
        sendPayloadTooLarge(
          `Upload exceeds maximum allowed size (${totalBytes} > ${effectiveMaxBytes} bytes)`
        );
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        req.pause();
        ws.once("drain", () => {
          if (!aborted && !finished) req.resume();
        });
      }
    });

    req.on("end", () => {
      if (aborted || finished) return;
      ws.end();
    });

    ws.once("finish", () => {
      if (aborted || finished) return;
      let realPath = destPath;
      try {
        realPath = fs.realpathSync(destPath);
      } catch {
        // keep destPath
      }
      const sha256 = hash.digest("hex");
      sendJson(res, 201, {
        ok: true,
        upload_id: uploadId,
        filename: safeBaseName,
        size: totalBytes,
        sha256,
        path: realPath,
      });
      finishResolve();
    });

    req.on("aborted", () => {
      if (aborted || finished) return;
      aborted = true;
      cleanupPartial();
      finishResolve();
    });

    req.on("error", () => {
      if (aborted || finished) return;
      aborted = true;
      cleanupPartial();
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 400, {
          ok: false,
          error: { code: "UPLOAD_STREAM_ERROR", message: "Upload stream interrupted" },
        });
      }
      finishResolve();
    });
  });
}

function isSubPathStrict(targetReal, rootReal) {
  const rel = path.relative(rootReal, targetReal);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function createWebServer({
  stateDir,
  host = "127.0.0.1",
  port = 3858,
  allowDirs = [],
  sessionToken,
  maxUploadBytes = MAX_FILE_BYTES,
  resumeRunner,
} = {}) {
  if (host && host !== "127.0.0.1") {
    throw new Error(`Refusing to bind web workbench to non-loopback host "${host}". Only 127.0.0.1 is allowed.`);
  }

  const resolvedStateDir = resolveStateDir(stateDir);
  ensureStateDirs(resolvedStateDir);
  fs.mkdirSync(getStagingDirPath(resolvedStateDir), { recursive: true });
  runSafeStagingCleanup(resolvedStateDir);

  const token =
    typeof sessionToken === "string" && sessionToken.trim()
      ? sessionToken.trim()
      : crypto.randomBytes(24).toString("hex");
  const bootId = crypto.randomUUID();
  const extraDirs = Array.isArray(allowDirs) ? allowDirs.filter(Boolean) : [];
  const embedTokens = new Map();

  const pruneEmbedTokens = () => {
    const now = Date.now();
    for (const [k, v] of embedTokens.entries()) {
      if (!v || v.expiresAt <= now) embedTokens.delete(k);
    }
  };

  const mintEmbedToken = (jobIds = []) => {
    pruneEmbedTokens();
    const t = crypto.randomBytes(18).toString("hex");
    embedTokens.set(t, {
      jobIds: new Set(jobIds.filter((id) => JOB_ID_RE.test(id))),
      expiresAt: Date.now() + 15 * 60 * 1000,
    });
    return t;
  };

  const hasValidEmbedToken = (rawToken, jobId) => {
    if (!rawToken || typeof rawToken !== "string") return false;
    pruneEmbedTokens();
    const entry = embedTokens.get(rawToken.trim());
    if (!entry) return false;
    if (entry.jobIds.size === 0) return true;
    return entry.jobIds.has(jobId);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const actualPort =
        addr && typeof addr === "object" && Number.isInteger(addr.port) && addr.port > 0
          ? addr.port
          : Number(port) || 3858;
      const canonicalHost = `127.0.0.1:${actualPort}`;
      const canonicalOrigin = `http://${canonicalHost}`;
      const hostHeader = String(req.headers.host || "");

      const url = new URL(req.url || "/", canonicalOrigin);
      const pathname = url.pathname;

      // 1. Static HTML shell: GET / or GET /index.html
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        if (isLocalhostRedirectHost(hostHeader, actualPort)) {
          res.writeHead(302, {
            Location: `${canonicalOrigin}/`,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        if (!isCanonicalHost(hostHeader, actualPort)) {
          sendJson(res, 403, {
            ok: false,
            error: { code: "FORBIDDEN_HOST", message: `Host must be ${canonicalHost}` },
          });
          return;
        }
        if (!isAllowedSecFetchSite(req)) {
          sendJson(res, 403, {
            ok: false,
            error: { code: "FORBIDDEN_CROSS_SITE", message: "Cross-site access is forbidden" },
          });
          return;
        }
        const rawHtml = fs.readFileSync(HTML_PATH, "utf8");
        const html = injectWorkbenchTokenMeta(rawHtml, token);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "frame-ancestors 'none'",
          "Set-Cookie": `war_sid=${token}; HttpOnly; SameSite=Strict; Path=/`,
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      // 1b. Embeddable SSE Subagent Feedback Card: GET /embed/card?jobs=id1,id2[,id3]
      if (req.method === "GET" && pathname === "/embed/card") {
        if (isLocalhostRedirectHost(hostHeader, actualPort)) {
          res.writeHead(302, {
            Location: `${canonicalOrigin}${req.url || "/embed/card"}`,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        if (!isCanonicalHost(hostHeader, actualPort)) {
          sendJson(res, 403, {
            ok: false,
            error: { code: "FORBIDDEN_HOST", message: `Host must be ${canonicalHost}` },
          });
          return;
        }
        const jobsParam = String(url.searchParams.get("jobs") || "").trim();
        const requestedIds = jobsParam
          ? jobsParam.split(",").map((s) => s.trim()).filter((id) => JOB_ID_RE.test(id))
          : listJobs(resolvedStateDir, 2).map((j) => j.job_id);
        const scopedToken = mintEmbedToken(requestedIds);
        const rawEmbedHtml = fs.existsSync(EMBED_HTML_PATH)
          ? fs.readFileSync(EMBED_HTML_PATH, "utf8")
          : "<!doctype html><html><body>embed-card.html not built</body></html>";
        const metaInject = `<meta name="x-embed-token" content="${scopedToken}" /><meta name="x-embed-jobs" content="${requestedIds.join(",")}" />`;
        const embedHtml = rawEmbedHtml.includes("</head>")
          ? rawEmbedHtml.replace("</head>", () => `  ${metaInject}\n</head>`)
          : `${metaInject}\n${rawEmbedHtml}`;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
          "Content-Length": Buffer.byteLength(embedHtml),
        });
        res.end(embedHtml);
        return;
      }

      // Enforce canonical Host on all /api/* routes (and any other non-root paths)
      if (!isCanonicalHost(hostHeader, actualPort)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: "FORBIDDEN_HOST", message: `Host must be ${canonicalHost}` },
        });
        return;
      }

      // Enforce Sec-Fetch-Site on /api/* when present (allow scoped embed_token on read-only job/stream/download routes)
      const queryEmbedToken = url.searchParams.get("embed_token") || "";
      const isReadOnlyEmbedAllowed =
        req.method === "GET" &&
        Boolean(queryEmbedToken) &&
        /^\/api\/jobs\/[^/]+(?:\/stream|\/debug\/[^/]+|\/downloads\/[^/]+)?$/.test(pathname);
      if (pathname.startsWith("/api/") && !isReadOnlyEmbedAllowed && !isAllowedSecFetchSite(req)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: "FORBIDDEN_CROSS_SITE", message: "Cross-site API requests are forbidden" },
        });
        return;
      }

      // Enforce Origin + war_sid Cookie + X-Workbench-Token (or X-WebAI-CSRF) on ALL state-changing routes (POST / DELETE / PUT / PATCH)
      const isMutatingMethod =
        req.method === "POST" ||
        req.method === "DELETE" ||
        req.method === "PUT" ||
        req.method === "PATCH";
      const isApprovalRoute =
        req.method === "POST" && /^\/api\/jobs\/[^/]+\/approvals\/[^/]+$/.test(pathname);
      if (isMutatingMethod && pathname.startsWith("/api/")) {
        if (!isCanonicalOrigin(req.headers.origin, actualPort)) {
          sendJson(res, 403, {
            ok: false,
            error: { code: "FORBIDDEN_ORIGIN", message: `Origin must be ${canonicalOrigin}` },
          });
          return;
        }
        if (isApprovalRoute) {
          const sfs = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
          if (sfs !== "same-origin") {
            sendJson(res, 403, {
              ok: false,
              error: {
                code: "FORBIDDEN_SEC_FETCH_SITE",
                message: "Approval endpoint requires Sec-Fetch-Site: same-origin",
              },
            });
            return;
          }
          const ct = String(req.headers["content-type"] || "").trim().toLowerCase();
          if (!ct.includes("application/json")) {
            sendJson(res, 415, {
              ok: false,
              error: {
                code: "UNSUPPORTED_MEDIA_TYPE",
                message: "Approval endpoint requires Content-Type: application/json",
              },
            });
            return;
          }
        }
        if (!hasValidSessionCookie(req, token)) {
          sendJson(res, isApprovalRoute ? 403 : 401, {
            ok: false,
            error: {
              code: isApprovalRoute ? "FORBIDDEN_SESSION" : "UNAUTHORIZED_SESSION",
              message: "Missing or invalid war_sid cookie",
            },
          });
          return;
        }
        const headerToken = String(
          req.headers["x-workbench-token"] || req.headers["x-webai-csrf"] || ""
        );
        if (!safeTokenMatch(headerToken, token)) {
          sendJson(res, isApprovalRoute ? 403 : 401, {
            ok: false,
            error: {
              code: isApprovalRoute ? "FORBIDDEN_CSRF" : "UNAUTHORIZED_TOKEN",
              message: "Missing or invalid X-Workbench-Token / X-WebAI-CSRF header",
            },
          });
          return;
        }
      }

      // 2. Doctor / health (includes safety snapshot + drivers probe + 3 providers)
      if (req.method === "GET" && pathname === "/api/doctor") {
        const doctorPayload = await buildDoctorPayload(resolvedStateDir);
        sendJson(res, 200, { boot_id: bootId, ...doctorPayload });
        return;
      }

      // 2-tools. Tools & Presets Catalog: GET /api/tools
      if (req.method === "GET" && pathname === "/api/tools") {
        const toolsMode = String(url.searchParams.get("tools") || "readonly").trim();
        const workspace = String(url.searchParams.get("workspace") || "").trim();
        const allowSkillParam = String(url.searchParams.get("allow_skill") || url.searchParams.get("allowSkills") || "").trim();
        const allowSkills = allowSkillParam
          ? allowSkillParam.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const toolConfigPath = String(url.searchParams.get("tool_config") || "").trim();
        const payload = await listToolsSafe({
          toolsMode,
          workspace: workspace || undefined,
          allowSkills,
          toolConfigPath: toolConfigPath || undefined,
        });
        sendJson(res, 200, { ok: true, boot_id: bootId, ...payload });
        return;
      }

      // 2a. Safety Policy Status & Toggle: GET /api/safety & POST /api/safety
      if (req.method === "GET" && pathname === "/api/safety") {
        const snapshot = await getSafetySnapshot(resolvedStateDir);
        sendJson(res, 200, { ok: true, boot_id: bootId, ...snapshot });
        return;
      }

      if (req.method === "POST" && pathname === "/api/safety") {
        const body = await readBodyJson(req);
        try {
          const snapshot = await applySafetyMode(resolvedStateDir, {
            mode: body.mode,
            acceptRisk: Boolean(body.accept_risk ?? body.acceptRisk),
            ttlMs: body.ttl_ms ?? body.ttlMs,
            source: "workbench",
          });
          sendJson(res, 200, { ok: true, boot_id: bootId, ...snapshot });
          return;
        } catch (err) {
          if (err instanceof PreconditionError || err?.category === "PRECONDITION_ERROR") {
            sendJson(res, 400, {
              ok: false,
              error: {
                code: err.code || "PRECONDITION_ERROR",
                message: err.message || "Invalid safety policy request",
                category: "PRECONDITION_ERROR",
              },
            });
            return;
          }
          throw err;
        }
      }

      // 2b. Sessions Registry API: GET /api/sessions, GET /api/sessions/:id, DELETE /api/sessions/:id
      if (req.method === "GET" && pathname === "/api/sessions") {
        const providerFilter = String(url.searchParams.get("provider") || "").trim().toLowerCase();
        const topicFilter = String(url.searchParams.get("topic") || "").trim();
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const sessions = await listSessionsSafe(resolvedStateDir, {
          provider: providerFilter && ALL_PROVIDERS.has(providerFilter) ? providerFilter : undefined,
          topic: topicFilter || undefined,
          limit,
        });
        sendJson(res, 200, { ok: true, boot_id: bootId, count: sessions.length, sessions });
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const sessionRef = decodeURIComponent(sessionMatch[1]);
        if (req.method === "GET") {
          const session = await getSessionSafe(resolvedStateDir, sessionRef);
          if (!session) {
            sendJson(res, 404, {
              ok: false,
              error: { code: "SESSION_NOT_FOUND", message: `Session not found: ${sessionRef}`, category: "PRECONDITION_ERROR" },
            });
            return;
          }
          sendJson(res, 200, { ok: true, boot_id: bootId, session });
          return;
        }
        if (req.method === "DELETE") {
          const resDel = await deleteSessionSafe(resolvedStateDir, sessionRef);
          const deleted = Boolean(resDel?.deleted || resDel === true);
          if (!deleted) {
            sendJson(res, 404, {
              ok: false,
              error: { code: "SESSION_NOT_FOUND", message: `Session not found: ${sessionRef}`, category: "PRECONDITION_ERROR" },
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            boot_id: bootId,
            deleted: true,
            session_id: resDel?.session?.session_id || sessionRef,
          });
          return;
        }
      }

      // 2c. DevSpace Telemetry Summary: GET /api/stats/summary or /api/metrics
      if (req.method === "GET" && (pathname === "/api/stats/summary" || pathname === "/api/metrics")) {
        const scope = url.searchParams.get("scope") || "all_time";
        const summary = ensureSavedUsdFields(summarizeTelemetryLedger(resolvedStateDir, { scope }));
        const safety = await getSafetySnapshot(resolvedStateDir);
        sendJson(res, 200, {
          ok: true,
          boot_id: bootId,
          locks: inspectLocks(resolvedStateDir),
          safety,
          ...summary,
        });
        return;
      }

      // 2d. Multi-Provider Parallel Compare (2-way or 3-way): POST /api/compare
      if (req.method === "POST" && pathname === "/api/compare") {
        const body = await readBodyJson(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          sendJson(res, 400, {
            ok: false,
            error: { code: "MISSING_PROMPT", message: "prompt is required", category: "PRECONDITION_ERROR" },
          });
          return;
        }
        const batchId = `cmp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;

        // Resolve requested providers (default ["gemini","chatgpt"]; supports 3-way ["gemini","chatgpt","deepseek"])
        let requestedProviders = ["gemini", "chatgpt"];
        if (Array.isArray(body.providers) && body.providers.length > 0) {
          requestedProviders = body.providers.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean);
        } else if (typeof body.providers === "string" && body.providers.trim()) {
          requestedProviders = body.providers.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
        } else if (body.all === true) {
          requestedProviders = ["gemini", "chatgpt", "deepseek", "claude"];
        }
        requestedProviders = Array.from(new Set(requestedProviders));
        const invalidProv = requestedProviders.find((p) => !ALL_PROVIDERS.has(p));
        if (requestedProviders.length === 0 || invalidProv) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: "INVALID_PROVIDER",
              message: `Invalid provider in compare list: "${invalidProv || ""}". Expected gemini, chatgpt, deepseek, or claude.`,
              category: "PRECONDITION_ERROR",
            },
          });
          return;
        }

        const specs = [];
        try {
          const stagedPaths = resolveStagedUploadPaths(resolvedStateDir, body.upload_ids);
          const rawLocalFiles = Array.isArray(body.files)
            ? body.files
            : typeof body.files === "string" && body.files.trim()
              ? [body.files.trim()]
              : [];
          const rawLocalDirs = Array.isArray(body.dirs)
            ? body.dirs
            : typeof body.dirs === "string" && body.dirs.trim()
              ? body.dirs.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
              : [];
          const combinedPaths = Array.from(
            new Set([...rawLocalFiles, ...stagedPaths].map((p) => String(p || "").trim()).filter(Boolean))
          );
          const requestedMode = String(body.mode || "search").trim().toLowerCase();
          const commonExtra = {
            driver: body.driver,
            cdpUrl: body.cdp_url ?? body.cdpUrl,
            safety: body.safety,
            acceptRisk: Boolean(body.accept_risk ?? body.acceptRisk),
            headless: Boolean(body.headless),
            session: body.session,
            continueLast: Boolean(body.continue_last ?? body.continueLast),
            topic: body.topic,
            route: body.route,
            downloadArtifacts: body.download_artifacts ?? body.downloadArtifacts,
            onApproval: body.on_approval ?? body.onApproval,
            allowDegraded: Boolean(body.allow_degraded ?? body.allowDegraded),
            files: combinedPaths,
            dirs: rawLocalDirs,
            autoAttachPaths: body.auto_attach_paths ?? body.autoAttachPaths,
            maxAutoAttachRetries: body.max_auto_attach_retries ?? body.maxAutoAttachRetries,
            prompt,
            timeoutSec: body.timeout_sec ?? body.timeoutSec,
            source: "workbench",
          };

          for (const p of requestedProviders) {
            let modeForP = "standard";
            if (p === "gemini") {
              modeForP =
                requestedMode === "task"
                  ? "task"
                  : requestedMode === "deep_research"
                    ? "deep_research"
                    : requestedMode === "search"
                      ? "search"
                      : "standard";
            } else if (p === "chatgpt" || p === "claude") {
              modeForP =
                requestedMode === "deep_research"
                  ? "deep_research"
                  : requestedMode === "search"
                    ? "search"
                    : "standard";
            } else if (p === "deepseek") {
              modeForP = requestedMode === "search" ? "search" : "standard";
            }

            const spec = normalizeRunSpec(
              {
                ...commonExtra,
                provider: p,
                model: p === "gemini" ? (body.model || "hydrogen") : p === "claude" ? body.model : undefined,
                thinking:
                  p === "gemini"
                    ? body.thinking
                    : p === "deepseek"
                      ? (body.deepseek_thinking ?? (body.thinking ? "on" : undefined))
                      : p === "claude"
                        ? body.thinking
                        : undefined,
                localBridge: p === "gemini" ? (body.local_bridge ?? body.localBridge) : undefined,
                mode: modeForP,
              },
              { stateDir: resolvedStateDir, enforceAllowedRoots: true, extraDirs, maxFileBytes: maxUploadBytes, prompt }
            );
            specs.push(spec);
          }
        } catch (err) {
          if (err instanceof PreconditionError || err?.category === "PRECONDITION_ERROR") {
            const isAccessDenied =
              (err.code === "ERR_FILE_INVALID" || err.code === SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED) &&
              /outside allowed roots|access denied|sandbox/i.test(String(err.message || ""));
            sendJson(res, isAccessDenied ? 403 : 400, {
              ok: false,
              error: { code: err.code || "PRECONDITION_ERROR", message: err.message, category: "PRECONDITION_ERROR" },
            });
            return;
          }
          throw err;
        }

        const submitOne = (spec) => {
          const args = [
            CLI_PATH,
            "submit",
            "--provider",
            spec.provider,
            "--prompt",
            prompt,
            "--state-dir",
            resolvedStateDir,
            "--source",
            "workbench",
            "--meta-json",
            JSON.stringify({ batch_id: batchId, compare: true, providers: requestedProviders }),
            "--json",
          ];
          if (spec.model) args.push("--model", spec.model);
          if (spec.mode === "deep_research") args.push("--deep-research");
          else if (spec.mode === "search") args.push("--search");
          else if (spec.mode === "task") args.push("--task");
          if (spec.thinking) args.push("--thinking", spec.thinking);
          if (spec.localBridge) args.push("--local-bridge", spec.localBridge);
          if (spec.onApproval) args.push("--on-approval", spec.onApproval);
          if (spec.allowDegraded) args.push("--allow-degraded");
          appendDriverAndSafetyCliArgs(args, spec, body);
          appendSessionAndArtifactCliArgs(args, spec, body);
          for (const fp of spec.filePaths) args.push("--file", fp);
          const rawTimeout = Number(body.timeout_sec ?? body.timeoutSec);
          if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
            args.push("--timeout-sec", String(Math.round(rawTimeout)));
          }
          try {
            const out = execFileSync(process.execPath, args, {
              encoding: "utf8",
              env: {
                ...process.env,
                HOME: getRealHome(),
                WEB_AI_SUBAGENT_STATE_DIR: resolvedStateDir,
                WEB_AI_RESEARCH_STATE_DIR: resolvedStateDir,
              },
            });
            return JSON.parse(out);
          } catch (err) {
            const s = String(err?.stdout || "").trim();
            if (s) {
              try { return JSON.parse(s); } catch {}
            }
            return { ok: false, provider: spec.provider, error: { code: "SUBMIT_ERROR", message: err?.message || String(err) } };
          }
        };

        const perProvider = {};
        for (const spec of specs) {
          perProvider[spec.provider] = submitOne(spec);
        }
        const jobIds = Object.values(perProvider).map((r) => r?.job_id).filter(Boolean);
        const anyOk = Object.values(perProvider).some((r) => Boolean(r?.ok));
        const embedToken = mintEmbedToken(jobIds);
        sendJson(res, anyOk ? 201 : 409, {
          ok: anyOk,
          boot_id: bootId,
          batch_id: batchId,
          providers: requestedProviders,
          job_ids: jobIds,
          embed_url: `/embed/card?jobs=${encodeURIComponent(jobIds.join(","))}`,
          embed_token: embedToken,
          gemini: perProvider.gemini || null,
          chatgpt: perProvider.chatgpt || null,
          deepseek: perProvider.deepseek || null,
          claude: perProvider.claude || null,
          results: perProvider,
        });
        return;
      }

      // 3. Binary file upload: POST /api/uploads
      if (req.method === "POST" && pathname === "/api/uploads") {
        await handleBinaryUpload(req, res, resolvedStateDir, maxUploadBytes);
        return;
      }

      // 4. List jobs
      if (req.method === "GET" && pathname === "/api/jobs") {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40));
        const providerFilter = url.searchParams.get("provider") || "";
        let jobs = listJobs(resolvedStateDir, limit * 2);
        if (providerFilter && ALL_PROVIDERS.has(providerFilter)) {
          jobs = jobs.filter((j) => j.provider === providerFilter);
        }
        const enriched = jobs.slice(0, limit).map((j) => {
          const toolMeta = extractToolLoopMeta(j);
          return {
            job_id: j.job_id,
            provider: j.provider,
            mode: j.mode,
            driver: j.driver || null,
            safety_mode: j.safety_mode || j.safety || null,
            model: j.model || null,
            model_active: j.model_active || null,
            thinking: j.thinking || null,
            local_bridge: j.local_bridge || null,
            local_bridge_status: j.local_bridge_status || null,
            local_bridge_device: j.local_bridge_device || null,
            tools: j.tools || "none",
            workspace: j.workspace || null,
            files: Array.isArray(j.files) ? j.files : [],
            on_approval: j.on_approval || null,
            source: j.source || null,
            session: j.session || null,
            downloaded_files: Array.isArray(j.downloaded_files) ? j.downloaded_files : [],
            ...toolMeta,
            status: j.status,
            phase: j.phase || j.status,
            char_count: j.char_count || 0,
            extraction_mode: j.extraction_mode || null,
            elapsed_sec: computeElapsedSec(j),
            created_at: j.created_at,
            completed_at: j.completed_at || null,
            needs_human_reason: j.needs_human_reason || null,
            search_quota_warning: Boolean(j.search_quota_warning),
            turn_render_png: j.turn_render_png || null,
            telemetry_summary: j.telemetry_summary || null,
            saved_usd_est: j.saved_usd_est ?? j.telemetry_summary?.saved_usd_est ?? null,
            error: j.error || null,
            prompt_preview: readPromptPreview(resolvedStateDir, j.job_id),
          };
        });
        sendJson(res, 200, { ok: true, boot_id: bootId, count: enriched.length, jobs: enriched });
        return;
      }

      // 5. Submit new job
      if (req.method === "POST" && pathname === "/api/jobs") {
        const body = await readBodyJson(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          sendJson(res, 400, {
            ok: false,
            error: { code: "MISSING_PROMPT", message: "prompt is required", category: "PRECONDITION_ERROR" },
          });
          return;
        }

        let spec;
        try {
          const stagedPaths = resolveStagedUploadPaths(resolvedStateDir, body.upload_ids);
          const rawLocalFiles = Array.isArray(body.files)
            ? body.files
            : typeof body.files === "string" && body.files.trim()
              ? [body.files.trim()]
              : [];
          const combinedPaths = [];
          const seen = new Set();
          for (const p of [...rawLocalFiles, ...stagedPaths]) {
            const s = String(p || "").trim();
            if (!s || seen.has(s)) continue;
            seen.add(s);
            combinedPaths.push(s);
          }

          const rawAllowSkills = Array.isArray(body.allow_skills ?? body.allowSkills)
            ? (body.allow_skills ?? body.allowSkills)
            : typeof (body.allow_skill ?? body.allowSkill) === "string"
              ? String(body.allow_skill ?? body.allowSkill)
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [];
          const rawSkillDirs = Array.isArray(body.skill_dirs ?? body.skillDirs)
            ? (body.skill_dirs ?? body.skillDirs)
            : typeof body.skill === "string" && body.skill.trim()
              ? [body.skill.trim()]
              : [];
          const rawGeminiApps = Array.isArray(body.gemini_apps ?? body.geminiApps)
            ? (body.gemini_apps ?? body.geminiApps)
            : typeof (body.gemini_app ?? body.geminiApp ?? body.gemini_apps) === "string"
              ? String(body.gemini_app ?? body.geminiApp ?? body.gemini_apps)
                  .split(",")
                  .map((s) => s.trim().toLowerCase())
                  .filter(Boolean)
              : [];
          const rawGeminiTool = body.gemini_tool ?? body.geminiTool ?? null;
          const rawProvider = String(body.provider || "gemini").trim().toLowerCase();
          const rawDirs = Array.isArray(body.dirs)
            ? body.dirs
            : typeof body.dirs === "string" && body.dirs.trim()
              ? body.dirs.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
              : [];

          spec = normalizeRunSpec(
            {
              ...body,
              cdpUrl: body.cdp_url ?? body.cdpUrl,
              acceptRisk: Boolean(body.accept_risk ?? body.acceptRisk),
              continueLast: Boolean(body.continue_last ?? body.continueLast),
              downloadArtifacts: body.download_artifacts ?? body.downloadArtifacts,
              tools: body.tools,
              workspace: body.workspace,
              skillDirs: rawSkillDirs,
              allowSkills: rawAllowSkills,
              maxToolHops: body.max_tool_hops ?? body.maxToolHops,
              toolConfig: body.tool_config ?? body.toolConfig,
              geminiTool: typeof rawGeminiTool === "string" && rawGeminiTool.trim() ? rawGeminiTool.trim().toLowerCase() : null,
              geminiApps: rawGeminiApps,
              provider: rawProvider,
              files: combinedPaths,
              dirs: rawDirs,
              autoAttachPaths: body.auto_attach_paths ?? body.autoAttachPaths,
              maxAutoAttachRetries: body.max_auto_attach_retries ?? body.maxAutoAttachRetries,
              prompt,
              source: "workbench",
            },
            {
              stateDir: resolvedStateDir,
              enforceAllowedRoots: true,
              extraDirs,
              maxFileBytes: maxUploadBytes,
              prompt,
            }
          );
        } catch (err) {
          if (err instanceof PreconditionError || err?.category === "PRECONDITION_ERROR") {
            const isAccessDenied =
              (err.code === "ERR_FILE_INVALID" || err.code === SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED) &&
              /outside allowed roots|access denied|sandbox/i.test(String(err.message || ""));
            sendJson(res, isAccessDenied ? 403 : 400, {
              ok: false,
              error: {
                code: err.code || "PRECONDITION_ERROR",
                message: err.message || "Invalid job specification",
                category: err.category || "PRECONDITION_ERROR",
              },
            });
            return;
          }
          throw err;
        }

        const submitProviderArg =
          spec.geminiPlus || String(body.provider || "").trim().toLowerCase() === "gemini-plus"
            ? "gemini-plus"
            : spec.provider;
        const args = [
          CLI_PATH,
          "submit",
          "--provider",
          submitProviderArg,
          "--prompt",
          prompt,
          "--state-dir",
          resolvedStateDir,
          "--source",
          "workbench",
          "--json",
        ];
        if (spec.model) {
          args.push("--model", spec.model);
        }
        if (spec.mode === "deep_research") {
          args.push("--deep-research");
        } else if (spec.mode === "search") {
          args.push("--search");
        } else if (spec.mode === "task") {
          args.push("--task");
        }
        if (spec.thinking) {
          args.push("--thinking", spec.thinking);
        }
        if (spec.localBridge) {
          args.push("--local-bridge", spec.localBridge);
        }
        if (spec.onApproval) {
          args.push("--on-approval", spec.onApproval);
        }
        if (spec.allowDegraded) {
          args.push("--allow-degraded");
        }
        appendDriverAndSafetyCliArgs(args, spec, body);
        appendSessionAndArtifactCliArgs(args, spec, body);
        appendToolsCliArgs(args, spec, body);
        for (const fp of spec.filePaths) {
          args.push("--file", fp);
        }
        for (const dp of spec.dirs || []) {
          args.push("--dir", dp);
        }
        for (const ed of extraDirs || []) {
          args.push("--allow-dir", ed);
        }
        if (spec.autoAttachPaths) {
          args.push("--auto-attach-paths", spec.autoAttachPaths);
        }
        if (Number.isInteger(spec.maxAutoAttachRetries)) {
          args.push("--max-auto-attach-retries", String(spec.maxAutoAttachRetries));
        }
        const rawTimeout = Number(body.timeout_sec ?? body.timeoutSec);
        if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
          args.push("--timeout-sec", String(Math.round(rawTimeout)));
        }

        try {
          const out = execFileSync(process.execPath, args, {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: getRealHome(),
              WEB_AI_SUBAGENT_STATE_DIR: resolvedStateDir,
              WEB_AI_RESEARCH_STATE_DIR: resolvedStateDir,
            },
          });
          const parsed = JSON.parse(out);
          sendJson(res, parsed.ok ? 201 : 409, parsed);
          return;
        } catch (err) {
          const stdoutStr = String(err?.stdout || "").trim();
          if (stdoutStr) {
            try {
              const parsed = JSON.parse(stdoutStr);
              const statusCode =
                parsed?.error?.category === "PRECONDITION_ERROR" || err?.status === 2
                  ? 400
                  : parsed?.status === "blocked_by_circuit"
                    ? 409
                    : 500;
              sendJson(res, statusCode, parsed);
              return;
            } catch {
              // fall through
            }
          }
          throw err;
        }
      }

      // 6. Reset provider circuit breaker
      if (req.method === "POST" && pathname === "/api/resume") {
        const body = await readBodyJson(req);
        const provider = String(body.provider || "").trim().toLowerCase();
        if (!ALL_PROVIDERS.has(provider)) {
          sendJson(res, 400, {
            ok: false,
            error: { code: "INVALID_PROVIDER", message: `provider must be one of: ${PROVIDER_LIST.join(", ")}`, category: "PRECONDITION_ERROR" },
          });
          return;
        }
        const resObj = resetCircuitBreaker(resolvedStateDir, provider);
        sendJson(res, 200, { ok: true, ...resObj });
        return;
      }

      // 7. Abort job: POST /api/jobs/:jobId/abort
      const abortMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/abort$/);
      if (req.method === "POST" && abortMatch) {
        const jobId = decodeURIComponent(abortMatch[1]);
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        const st = reapJobIfZombie(resolvedStateDir, jobId);
        if (!st) {
          sendJson(res, 404, { ok: false, error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` } });
          return;
        }
        const abortResult =
          typeof lockStore.abortJobProcess === "function"
            ? await lockStore.abortJobProcess(resolvedStateDir, jobId)
            : fallbackAbortJob(resolvedStateDir, jobId);
        sendJson(res, 200, {
          ok: true,
          job_id: jobId,
          status: abortResult?.status || "aborted",
          ...(abortResult && typeof abortResult === "object" ? abortResult : {}),
        });
        return;
      }

      // 8. Focus browser window for human action: POST /api/jobs/:jobId/focus
      const focusMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/focus$/);
      if (req.method === "POST" && focusMatch) {
        const jobId = decodeURIComponent(focusMatch[1]);
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        const st = reapJobIfZombie(resolvedStateDir, jobId);
        if (!st) {
          sendJson(res, 404, { ok: false, error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` } });
          return;
        }
        const providerLabel = providerDisplayName(st.provider);
        const reason = st.needs_human_reason || st.status || "需要人工操作";
        const alertRes = triggerHandoffAlert(
          `Web AI Subagent · ${providerLabel}`,
          `请在浏览器窗口中处理任务 ${jobId}（${reason}）`
        );
        sendJson(res, 200, {
          ok: true,
          job_id: jobId,
          focused: !alertRes?.skipped,
          alert: alertRes,
        });
        return;
      }

      // 8b. Human Approval Gate Resolution: POST /api/jobs/:jobId/approvals/:callId
      const approvalMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/approvals\/([^/]+)$/);
      if (req.method === "POST" && approvalMatch) {
        const jobId = decodeURIComponent(approvalMatch[1]);
        const callId = decodeURIComponent(approvalMatch[2]);
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        if (!CALL_ID_RE.test(callId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_CALL_ID", message: "Invalid call id" } });
          return;
        }
        let body;
        try {
          body = await readBodyJson(req);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: { code: "INVALID_JSON", message: err?.message || "Invalid JSON body" },
          });
          return;
        }
        const decision = String(body?.decision || "").trim().toLowerCase();
        try {
          const resultObj = await resolveApprovalSafe(resolvedStateDir, jobId, callId, {
            decision,
            actor: "workbench",
            resumeRunner,
          });
          sendJson(res, 200, {
            ok: true,
            boot_id: bootId,
            job_id: jobId,
            call_id: callId,
            ...resultObj,
          });
          return;
        } catch (err) {
          const code = String(err?.code || "");
          if (code === "APPROVAL_CONFLICT" || code === "TOCTOU_HASH_MISMATCH") {
            sendJson(res, 409, {
              ok: false,
              error: {
                code,
                message: err.message || "Approval conflict",
                category: err.category || "PRECONDITION_ERROR",
              },
            });
            return;
          }
          if (code === "JOB_NOT_FOUND" || code === "APPROVAL_NOT_FOUND") {
            sendJson(res, 404, {
              ok: false,
              error: {
                code,
                message: err.message || "Job or approval call not found",
                category: err.category || "PRECONDITION_ERROR",
              },
            });
            return;
          }
          if (err instanceof PreconditionError || err?.category === "PRECONDITION_ERROR") {
            sendJson(res, 400, {
              ok: false,
              error: {
                code: code || "PRECONDITION_ERROR",
                message: err.message || "Invalid approval request",
                category: "PRECONDITION_ERROR",
              },
            });
            return;
          }
          throw err;
        }
      }

      // 9. SSE real-time stream for a job: GET /api/jobs/:jobId/stream
      const streamMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/stream$/);
      if (req.method === "GET" && streamMatch) {
        const jobId = decodeURIComponent(streamMatch[1]);
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        if (!hasValidSessionCookie(req, token) && !hasValidEmbedToken(queryEmbedToken, jobId)) {
          sendJson(res, 401, {
            ok: false,
            error: { code: "UNAUTHORIZED_SESSION", message: "Missing or invalid war_sid cookie or embed_token" },
          });
          return;
        }
        const st = reapJobIfZombie(resolvedStateDir, jobId);
        if (!st) {
          sendJson(res, 404, { ok: false, error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` } });
          return;
        }

        const rawLastId = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId");
        const lastEventId =
          rawLastId !== undefined && rawLastId !== null && /^\d+$/.test(String(rawLastId).trim())
            ? Number(String(rawLastId).trim())
            : 0;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        const paths = getJobPaths(resolvedStateDir, jobId);
        let offset = 0;
        let pending = "";
        let lineIndex = 0;
        let closed = false;
        let finishing = false;
        let finishTimer = null;

        const sendSse = (eventName, dataObj, eventId = null) => {
          if (closed || res.writableEnded) return;
          let frame = "";
          if (eventId !== null && eventId !== undefined) {
            frame += `id: ${eventId}\n`;
          }
          frame += `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
          res.write(frame);
        };

        const drain = () => {
          if (closed || !fs.existsSync(paths.eventsPath)) return;
          try {
            const stat = fs.statSync(paths.eventsPath);
            if (stat.size <= offset) return;
            const fd = fs.openSync(paths.eventsPath, "r");
            let chunk = "";
            try {
              const len = stat.size - offset;
              const buf = Buffer.allocUnsafe(len);
              const bytesRead = fs.readSync(fd, buf, 0, len, offset);
              offset += bytesRead;
              chunk = buf.subarray(0, bytesRead).toString("utf8");
            } finally {
              fs.closeSync(fd);
            }
            const lines = (pending + chunk).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed);
                lineIndex += 1;
                if (lineIndex > lastEventId) {
                  sendSse("job_event", parsed, lineIndex);
                }
              } catch {
                // ignore malformed line
              }
            }
          } catch {
            // ignore transient read error
          }
        };

        const scheduleDone = (cur) => {
          if (finishing || closed) return;
          finishing = true;
          finishTimer = setTimeout(async () => {
            if (closed) return;
            drain();
            const resDoc = readJsonSafe(paths.resultPath, null);
            const promptText = fs.existsSync(paths.promptPath) ? fs.readFileSync(paths.promptPath, "utf8").trim() : "";
            const rawMd = resDoc?.markdown ?? (fs.existsSync(paths.markdownPath) ? fs.readFileSync(paths.markdownPath, "utf8") : "");
            const cleanedMd = cleanExtractedMarkdown(rawMd);
            const debugImages = listDebugImages(paths.debugDir);
            const evs = readEventsArray(paths.eventsPath);
            const citations = resDoc?.citations?.length ? resDoc.citations : mergeCitations(cleanedMd, []);
            const downloadedFiles = await listJobDownloadsSafe(paths.jobDir, cur, resDoc);
            const telemetry = resDoc?.telemetry || computeRunTelemetry({
              bootId,
              state: cur,
              prompt: promptText,
              markdown: cleanedMd,
              events: evs,
              citations,
              debugImages,
            });
            const toolMeta = extractToolLoopMeta(cur, resDoc);
            sendSse("done", {
              boot_id: bootId,
              state: cur,
              session: resDoc?.session || cur.session || null,
              downloaded_files: downloadedFiles,
              ...toolMeta,
              result: resDoc
                ? { ...resDoc, markdown: cleanedMd, citations, telemetry, downloaded_files: downloadedFiles, ...toolMeta }
                : null,
              telemetry,
              debug_images: debugImages,
            });
            clearInterval(interval);
            if (watcher) { try { watcher.close(); } catch {} watcher = null; }
            closed = true;
            if (!res.writableEnded) res.end();
          }, 120);
        };

        let watcher = null;
        try {
          if (fs.existsSync(paths.jobDir)) {
            watcher = fs.watch(paths.jobDir, () => {
              if (!closed) drain();
            });
            watcher.on("error", () => {});
          }
        } catch {
          watcher = null;
        }

        drain();

        const interval = setInterval(() => {
          if (closed) return;
          drain();
          const cur = reapJobIfZombie(resolvedStateDir, jobId);
          if (cur) {
            const toolMeta = extractToolLoopMeta(cur);
            sendSse("state", {
              boot_id: bootId,
              status: cur.status,
              phase: cur.phase || cur.status,
              driver: cur.driver || null,
              safety_mode: cur.safety_mode || cur.safety || null,
              model_active: cur.model_active || null,
              thinking: cur.thinking || null,
              local_bridge_status: cur.local_bridge_status || null,
              local_bridge_device: cur.local_bridge_device || null,
              session: cur.session || null,
              ...toolMeta,
              needs_human_reason: cur.needs_human_reason || null,
              search_quota_warning: Boolean(cur.search_quota_warning),
              error: cur.error || null,
              char_count: cur.char_count || 0,
              elapsed_sec: computeElapsedSec(cur),
            });
            if (isTerminalStatus(cur.status)) {
              scheduleDone(cur);
            }
          }
        }, 150);

        if (isTerminalStatus(st.status)) {
          scheduleDone(st);
        }

        // Disconnecting SSE MUST only clear local timers/watchers and NEVER kill background jobs.
        req.on("close", () => {
          closed = true;
          clearInterval(interval);
          if (watcher) {
            try { watcher.close(); } catch {}
            watcher = null;
          }
          if (finishTimer) {
            clearTimeout(finishTimer);
            finishTimer = null;
          }
        });
        return;
      }

      // 10. Safe Artifact Download: GET /api/jobs/:jobId/downloads/:filename
      const dlMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/downloads\/(.+)$/);
      if (req.method === "GET" && dlMatch) {
        const jobId = decodeURIComponent(dlMatch[1]);
        let rawName;
        try {
          rawName = decodeURIComponent(dlMatch[2]);
        } catch {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_PATH", message: "Invalid download filename encoding" } });
          return;
        }
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        if (
          !rawName ||
          rawName.includes("/") ||
          rawName.includes("\\") ||
          rawName.includes("\0") ||
          rawName === "." ||
          rawName === ".." ||
          rawName.startsWith(".") ||
          rawName.includes("..")
        ) {
          sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN_PATH", message: "Path traversal rejected" } });
          return;
        }
        const { jobDir } = getJobPaths(resolvedStateDir, jobId);
        const downloadsDir = path.join(jobDir, "downloads");
        if (!fs.existsSync(downloadsDir)) {
          sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Downloads directory not found" } });
          return;
        }
        let realDownloadsDir;
        try {
          realDownloadsDir = fs.realpathSync(downloadsDir);
        } catch {
          sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Downloads directory inaccessible" } });
          return;
        }
        const candidatePath = path.resolve(realDownloadsDir, rawName);
        if (!isSubPathStrict(candidatePath, realDownloadsDir)) {
          sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN_PATH", message: "Path outside job downloads directory" } });
          return;
        }
        let realTarget;
        try {
          realTarget = fs.realpathSync(candidatePath);
        } catch {
          sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Downloaded file not found" } });
          return;
        }
        if (!isSubPathStrict(realTarget, realDownloadsDir)) {
          sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN_PATH", message: "Symlink escapes job downloads directory" } });
          return;
        }
        const stat = fs.statSync(realTarget);
        if (!stat.isFile()) {
          sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Not a regular file" } });
          return;
        }
        const safeAsciiName = path.basename(realTarget).replace(/[^a-zA-Z0-9._-]/g, "_") || "download.bin";
        const encodedUtf8Name = encodeURIComponent(path.basename(realTarget));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedUtf8Name}`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          "Content-Length": stat.size,
        });
        fs.createReadStream(realTarget).pipe(res);
        return;
      }

      // 11. Debug screenshot image: GET /api/jobs/:jobId/debug/:filename
      const dbgMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/debug\/([^/]+)$/);
      if (req.method === "GET" && dbgMatch) {
        const jobId = decodeURIComponent(dbgMatch[1]);
        const fileName = decodeURIComponent(dbgMatch[2]);
        if (!JOB_ID_RE.test(jobId) || !PNG_NAME_RE.test(fileName)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_PATH", message: "Invalid image path" } });
          return;
        }
        const { debugDir } = getJobPaths(resolvedStateDir, jobId);
        const fullPath = path.join(debugDir, fileName);
        if (!fs.existsSync(fullPath)) {
          sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Image not found" } });
          return;
        }
        const data = fs.readFileSync(fullPath);
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store", "Content-Length": data.length });
        res.end(data);
        return;
      }

      // 12. Job detail: GET /api/jobs/:jobId
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (req.method === "GET" && jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        if (!JOB_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: { code: "INVALID_JOB_ID", message: "Invalid job id" } });
          return;
        }
        const st = reapJobIfZombie(resolvedStateDir, jobId);
        if (!st) {
          sendJson(res, 404, { ok: false, error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` } });
          return;
        }
        const paths = getJobPaths(resolvedStateDir, jobId);
        const prompt = fs.existsSync(paths.promptPath) ? fs.readFileSync(paths.promptPath, "utf8").trim() : "";
        const result = readJsonSafe(paths.resultPath, null);
        const rawMarkdown =
          result?.markdown ?? (fs.existsSync(paths.markdownPath) ? fs.readFileSync(paths.markdownPath, "utf8") : "");
        const markdown = cleanExtractedMarkdown(rawMarkdown);
        const events = readEventsArray(paths.eventsPath);
        const debugImages = listDebugImages(paths.debugDir);
        const downloadedFiles = await listJobDownloadsSafe(paths.jobDir, st, result);
        const cleanCitations = Array.isArray(result?.citations)
          ? mergeCitations(markdown, result.citations)
          : mergeCitations(markdown, []);
        const telemetry = computeRunTelemetry({
          bootId,
          state: { ...st, elapsed_sec: computeElapsedSec(st) },
          prompt,
          markdown,
          events,
          citations: cleanCitations,
          debugImages,
        });
        const sessionObj = result?.session || st.session || null;
        const toolMeta = extractToolLoopMeta(st, result);
        sendJson(res, 200, {
          ok: true,
          boot_id: bootId,
          state: { ...st, ...toolMeta, elapsed_sec: computeElapsedSec(st) },
          session: sessionObj,
          downloaded_files: downloadedFiles,
          ...toolMeta,
          prompt,
          markdown,
          result: result
            ? { ...result, markdown, citations: cleanCitations, telemetry, session: sessionObj, downloaded_files: downloadedFiles, ...toolMeta }
            : null,
          telemetry,
          events,
          debug_images: debugImages,
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: `No route for ${req.method} ${pathname}` } });
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, { ok: false, error: { code: "INTERNAL_ERROR", message: err?.message || String(err) } });
      }
    }
  });

  server.sessionToken = token;
  server.bootId = bootId;
  server.mintEmbedToken = mintEmbedToken;
  return server;
}
