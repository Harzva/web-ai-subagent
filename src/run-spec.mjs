import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VALID_PROVIDERS, getRealHome } from "./lock-store.mjs";
import {
  VALID_DRIVER_KINDS,
  DRIVER_ERROR_CODES,
  normalizeDriverOptions,
} from "./drivers/types.mjs";
import {
  SAFETY_MODES,
  VALID_SAFETY_MODES,
  SAFETY_ERROR_CODES,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
} from "./safety/types.mjs";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_FILE_BYTES,
  getDefaultAllowedRoots,
  validateSandboxedFilePath,
} from "./safety/sandbox.mjs";
import { prepareMountedUploads } from "./folder-mount.mjs";
import {
  normalizeAutoAttachPaths,
  normalizeMaxAutoAttachRetries,
  detectProactiveAutoAttachments,
} from "./auto-attach.mjs";

export { MAX_FILE_BYTES, MAX_TOTAL_FILE_BYTES, getDefaultAllowedRoots };

export const EXIT_CODES = Object.freeze({
  OK: 0,
  RUNTIME_ERROR: 1,
  PRECONDITION_ERROR: 2,
});

export const PRECONDITION_ERROR_CODES = new Set([
  "ERR_UNSUPPORTED_CAPABILITY",
  "ERR_BRIDGE_UNPAIRED",
  "ERR_THINKING_UNSUPPORTED",
  "ERR_FILE_INVALID",
  "ERR_UPLOAD_TIMEOUT",
  "ABORTED_APPROVAL_TIMEOUT",
  "USER_ABORT",
  "MISSING_PROMPT",
  "EMPTY_PROMPT",
  "PROMPT_FILE_NOT_FOUND",
  "INVALID_PROVIDER",
  "INVALID_MODE",
  "INVALID_THINKING",
  "INVALID_LOCAL_BRIDGE",
  "INVALID_ON_APPROVAL",
  "INVALID_META_JSON",
  "SESSION_NOT_FOUND",
  "SESSION_PROVIDER_MISMATCH",
  "INVALID_ROUTE_MODE",
  "INVALID_TOOLS_MODE",
  "MISSING_WORKSPACE",
  "FORBIDDEN_WORKSPACE_ROOT",
  "INVALID_MAX_TOOL_HOPS",
  "INVALID_GEMINI_TOOL",
  "INVALID_GEMINI_APP",
  "APPROVAL_NOT_FOUND",
  "APPROVAL_CONFLICT",
  "INVALID_APPROVAL_DECISION",
  "ABORTED_BY_HUMAN",
  "TOCTOU_HASH_MISMATCH",
  "ERR_TOOL_LOOP_DETECTED",
  "TOOL_PROTOCOL_ERROR",
  "TOOL_HOPS_EXCEEDED",
  "UNCLOSED_TOOL_FENCE",
  "MULTIPLE_TOOL_CALLS",
  "MALFORMED_TOOL_JSON",
  "INVALID_TOOL_ENVELOPE",
  "INVALID_TOOL_SCHEMA",
  "MISSING_CALL_ID",
  "MISSING_TOOL_NAME",
  "MISSING_HOP_NONCE",
  "STALE_OR_MISMATCHED_NONCE",
  "DUPLICATE_CALL_ID",
  "INVALID_TOOL_ARGS",
  "INVALID_VERIFY_MAX_ROUNDS",
  "INVALID_VERIFY_TIMEOUT",
  "VERIFY_CMD_INVALID",
  "VERIFY_PRESET_NOT_FOUND",
  "VERIFY_ARTIFACT_INVALID",
  "INVALID_VERIFY_PASS_REGEX",
  "INVALID_AUTO_ATTACH_PATHS",
  "INVALID_MAX_AUTO_ATTACH_RETRIES",
  ...Object.values(DRIVER_ERROR_CODES),
  ...Object.values(SAFETY_ERROR_CODES),
]);

