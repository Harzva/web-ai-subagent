import { VALID_PROVIDERS } from "./lock-store.mjs";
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
});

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
  if (raw === true) return provider === "deepseek" ? "on" : "high";
  const val = String(raw).trim().toLowerCase();
  if (!val || val === "default" || val === "none") return null;
  if (val === "off" || val === "0" || val === "false" || val === "关闭") {
    return provider === "deepseek" ? "off" : null;
  }
  if (val === "on" || val === "1" || val === "true" || val === "deepthink" || val === "深度思考" || val === "开启") {
    if (provider === "deepseek") return "on";
    if (provider === "gemini") return "high";
    return "on";
  }
  if (val === "low" || val === "低" || val === "快速") return "low";
  if (val === "medium" || val === "med" || val === "中" || val === "适中") return "medium";
  if (val === "high" || val === "高" || val === "详尽") return "high";
  throw new PreconditionError(
    "INVALID_THINKING",
    `Invalid --thinking "${raw}". Expected low, medium, high${provider === "deepseek" ? ", on, or off" : ""}.`
  );
}

export function normalizeLocalBridge(raw, mode) {
  if (raw === undefined || raw === null || raw === "") {
    return mode === "task" ? "auto" : "off";
  }
  const val = String(raw).trim().toLowerCase();
  if (val !== "auto" && val !== "require" && val !== "off") {
    throw new PreconditionError("INVALID_LOCAL_BRIDGE", `Invalid --local-bridge "${raw}". Expected auto, require, or off.`);
  }
  if (val === "require" && mode !== "task") {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", "--local-bridge require is only supported with --task (Gemini task mode).");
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
  const provider = String(raw.provider || "").trim().toLowerCase();
  if (!provider || !VALID_PROVIDERS.has(provider)) {
    throw new PreconditionError(
      "INVALID_PROVIDER",
      `Invalid or missing provider "${raw.provider || ""}". Expected "gemini", "chatgpt", or "deepseek".`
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
  if (thinking && provider !== "gemini" && provider !== "deepseek") {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      `--thinking is only supported for providers "gemini" and "deepseek" (received "${provider}").`
    );
  }

  const localBridge = normalizeLocalBridge(raw.localBridge ?? raw["local-bridge"] ?? raw.local_bridge, mode);
  if (localBridge === "require" && provider !== "gemini") {
    throw new PreconditionError("ERR_UNSUPPORTED_CAPABILITY", `--local-bridge require is only supported for provider "gemini".`);
  }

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

  const rawFiles = Array.isArray(raw.files)
    ? raw.files
    : typeof raw.files === "string" && raw.files.trim()
      ? [raw.files.trim()]
      : [];

  const validatedFiles = [];
  let totalBytes = 0;
  for (const f of rawFiles) {
    const info = validateLocalFilePath(f, {
      stateDir: opts.stateDir,
      enforceAllowedRoots: Boolean(opts.enforceAllowedRoots),
      allowedRoots: opts.allowedRoots,
      extraDirs: opts.extraDirs,
      allowHidden: Boolean(opts.allowHidden),
      maxFileBytes: opts.maxFileBytes,
    });
    totalBytes += info.size;
    if (totalBytes > MAX_TOTAL_FILE_BYTES) {
      throw new PreconditionError(
        "ERR_FILE_INVALID",
        `Total attached files size exceeds ${MAX_TOTAL_FILE_BYTES} bytes (${totalBytes} bytes).`
      );
    }
    validatedFiles.push(info);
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
    files: validatedFiles,
    filePaths: validatedFiles.map((f) => f.path),
    timeoutSec,
    profile,
    source,
  };
}