export const RUNTIME_ERROR_CODES = new Set([
  "ERR_SELECTOR_DRIFT",
  "BROWSER_CRASH",
  "AUTH_REQUIRED",
  "RISK_BLOCKED",
  "SUBMIT_FAILED",
  "TIMEOUT",
  "WORKER_CRASHED",
]);

export const EVENT_TYPES = Object.freeze({
  JOB_CREATED: "JOB_CREATED",
  MODE_VERIFIED: "MODE_VERIFIED",
  BRIDGE_STATUS: "BRIDGE_STATUS",
  DEVSPACE_ROOT_ENSURED: "DEVSPACE_ROOT_ENSURED",
  MODEL_DETECTED: "MODEL_DETECTED",
  MODEL_VERIFIED: "MODEL_VERIFIED",
  THINKING_VERIFIED: "THINKING_VERIFIED",
  UPLOAD_READY: "UPLOAD_READY",
  STEP_UPDATE: "STEP_UPDATE",
  TEXT_DELTA: "TEXT_DELTA",
  TEXT_SNAPSHOT: "TEXT_SNAPSHOT",
  THINKING_DELTA: "THINKING_DELTA",
  ACTION_REQUIRED: "ACTION_REQUIRED",
  STATUS_WARNING: "STATUS_WARNING",
  CLIPBOARD_CAPTURED: "CLIPBOARD_CAPTURED",
  RUN_DONE: "RUN_DONE",
  NEEDS_HUMAN: "NEEDS_HUMAN",
  JOB_ABORTED: "JOB_ABORTED",
  JOB_FAILED: "JOB_FAILED",
  SESSION_ROUTED: "SESSION_ROUTED",
  SESSION_RESUMED: "SESSION_RESUMED",
  ARTIFACT_DOWNLOADED: "ARTIFACT_DOWNLOADED",
  TOOL_CALL: "TOOL_CALL",
  TOOL_RESULT: "TOOL_RESULT",
  TOOL_PROTOCOL_ERROR: "TOOL_PROTOCOL_ERROR",
  TOOL_APPROVAL_REQUIRED: "TOOL_APPROVAL_REQUIRED",
  TOOL_APPROVAL_RESOLVED: "TOOL_APPROVAL_RESOLVED",
  TOOL_LOOP_COMPLETED: "TOOL_LOOP_COMPLETED",
  GEMINI_TOOL_VERIFIED: "GEMINI_TOOL_VERIFIED",
  GEMINI_APP_VERIFIED: "GEMINI_APP_VERIFIED",
  WORKSPACE_DIFF_CAPTURED: "WORKSPACE_DIFF_CAPTURED",
  VERIFY_ROUND_START: "VERIFY_ROUND_START",
  VERIFY_CMD_EXECUTED: "VERIFY_CMD_EXECUTED",
  VERIFY_ARTIFACT_ATTACHED: "VERIFY_ARTIFACT_ATTACHED",
  VERIFY_FEEDBACK_SENT: "VERIFY_FEEDBACK_SENT",
  VERIFY_LOOP_PASSED: "VERIFY_LOOP_PASSED",
  VERIFY_LOOP_EXHAUSTED: "VERIFY_LOOP_EXHAUSTED",
  FOLDER_MOUNTED: "FOLDER_MOUNTED",
  AUTO_ATTACH_PROACTIVE: "AUTO_ATTACH_PROACTIVE",
  AUTO_ATTACH_SELF_HEAL_TRIGGERED: "AUTO_ATTACH_SELF_HEAL_TRIGGERED",
  AUTO_ATTACH_SELF_HEAL_COMPLETED: "AUTO_ATTACH_SELF_HEAL_COMPLETED",
  AUTO_ATTACH_SELF_HEAL_SKIPPED: "AUTO_ATTACH_SELF_HEAL_SKIPPED",
});

export const VALID_GEMINI_TOOLS = new Set(["canvas", "image", "video", "music"]);
export const VALID_GEMINI_APPS = new Set([
  "skill",
  "drive",
  "docs",
  "sheets",
  "gmail",
  "calendar",
  "keep",
  "tasks",
  "photos",
  "notebook",
  "workspace",
]);

export const DEFAULT_MAX_TOOL_HOPS = 4;
export const MAX_TOOL_HOPS_CEILING = 10;
const WORKSPACE_FREE_TOOLS = new Set(["skill_list", "skill_read", "skill_aihot", "aihot"]);
const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/i;

export const RUN_PROFILES = Object.freeze({
  standard: Object.freeze({
    pollMs: 350,
    stabilizeTicks: 4,
    stabilizeSec: 1.4,
    activityIdleTimeoutSec: 180,
    hardTimeoutSec: 240,
    approvalTimeoutSec: 300,
  }),
  search: Object.freeze({
    pollMs: 350,
    stabilizeTicks: 4,
    stabilizeSec: 1.4,
    activityIdleTimeoutSec: 180,
    hardTimeoutSec: 240,
    approvalTimeoutSec: 300,
  }),
  task: Object.freeze({
    pollMs: 350,
    stabilizeTicks: 10, // 3.5s conjunctive quiet window
    stabilizeSec: 3.5,
    activityIdleTimeoutSec: 300, // 5m since last TEXT_DELTA / THINKING_DELTA / STEP_UPDATE
    hardTimeoutSec: 1200, // 20m hard ceiling
    approvalTimeoutSec: 300, // 5m waiting for human approval
  }),
  deep_research: Object.freeze({
    pollMs: 1500,
    stabilizeTicks: 6,
    stabilizeSec: 8,
    activityIdleTimeoutSec: 900,
    hardTimeoutSec: 1500,
    approvalTimeoutSec: 300,
  }),
});

export class PreconditionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "PreconditionError";
    this.code = code || "ERR_UNSUPPORTED_CAPABILITY";
    this.category = "PRECONDITION_ERROR";
    this.exitCode = EXIT_CODES.PRECONDITION_ERROR;
    this.details = details;
  }

  static [Symbol.hasInstance](obj) {
    if (!obj || typeof obj !== "object") return false;
    if (Object.prototype.isPrototypeOf.call(PreconditionError.prototype, obj)) return true;
    return obj.name === "PreconditionError" || obj.category === "PRECONDITION_ERROR";
  }
}

export class RuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RuntimeError";
    this.code = code || "RUNTIME_ERROR";
    this.category = "RUNTIME_ERROR";
    this.exitCode = EXIT_CODES.RUNTIME_ERROR;
    this.details = details;
  }
}

export function isCircuitBreakerError(codeOrErr) {
  if (!codeOrErr) return false;
  if (codeOrErr instanceof PreconditionError) return false;
  if (typeof codeOrErr === "object" && codeOrErr.category === "PRECONDITION_ERROR") return false;
  const code = typeof codeOrErr === "string" ? codeOrErr : String(codeOrErr.code || "");
  if (PRECONDITION_ERROR_CODES.has(code)) return false;
  return true;
}

export function normalizeThinkingLevel(raw, provider = "gemini") {
  if (raw === undefined || raw === null || raw === false || raw === "") return null;
  if (raw === true) return provider === "deepseek" || provider === "claude" ? "on" : "high";
  const val = String(raw).trim().toLowerCase();
  if (!val || val === "default" || val === "none") return null;
  if (val === "off" || val === "0" || val === "false" || val === "关闭") {
    return provider === "deepseek" || provider === "claude" ? "off" : null;
  }
  if (val === "on" || val === "1" || val === "true" || val === "deepthink" || val === "深度思考" || val === "开启") {
    if (provider === "deepseek" || provider === "claude") return "on";
    if (provider === "gemini") return "high";
    return "on";
  }
  if (val === "low" || val === "低" || val === "快速") return "low";
  if (val === "medium" || val === "med" || val === "中" || val === "适中") return "medium";
  if (val === "high" || val === "高" || val === "详尽") return "high";
  throw new PreconditionError(
    "INVALID_THINKING",
    `Invalid --thinking "${raw}". Expected low, medium, high${provider === "deepseek" || provider === "claude" ? ", on, or off" : ""}.`
  );
}

export function normalizeLocalBridge(raw, mode, { provider = "gemini", workspace = null } = {}) {
  if (raw === undefined || raw === null || raw === "") {
    if (provider === "gemini") return mode === "task" ? "auto" : "off";
    if (provider === "chatgpt") return workspace ? "auto" : "off";
    return "off";
  }
  const val = String(raw).trim().toLowerCase();
  if (val !== "auto" && val !== "require" && val !== "off") {
    throw new PreconditionError("INVALID_LOCAL_BRIDGE", `Invalid --local-bridge "${raw}". Expected auto, require, or off.`);
  }
  if (val === "require") {
    if (provider === "gemini" && mode !== "task") {
      throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", "--local-bridge require is only supported with --task (Gemini task mode).");
    }
    if (provider === "chatgpt" && !workspace) {
      throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", '--local-bridge require for provider "chatgpt" requires --workspace <dir>.');
    }
    if (provider !== "gemini" && provider !== "chatgpt") {
      throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", '--local-bridge require is only supported for providers "gemini" and "chatgpt".');
    }
  }
  return val;
}

export function normalizeOnApproval(raw, { source = "cli", isTTY = false } = {}) {
  if (raw === undefined || raw === null || raw === "") {
    return source === "workbench" || isTTY ? "park" : "abort";
  }
  const val = String(raw).trim().toLowerCase();
  if (val !== "park" && val !== "abort") {
    throw new PreconditionError("INVALID_ON_APPROVAL", `Invalid --on-approval "${raw}". Expected park or abort.`);
  }
  return val;
}

export function validateLocalFilePath(rawPath, opts = {}) {
  return validateSandboxedFilePath(rawPath, {
    ...opts,
    errorCode: opts.errorCode || "ERR_FILE_INVALID",
  });
}

export function normalizeToolsMode(raw) {
  if (raw === undefined || raw === null || raw === false || raw === "") {
    return "none";
  }
  if (typeof raw !== "string") {
    throw new PreconditionError(
      "INVALID_TOOLS_MODE",
      `Invalid --tools value "${String(raw)}". Expected "none", "readonly", "all", or comma-separated tool names.`
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return "none";
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "readonly" || lower === "write" || lower === "all") {
    return lower;
  }
  const parts = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new PreconditionError(
      "INVALID_TOOLS_MODE",
      `Invalid --tools value "${raw}". Expected "none", "readonly", "all", or comma-separated tool names.`
    );
  }
  const unique = [];
  const seen = new Set();
  for (const token of parts) {
    if (!TOOL_NAME_RE.test(token)) {
      throw new PreconditionError(
        "INVALID_TOOLS_MODE",
        `Invalid tool name "${token}" in --tools "${raw}". Tool names must match /^[a-z][a-z0-9_-]{0,63}$/i.`
      );
    }
    const norm = token.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  }
  return unique.join(",");
}

export function toolsModeRequiresWorkspace(toolsMode, { allowSkills = [], toolConfig = null } = {}) {
  if (!toolsMode || toolsMode === "none") return false;
  if (toolsMode === "write") return true;
  if (toolsMode === "readonly" || toolsMode === "all") {
    const hasNonWorkspaceSource = (Array.isArray(allowSkills) && allowSkills.length > 0) || Boolean(toolConfig);
    return !hasNonWorkspaceSource;
  }
  const parts = String(toolsMode)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return parts.some((name) => !WORKSPACE_FREE_TOOLS.has(name));
}

export function normalizeGeminiTool(raw, provider = "gemini") {
  if (raw === undefined || raw === null || raw === false || raw === "") return null;
  const val = String(raw).trim().toLowerCase();
  if (!val || val === "none" || val === "standard" || val === "off") return null;
  if (provider !== "gemini") {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      `--gemini-tool "${raw}" is only supported for provider "gemini" / "gemini-plus" (received "${provider}").`
    );
  }
  if (!VALID_GEMINI_TOOLS.has(val)) {
    throw new PreconditionError(
      "INVALID_GEMINI_TOOL",
      `Invalid --gemini-tool "${raw}". Expected one of: canvas, image, video, music.`
    );
  }
  return val;
}

export function normalizeGeminiApps(raw, provider = "gemini") {
  if (raw === undefined || raw === null || raw === false || raw === "") return [];
  const items = Array.isArray(raw)
    ? raw.flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const cleaned = String(item || "").trim().replace(/^@+/, "").toLowerCase();
    if (!cleaned) continue;
    if (provider !== "gemini") {
      throw new PreconditionError(
        "ERR_UNSUPPORTED_CAPABILITY",
        `--gemini-app "${item}" is only supported for provider "gemini" / "gemini-plus" (received "${provider}").`
      );
    }
    if (!VALID_GEMINI_APPS.has(cleaned)) {
      throw new PreconditionError(
        "INVALID_GEMINI_APP",
        `Invalid --gemini-app "${item}". Expected one of: ${Array.from(VALID_GEMINI_APPS).join(", ")}.`
      );
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function normalizeWorkspaceRoot(rawWorkspace, { required = false } = {}) {
  const hasVal = rawWorkspace !== undefined && rawWorkspace !== null && String(rawWorkspace).trim() !== "";
  if (!hasVal) {
    if (required) {
      throw new PreconditionError(
        "MISSING_WORKSPACE",
        "Workspace tools are enabled, so --workspace <dir> is required (filesystem root and home directory are forbidden)."
      );
    }
    return null;
  }
  if (typeof rawWorkspace !== "string") {
    throw new PreconditionError("MISSING_WORKSPACE", "Invalid --workspace value; expected a directory path.");
  }
  const resolved = path.resolve(rawWorkspace.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new PreconditionError(
      "MISSING_WORKSPACE",
      `Workspace directory does not exist: ${resolved}`
    );
  }
  if (!stat.isDirectory()) {
    throw new PreconditionError(
      "MISSING_WORKSPACE",
      `Workspace path is not a directory: ${resolved}`
    );
  }
  const canonical = fs.realpathSync(resolved);
  const parsedRoot = path.parse(canonical).root;
  if (canonical === parsedRoot || canonical === "/") {
    throw new PreconditionError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Refusing to use filesystem root "${canonical}" as --workspace.`
    );
  }
  const forbiddenHomes = new Set([realpathSafe(os.homedir())]);
  try {
    const rh = getRealHome();
    if (rh) forbiddenHomes.add(realpathSafe(rh));
  } catch {
    // ignore
  }
  if (forbiddenHomes.has(canonical)) {
    throw new PreconditionError(
      "FORBIDDEN_WORKSPACE_ROOT",
      `Refusing to use home directory "${canonical}" as --workspace. Point --workspace to a specific project directory.`
    );
  }
  return canonical;
}

export function normalizeMaxToolHops(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_MAX_TOOL_HOPS;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > MAX_TOOL_HOPS_CEILING) {
    throw new PreconditionError(
      "INVALID_MAX_TOOL_HOPS",
      `Invalid --max-tool-hops "${raw}". Expected an integer between 1 and ${MAX_TOOL_HOPS_CEILING}.`
    );
  }
  return num;
}

function normalizeStringList(raw, { resolvePaths = false } = {}) {
  if (raw === undefined || raw === null || raw === false || raw === "") return [];
  const items = Array.isArray(raw)
    ? raw.flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const finalVal = resolvePaths ? path.resolve(trimmed) : trimmed;
    if (!seen.has(finalVal)) {
      seen.add(finalVal);
      out.push(finalVal);
    }
  }
  return out;
}

function validateCdpUrl(rawCdpUrl) {
  if (!rawCdpUrl) return null;
  try {
    const parsed = new URL(rawCdpUrl);
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      throw new Error("invalid protocol");
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    throw new PreconditionError(
      DRIVER_ERROR_CODES.INVALID_CDP_URL,
      `Invalid --cdp-url "${rawCdpUrl}". Expected http(s):// or ws(s):// URL (e.g. http://127.0.0.1:9222).`
    );
  }
}

export function normalizeRunSpec(raw = {}, opts = {}) {
  const rawProvider = String(raw.provider || "").trim().toLowerCase();
  const isGeminiPlusAlias = rawProvider === "gemini-plus" || rawProvider === "gemini_plus";
  const provider = isGeminiPlusAlias ? "gemini" : rawProvider;
  if (!provider || !VALID_PROVIDERS.has(provider)) {
    throw new PreconditionError(
      "INVALID_PROVIDER",
      `Invalid or missing provider "${raw.provider || ""}". Expected "gemini", "gemini-plus", "chatgpt", "deepseek", or "claude".`
    );
  }

  const wantsDeepResearch = Boolean(raw.deepResearch || raw["deep-research"] || raw.mode === "deep_research" || raw.mode === "deep-research");
  const wantsTask = Boolean(raw.task || raw.mode === "task");
  const wantsSearch = Boolean(raw.search || raw.mode === "search");

  if (wantsTask && wantsDeepResearch) {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", "--task and --deep-research are mutually exclusive.");
  }
  if (wantsTask && wantsSearch) {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", "--task and --search are mutually exclusive.");
  }
  if (wantsTask && provider !== "gemini") {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", `--task is only supported for provider "gemini" (received "${provider}").`);
  }
  if (wantsDeepResearch && provider === "deepseek") {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", `--deep-research is not supported for provider "deepseek".`);
  }

  let mode = "standard";
  if (wantsDeepResearch) mode = "deep_research";
  else if (wantsTask) mode = "task";
  else if (wantsSearch) mode = "search";
  else if (raw.mode && raw.mode !== "standard") {
    throw new PreconditionError("INVALID_MODE", `Unsupported mode "${raw.mode}".`);
  }

  const thinking = normalizeThinkingLevel(raw.thinking, provider);
  if (thinking && provider !== "gemini" && provider !== "deepseek" && provider !== "claude") {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      `--thinking is only supported for providers "gemini", "deepseek", and "claude" (received "${provider}").`
    );
  }

  // v2.3.0 opt-in whitelisted local skill & tool-call loop options (parsed early so workspace informs localBridge)
  const tools = normalizeToolsMode(raw.tools);
  const skillDirs = normalizeStringList(
    raw.skillDirs ?? raw["skill-dirs"] ?? raw.skill_dirs ?? raw.skill,
    { resolvePaths: true }
  );
  const allowSkills = normalizeStringList(
    raw.allowSkills ?? raw["allow-skill"] ?? raw.allow_skill ?? raw.allowSkill,
    { resolvePaths: false }
  );
  const rawToolConfig = raw.toolConfig ?? raw["tool-config"] ?? raw.tool_config ?? null;
  const toolConfig =
    typeof rawToolConfig === "string" && rawToolConfig.trim()
      ? path.resolve(rawToolConfig.trim())
      : null;
  const workspace = normalizeWorkspaceRoot(raw.workspace ?? null, {
    required: toolsModeRequiresWorkspace(tools, { allowSkills, toolConfig }),
  });
  const maxToolHops = normalizeMaxToolHops(
    raw.maxToolHops ?? raw["max-tool-hops"] ?? raw.max_tool_hops
  );

  const localBridge = normalizeLocalBridge(
    raw.localBridge ?? raw["local-bridge"] ?? raw.local_bridge,
    mode,
    { provider, workspace }
  );

  const source = raw.source === "workbench" ? "workbench" : "cli";
  const onApproval = normalizeOnApproval(raw.onApproval ?? raw["on-approval"] ?? raw.on_approval, {
    source,
    isTTY: Boolean(opts.isTTY),
  });
  const allowDegraded = Boolean(raw.allowDegraded ?? raw["allow-degraded"] ?? raw.allow_degraded);
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null;

  // Driver options (auto | ego | cdp)
  const driverOpts = normalizeDriverOptions({
    driver: raw.driver ?? raw.browserDriver,
    cdpUrl: raw.cdpUrl ?? raw["cdp-url"] ?? raw.cdp_url,
    headless: raw.headless ?? raw.allowHeadless ?? raw.allow_headless,
  });
  if (!VALID_DRIVER_KINDS.has(driverOpts.driver)) {
    throw new PreconditionError(
      DRIVER_ERROR_CODES.INVALID_DRIVER,
      `Invalid --driver "${driverOpts.driver}". Expected "auto", "ego", or "cdp".`
    );
  }
  const cdpUrl = validateCdpUrl(driverOpts.cdpUrl);
  const headless = Boolean(driverOpts.allowHeadless);

  // Safety mode options (safe | turbo)
  const rawSafety = raw.safety ?? raw.safetyMode ?? raw.safety_mode ?? null;
  let safety = null;
  if (rawSafety !== null && rawSafety !== undefined && String(rawSafety).trim() !== "") {
    const normSafety = String(rawSafety).trim().toLowerCase();
    if (!VALID_SAFETY_MODES.has(normSafety)) {
      throw new PreconditionError(
        SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
        `Invalid --safety "${rawSafety}". Expected "safe" or "turbo".`
      );
    }
    safety = normSafety;
  }
  const acceptRisk = Boolean(raw.acceptRisk ?? raw["accept-risk"] ?? raw.accept_risk);

  if (safety === SAFETY_MODES.TURBO && !acceptRisk && source !== "workbench") {
    throw new PreconditionError(
      SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED,
      TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
      { required_flag: "--accept-risk" }
    );
  }
  if (headless && safety === SAFETY_MODES.SAFE) {
    throw new PreconditionError(
      SAFETY_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE,
      "Headless browser execution is forbidden in safe mode. Use a headed browser or pass --safety turbo --accept-risk."
    );
  }

  // Session resume / auto-routing & artifact download options
  const rawSession = raw.session ?? raw.sessionId ?? raw.session_id ?? null;
  const session = typeof rawSession === "string" && rawSession.trim() ? rawSession.trim() : null;
  const continueLast = Boolean(raw.continueLast ?? raw["continue-last"] ?? raw.continue_last);
  const rawTopic = raw.topic ?? null;
  const topic = typeof rawTopic === "string" && rawTopic.trim() ? rawTopic.trim() : null;
  const rawRoute = raw.route ?? "new";
  const route = String(rawRoute || "new").trim().toLowerCase();
  if (route !== "new" && route !== "auto") {
    throw new PreconditionError(
      "INVALID_ROUTE_MODE",
      `Invalid --route "${rawRoute}". Expected "new" or "auto".`
    );
  }
  const downloadArtifacts =
    raw.downloadArtifacts === false ||
    raw.download_artifacts === false ||
    raw["no-download-artifacts"] === true ||
    raw.noDownloadArtifacts === true
      ? false
      : true;

  // v2.6.0 Unified file & folder mounting (--dir / --folder / --file <dir>) + proactive auto-attach
  const toPathArray = (val) =>
    Array.isArray(val)
      ? val.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
      : typeof val === "string" && val.trim()
        ? [val.trim()]
        : [];
  const rawFiles = toPathArray(raw.files);
  const rawDirs = [
    ...toPathArray(raw.dirs),
    ...toPathArray(raw.dir),
    ...toPathArray(raw.folders),
    ...toPathArray(raw.folder),
  ];
  const explicitAllowDirs = [
    ...toPathArray(raw.allowDirs ?? raw["allow-dir"] ?? raw.allow_dirs ?? raw.allow_dir),
    ...toPathArray(opts.extraDirs),
  ];
  const explicitWhitelistDirs = Array.from(
    new Set([...explicitAllowDirs, ...(workspace ? [workspace] : [])])
  );

  const autoAttachPaths = normalizeAutoAttachPaths(
    raw.autoAttachPaths ?? raw["auto-attach-paths"] ?? raw.auto_attach_paths
  );
  const maxAutoAttachRetries = normalizeMaxAutoAttachRetries(
    raw.maxAutoAttachRetries ?? raw["max-auto-attach-retries"] ?? raw.max_auto_attach_retries
  );

  const promptForAutoAttach =
    typeof raw.prompt === "string"
      ? raw.prompt
      : typeof opts.prompt === "string"
        ? opts.prompt
        : "";
  const proactiveRes = detectProactiveAutoAttachments({
    prompt: promptForAutoAttach,
    autoAttachMode: autoAttachPaths,
    whitelistDirs: explicitWhitelistDirs,
    existingFiles: rawFiles,
    existingDirs: rawDirs,
    stateDir: opts.stateDir,
  });

  const combinedFiles = [...rawFiles, ...proactiveRes.files];
  const combinedDirs = [...rawDirs, ...proactiveRes.dirs];

  const mounted = prepareMountedUploads({
    files: combinedFiles,
    dirs: combinedDirs,
    provider,
    mode,
    localBridge,
    stateDir: opts.stateDir,
    enforceAllowedRoots: Boolean(opts.enforceAllowedRoots),
    allowedRoots: opts.allowedRoots,
    extraDirs: explicitWhitelistDirs,
    allowHidden: Boolean(opts.allowHidden),
    maxFileBytes: opts.maxFileBytes,
    maxFiles: opts.maxFolderFiles,
    maxTotalBytes: opts.maxFolderBytes,
  });
  const validatedFiles = mounted.directFiles;

  const autoAttachMeta = {
    mode: autoAttachPaths,
    max_retries: maxAutoAttachRetries,
    proactive_count: proactiveRes.matched.length,
    reactive_attempts: 0,
    reactive_count: 0,
    healed: false,
    attached_items: proactiveRes.matched.map((m) => ({
      path: m.path,
      name: path.basename(m.path),
      kind: m.kind,
      stage: "proactive",
    })),
    rejected_count: proactiveRes.rejected.length,
  };

  // v2.4.0 Gemini Plus options (--provider gemini-plus, --gemini-tool, --gemini-app)
  const geminiTool = normalizeGeminiTool(
    raw.geminiTool ?? raw["gemini-tool"] ?? raw.gemini_tool ?? null,
    provider
  );
  const geminiApps = normalizeGeminiApps(
    raw.geminiApps ?? raw["gemini-app"] ?? raw["gemini-apps"] ?? raw.gemini_app ?? raw.gemini_apps ?? null,
    provider
  );
  const geminiPlus =
    provider === "gemini" &&
    Boolean(isGeminiPlusAlias || raw.geminiPlus || raw.gemini_plus || geminiTool || geminiApps.length > 0);

  const profile = RUN_PROFILES[mode] || RUN_PROFILES.standard;
  const timeoutSec = Number(raw.timeoutSec ?? raw["timeout-sec"] ?? raw.timeout_sec) > 0
    ? Number(raw.timeoutSec ?? raw["timeout-sec"] ?? raw.timeout_sec)
    : profile.hardTimeoutSec;

  return {
    provider,
    mode,
    task: mode === "task",
    model,
    thinking,
    localBridge,
    onApproval,
    allowDegraded,
    driver: driverOpts.driver,
    cdpUrl,
    autoCdpEnabled: driverOpts.autoCdpEnabled,
    headless,
    safety,
    acceptRisk,
    session,
    continueLast,
    topic,
    route,
    downloadArtifacts,
    tools,
    workspace,
    skillDirs,
    allowSkills,
    maxToolHops,
    toolConfig,
    geminiPlus,
    geminiTool,
    geminiApps,
    files: validatedFiles,
    filePaths: mounted.filePaths,
    dirs: mounted.dirPaths,
    mountedDirs: mounted.mountedDirs,
    allowDirs: explicitAllowDirs,
    autoAttachPaths,
    maxAutoAttachRetries,
    autoAttach: autoAttachMeta,
    timeoutSec,
    profile,
    source,
  };
}
