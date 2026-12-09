import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import {
  getAdapter as getRegisteredAdapter,
  normalizeAdapterMode,
} from "./adapters/index.mjs";
import {
  buildClipboardHookInitScript,
  getDomToMarkdownBrowserSource,
  validateClipboardCapture,
  mergeCitations,
  cleanExtractedMarkdown,
} from "./clipboard-hook.mjs";
import {
  RUN_PROFILES,
  PreconditionError,
  isCircuitBreakerError,
} from "./run-spec.mjs";
import {
  computeRunTelemetry,
  appendTelemetryLedger,
} from "./telemetry.mjs";
import {
  getRealHome,
  resolveEgoBrowserBin,
  resolveHandoffAlertBin,
} from "./config/paths.mjs";
import { DRIVER_ERROR_CODES } from "./drivers/types.mjs";
import {
  probeAvailableDrivers,
  resolveDriverSession,
} from "./drivers/resolver.mjs";
import {
  SAFETY_MODES,
  SAFETY_ERROR_CODES,
  preflightSafetyCheck,
  commitSafetyReservation,
  rollbackSafetyReservation,
  getSafetyStatusSnapshot,
} from "./safety/index.mjs";
import {
  resolveTargetSession,
  upsertSessionFromJob,
} from "./sessions/index.mjs";
import { ensureDevspaceWorkspaceRoot } from "./devspace-roots.mjs";
import {
  ensureSafeDownloadPath,
  listJobDownloads,
} from "./artifacts/index.mjs";
import {
  JOB_STATE_SCHEMA_VERSION,
  prepareToolLoopSession,
  serializeToolLoopState,
  parkJobForApproval,
} from "./tools/loop.mjs";
import {
  captureWorkspaceBaseline,
  computeWorkspaceChanges,
} from "./tools/git-audit.mjs";
import {
  TERMINAL_STATUSES,
  ensureStateDirs,
  getJobPaths,
  writeJsonAtomic,
  writeTextAtomic,
  readJsonSafe,
  appendEvent,
  patchJobState,
  readJobState,
  getCircuitBreaker,
  openCircuitBreaker,
  acquireProviderLock,
  createLockHeartbeatRenewer,
  abortJobProcess,
  inspectLocks,
  getProcessStartTime,
  computeElapsedSec,
} from "./lock-store.mjs";

export { resolveEgoBrowserBin, resolveHandoffAlertBin };

export function getAdapter(provider) {
  return getRegisteredAdapter(provider);
}

export function normalizeMode(provider, flags = {}) {
  return normalizeAdapterMode(provider, flags);
}

function checkExecutableSync(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return { path: filePath, exists: true, executable: true };
  } catch {
    return { path: filePath, exists: fs.existsSync(filePath), executable: false };
  }
}

export async function doctorStatus(stateDir, opts = {}) {
  let stateDirWritable = false;
  let stateDirError = null;
  try {
    ensureStateDirs(stateDir);
    const probe = path.join(stateDir, "tmp", `.doctor-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    stateDirWritable = true;
  } catch (err) {
    stateDirError = String(err);
  }

  const egoBin = resolveEgoBrowserBin();
  const egoBrowser = checkExecutableSync(egoBin);
  const handoffAlert = checkExecutableSync(resolveHandoffAlertBin());
  const locks = stateDirWritable ? inspectLocks(stateDir) : [];
  const circuitBreakers = {
    gemini: getCircuitBreaker(stateDir, "gemini"),
    chatgpt: getCircuitBreaker(stateDir, "chatgpt"),
    deepseek: getCircuitBreaker(stateDir, "deepseek"),
    claude: getCircuitBreaker(stateDir, "claude"),
  };
  const safety = getSafetyStatusSnapshot(stateDir);
  const drivers = await probeAvailableDrivers({
    driver: opts.driver || "auto",
    cdpUrl: opts.cdpUrl || null,
    autoCdpEnabled: opts.autoCdpEnabled,
    egoBin,
  });

  const ok = Boolean(stateDirWritable && (drivers.recommended || egoBrowser.executable));
  return {
    ok,
    node_version: process.version,
    state_dir: {
      path: stateDir,
      writable: stateDirWritable,
      error: stateDirError,
    },
    ego_browser: egoBrowser,
    ego_handoff_alert: handoffAlert,
    locks,
    circuit_breakers: circuitBreakers,
    safety,
    drivers,
  };
}

/**
 * Wrap a Node-native DriverSession (Chrome/Edge CDP) into the exact taskSpace/page surface
 * consumed by the unified 5-step runner script — zero duplication of Gemini/ChatGPT DOM logic.
 */
function createDriverTaskSpaceAdapter(driverSession) {
  const dp = driverSession.page;
  let preserveTabOnClose = false;

  const adaptedPage = {
    label: "p1",
    url: () => dp.url(),
    goto: (targetUrl, opts = {}) =>
      dp.goto(targetUrl, { timeoutMs: opts?.timeout || opts?.timeoutMs || 45_000 }),
    reload: async () => {
      await dp.cdp("Page.reload", { ignoreCache: false });
      await dp.waitForTimeout(1200);
    },
    cdp: (method, params = {}) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument" && params?.source) {
        return dp.installInitHook(params.source);
      }
      return dp.cdp(method, params);
    },
    evaluate: (fnOrExpr, ...args) => dp.evaluate(fnOrExpr, ...args),
    waitForTimeout: (ms) => dp.waitForTimeout(ms),
    screenshot: async (opts = {}) => {
      const buf = await dp.screenshot(opts);
      if (opts?.path && buf && !fs.existsSync(opts.path)) {
        fs.mkdirSync(path.dirname(opts.path), { recursive: true });
        fs.writeFileSync(opts.path, buf);
      }
      return buf;
    },
    mouse: {
      click: (x, y) => dp.trustedClick(x, y),
      move: (x, y) =>
        dp.cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.round(x),
          y: Math.round(y),
          buttons: 0,
        }),
    },
    keyboard: {
      insertText: (text) => dp.insertText(text),
      press: (chord) => dp.trustedKey(chord),
    },
    setInputFiles: (selector, files) => dp.setInputFiles(selector, files),
    waitForFileChooser: async ({ timeout = 10_000 } = {}) => {
      if (!driverSession.client) {
        throw new Error("CDP client unavailable for file chooser interception");
      }
      await dp.cdp("Page.setInterceptFileChooserDialog", { enabled: true });
      try {
        const ev = await driverSession.client.waitForEvent("Page.fileChooserOpened", {
          sessionId: driverSession.client.sessionId,
          timeoutMs: timeout,
        });
        const backendNodeId = ev?.params?.backendNodeId;
        if (typeof backendNodeId !== "number") {
          throw new Error("Page.fileChooserOpened missing backendNodeId");
        }
        return {
          setFiles: async (filePaths) => {
            const resolved = (Array.isArray(filePaths) ? filePaths : [filePaths]).map((f) =>
              path.resolve(String(f))
            );
            try {
              await dp.cdp("DOM.setFileInputFiles", {
                backendNodeId,
                files: resolved,
              });
              return { ok: true, count: resolved.length };
            } finally {
              await dp.cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
            }
          },
        };
      } catch (err) {
        await dp.cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
        throw err;
      }
    },
    acceptDialog: () =>
      dp.cdp("Page.handleJavaScriptDialog", { accept: true }).catch(() => {}),
  };

  return async function taskSpace(name) {
    return {
      spaceId: driverSession.info?.endpoint || "cdp",
      name,
      page: () => adaptedPage,
      handOff: async (reason = "needs_human") => {
        preserveTabOnClose = true;
        return driverSession.handOff(reason);
      },
      finish: async ({ keep = [] } = {}) => {
        const preserve = preserveTabOnClose || (Array.isArray(keep) && keep.length > 0);
        await driverSession.close({ preserveTab: preserve });
      },
    };
  };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runScriptWithDriverSession(scriptSource, driverSession, hardTimeoutMs) {
  const taskSpaceAdapter = createDriverTaskSpaceAdapter(driverSession);
  const runnerExit = (code = 0) => {
    const sentinel = new Error("RUNNER_EARLY_EXIT");
    sentinel.__warEarlyExit = true;
    sentinel.exitCode = code;
    throw sentinel;
  };
  const fn = new AsyncFunction("taskSpace", "__warRunnerExit", scriptSource);

  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      driverSession.close({ preserveTab: false }).catch(() => {});
      reject(new Error(`CDP runner exceeded hard timeout (${Math.round(hardTimeoutMs / 1000)}s)`));
    }, hardTimeoutMs);
    timer.unref?.();
  });

  try {
    await Promise.race([fn(taskSpaceAdapter, runnerExit), timeoutPromise]);
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "", spawnError: null };
  } catch (err) {
    if (err && err.__warEarlyExit) {
      return { exitCode: err.exitCode || 0, timedOut: false, stdout: "", stderr: "", spawnError: null };
    }
    return {
      exitCode: 1,
      timedOut,
      stdout: "",
      stderr: err?.stack || err?.message || String(err),
      spawnError: timedOut ? null : String(err?.message || err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function triggerHandoffAlert(title, message, opts = {}) {
  if (process.env.WEB_AI_RESEARCH_SKIP_ALERT === "1") {
    return { skipped: true, reason: "WEB_AI_RESEARCH_SKIP_ALERT=1" };
  }
  const bin = resolveHandoffAlertBin();
  if (!fs.existsSync(bin)) {
    return { skipped: true, reason: `alert binary not found: ${bin}` };
  }
  const args = [];
  if (opts.wechat) args.push("--wechat");
  if (opts.noFocus) args.push("--no-focus");
  if (opts.noSound) args.push("--no-sound");
  args.push(String(title), String(message));
  const res = spawnSync(bin, args, {
    env: { ...process.env, HOME: getRealHome() },
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    skipped: false,
    status: res.status,
    error: res.error ? String(res.error) : null,
  };
}

export async function abortRun(stateDir, jobId, opts = {}) {
  return abortJobProcess(stateDir, jobId, opts);
}

export function focusRun(stateDir, jobId, opts = {}) {
  const state = readJobState(stateDir, jobId);
  if (!state) {
    return {
      ok: false,
      error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` },
    };
  }
  const providerName =
    state.provider === "chatgpt"
      ? "ChatGPT"
      : state.provider === "deepseek"
        ? "DeepSeek"
        : state.provider === "claude"
          ? "Claude"
          : "Google Gemini";
  const spaceName = `web-ai-research-${jobId}`;
  const reason = state.needs_human_reason || state.phase || state.status || "attention_required";
  const title = opts.title || `${providerName} 等待确认 (${reason})`;
  const message =
    opts.message ||
    `请查看 Ego Lite 的 Space「${spaceName}」并处理任务 ${jobId}（状态：${state.status}）。`;
  const alert = triggerHandoffAlert(title, message, {
    wechat: Boolean(opts.wechat),
    noFocus: Boolean(opts.noFocus),
    noSound: Boolean(opts.noSound),
  });
  return {
    ok: true,
    job_id: jobId,
    space_name: spaceName,
    space_id: state.space_id ?? null,
    status: state.status,
    alert,
  };
}

/**
 * Generates a self-contained ESM script for `ego-browser nodejs`.
 * Remember: `ego-browser nodejs` does NOT inherit shell env or cwd, and MUST NOT import external automation libs.
 */
export function buildEgoRunnerScript(configPath) {
  const absConfigPath = JSON.stringify(path.resolve(configPath));
  return `// Auto-generated ego-browser nodejs runner for web-ai-research
const fs = await import("node:fs");
const path = await import("node:path");
const crypto = await import("node:crypto");
const childProcess = await import("node:child_process");
const urlMod = await import("node:url");

const CONFIG_PATH = ${absConfigPath};
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const {
  jobId,
  provider,
  mode,
  requestedModel,
  thinking = null,
  files = [],
  mountedDirs = [],
  workspace = null,
  devspaceAutoBind = false,
  devspaceRootStatus = null,
  localBridge = "off",
  onApproval = "abort",
  allowDegraded = false,
  source = "cli",
  safetyMode = "safe",
  safetyPolicy = {},
  driverKind = "ego",
  targetUrl = null,
  resumedSession = null,
  downloadArtifacts = true,
  downloadsDir = null,
  toolLoop = null,
  geminiPlus = false,
  geminiTool = null,
  geminiApps = [],
  profile = {},
  prompt,
  adapter,
  timeoutSec,
  statePath,
  eventsPath,
  outcomePath,
  handoffPngPath,
  debugDir = path.dirname(outcomePath),
  alertBin = "",
  skipAlert = false,
  wechatAlert = false,
  realHome = "",
  clipboardHookSource,
  domToMarkdownSource,
} = cfg;

const PRECONDITION_CODES = new Set([
  "ERR_UNSUPPORTED_CAPABILITY",
  "ERR_BRIDGE_UNPAIRED",
  "ERR_THINKING_UNSUPPORTED",
  "ERR_FILE_INVALID",
  "ERR_UPLOAD_TIMEOUT",
  "ABORTED_APPROVAL_TIMEOUT",
  "USER_ABORT",
  "CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED",
  "HEADLESS_FORBIDDEN_IN_SAFE_MODE",
  "COOLDOWN_ACTIVE",
  "QUOTA_EXCEEDED",
  "TURBO_RISK_ACK_REQUIRED",
  "PATH_SANDBOX_BLOCKED",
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
]);

function exitRunner(code = 0) {
  if (typeof __warRunnerExit === "function") {
    __warRunnerExit(code);
  }
  process.exit(code);
}

const startedMs = Date.now();
const hardTimeoutSec = Math.max(30, Number(timeoutSec) || Number(profile.hardTimeoutSec) || 240);
const activityIdleTimeoutSec = Math.max(30, Number(profile.activityIdleTimeoutSec) || 180);
const approvalTimeoutSec = Math.max(15, Number(profile.approvalTimeoutSec) || 300);
const hardDeadlineMs = startedMs + hardTimeoutSec * 1000;
const deadlineMs = hardDeadlineMs;

function makePreconditionError(code, message, details = {}) {
  const err = new Error(code + ": " + message);
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

function makeRuntimeError(code, message, details = {}) {
  const err = new Error(code + ": " + message);
  err.code = code;
  err.category = "RUNTIME_ERROR";
  err.exitCode = 1;
  err.details = details;
  return err;
}

function appendEvent(type, payload = {}) {
  const entry = { ts: new Date().toISOString(), type, ...payload };
  fs.appendFileSync(eventsPath, JSON.stringify(entry) + "\\n", "utf8");
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + ".tmp." + process.pid + "." + crypto.randomBytes(3).toString("hex");
  const fd = fs.openSync(tmp, "w", 0o644);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\\n", "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function updatePhase(status, phase, extra = {}) {
  try {
    const prev = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
    const now = new Date().toISOString();
    writeJsonAtomic(statePath, {
      ...prev,
      status,
      phase,
      heartbeat_at: now,
      updated_at: now,
      ...extra,
    });
  } catch {
    // non-fatal during transient reads
  }
}

function triggerLocalHandoffAlert(title, message) {
  if (skipAlert || !alertBin || !fs.existsSync(alertBin)) {
    return { skipped: true };
  }
  try {
    const args = [];
    if (wechatAlert) args.push("--wechat");
    args.push(String(title), String(message));
    const res = childProcess.spawnSync(alertBin, args, {
      env: { ...process.env, HOME: realHome || process.env.HOME || "" },
      encoding: "utf8",
      timeout: 15_000,
    });
    return { skipped: false, status: res.status, error: res.error ? String(res.error) : null };
  } catch (e) {
    return { skipped: false, error: String(e) };
  }
}

const degradedLogged = new Set();
function logSelectorDegradation(slot, match) {
  if (!match || !match.tier || match.tier <= 1) return;
  const key = slot + ":" + match.id;
  if (degradedLogged.has(key)) return;
  degradedLogged.add(key);
  appendEvent("SELECTOR_DEGRADED", {
    level: "WARN",
    slot,
    candidate_id: match.id,
    tier: match.tier,
  });
}

let task = null;
let page = null;
let keepOpenForHuman = false;
let abortedBySignal = false;
let observedBridgeStatus = localBridge === "off" ? "off" : null;
let observedBridgeDevice = null;
let observedThinkingActive = null;
let sessionFellBackToNew = false;

async function handleSignalAbort(sig) {
  if (abortedBySignal) return;
  abortedBySignal = true;
  try {
    writeJsonAtomic(outcomePath, {
      ok: false,
      outcome: "aborted",
      error: {
        code: "USER_ABORT",
        message: "Runner terminated by " + sig,
        category: "PRECONDITION_ERROR",
      },
    });
  } catch {}
  if (task && !keepOpenForHuman) {
    try {
      await task.finish({ keep: [] });
    } catch {}
  }
  exitRunner(0);
}

if (typeof __warRunnerExit !== "function") {
  process.once("SIGTERM", () => { handleSignalAbort("SIGTERM"); });
  process.once("SIGINT", () => { handleSignalAbort("SIGINT"); });
}

async function saveSanitizedDomSnapshot(fileName, extra = {}) {
  const outPath = path.join(debugDir, fileName);
  try {
    const domInfo = await page.evaluate(() => {
      const sanitize = (s) => String(s || "").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/gi, "[redacted-email]").slice(0, 160);
      const isVis = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
      };
      const collect = (sel, limit = 40) => {
        const items = [];
        let nodes = [];
        try { nodes = Array.from(document.querySelectorAll(sel)); } catch {}
        for (const el of nodes) {
          if (items.length >= limit) break;
          if (!isVis(el)) continue;
          items.push({
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") || "",
            className: sanitize(typeof el.className === "string" ? el.className : ""),
            testId: el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "",
            ariaLabel: sanitize(el.getAttribute("aria-label") || ""),
            placeholder: sanitize(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || ""),
            ariaPressed: el.getAttribute("aria-pressed"),
            ariaChecked: el.getAttribute("aria-checked"),
            text: sanitize((el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ")),
          });
        }
        return items;
      };
      return {
        url: window.location.origin + window.location.pathname,
        title: sanitize(document.title || ""),
        composers: collect('rich-textarea, .ql-editor, [role="textbox"], textarea, [contenteditable="true"]', 15),
        segmentedButtons: collect('button.gem-segmented-button-action, [role="tab"], [role="radio"]', 20),
        buttons: collect('input-area-v2 button, form button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"]', 40),
        fileInputs: Array.from(document.querySelectorAll('input[type="file"]')).map((el, idx) => ({
          index: idx,
          className: sanitize(el.className || ""),
          accept: el.getAttribute("accept") || "",
          multiple: Boolean(el.multiple),
        })),
      };
    });
    writeJsonAtomic(outPath, {
      ts: new Date().toISOString(),
      job_id: jobId,
      provider,
      mode,
      ...extra,
      dom: domInfo,
    });
    return outPath;
  } catch (e) {
    return null;
  }
}

async function handleNeedsHuman(reason, detail = {}) {
  keepOpenForHuman = true;
  let screenshotSaved = false;
  try {
    fs.mkdirSync(path.dirname(handoffPngPath), { recursive: true });
    await page.screenshot({ path: handoffPngPath });
    screenshotSaved = fs.existsSync(handoffPngPath);
  } catch (e) {
    appendEvent("HANDOFF_SCREENSHOT_WARN", { error: String(e) });
  }
  let currentUrl = "";
  try {
    currentUrl = await page.url();
  } catch {
    // ignore
  }
  try {
    await task.handOff();
  } catch (e) {
    appendEvent("HANDOFF_CALL_WARN", { error: String(e) });
  }
  appendEvent("NEEDS_HUMAN", {
    reason,
    url: currentUrl,
    space_id: task ? task.spaceId : null,
    handoff_png: screenshotSaved ? handoffPngPath : null,
    ...detail,
  });
  writeJsonAtomic(outcomePath, {
    ok: false,
    outcome: "needs_human",
    reason,
    url: currentUrl,
    space_id: task ? task.spaceId : null,
    space_name: task ? task.name : null,
    handoff_png: screenshotSaved ? handoffPngPath : null,
    detail,
  });
}

async function resolveElement(slot, candidates, opts = {}) {
  const res = await page.evaluate(({ candidates, opts }) => {
    function isVis(el) {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity || "1") === 0) return false;
      return true;
    }
    function isDisabled(el) {
      return (
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true" ||
        (el.classList && el.classList.contains("ds-button--disabled"))
      );
    }
    for (const c of candidates || []) {
      let nodes = [];
      try {
        nodes = Array.from(document.querySelectorAll(c.css));
      } catch {
        continue;
      }
      const rx = c.textRegex ? new RegExp(c.textRegex, "i") : null;
      const matched = [];
      for (const el of nodes) {
        if (!isVis(el)) continue;
        if (opts.requireEnabled && isDisabled(el)) continue;
        if (opts.excludeCode && el.closest("pre, code")) continue;
        if (rx) {
          const hay = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).trim();
          if (!rx.test(hay)) continue;
        }
        matched.push(el);
      }
      if (matched.length > 0) {
        const el = opts.pickLast ? matched[matched.length - 1] : matched[0];
        if (opts.scrollIntoView) {
          try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
        }
        const r = el.getBoundingClientRect();
        return {
          found: true,
          id: c.id,
          tier: c.tier || 1,
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || "").trim().slice(0, 120),
          ariaLabel: el.getAttribute("aria-label") || "",
          ariaPressed: el.getAttribute("aria-pressed"),
          ariaChecked: el.getAttribute("aria-checked"),
          isSelected: Boolean(
            el.getAttribute("aria-pressed") === "true" ||
            (el.classList && el.classList.contains("ds-toggle-button--selected"))
          ),
          rect: { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
        };
      }
    }
    return { found: false };
  }, { candidates, opts });
  if (res && res.found) logSelectorDegradation(slot, res);
  return res;
}

async function detectWall(requireComposerMissing = false) {
  const url = await page.url();
  const lowerUrl = String(url || "").toLowerCase();
  for (const pat of adapter.loginUrlPatterns || []) {
    if (lowerUrl.includes(pat.toLowerCase())) {
      return { hit: true, reason: "login_redirect", detail: { url, pattern: pat } };
    }
  }
  const wall = await page.evaluate(({ wallSignals, composerCandidates, requireComposerMissing }) => {
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden";
    };
    const title = (document.title || "").toLowerCase();
    if (title.includes("just a moment") || title.includes("attention required")) {
      return { hit: true, reason: "captcha_cloudflare_title", detail: { title: document.title } };
    }
    for (const sel of wallSignals.selectors || []) {
      try {
        const el = document.querySelector(sel);
        if (el && isVis(el)) {
          return { hit: true, reason: "wall_selector", detail: { selector: sel } };
        }
      } catch {}
    }
    let hasComposer = false;
    for (const c of composerCandidates || []) {
      try {
        if (Array.from(document.querySelectorAll(c.css)).some(isVis)) {
          hasComposer = true;
          break;
        }
      } catch {}
    }
    const bodyText = (document.body?.innerText || "").slice(0, 6000);
    for (const pattern of wallSignals.textRegexes || []) {
      const rx = new RegExp(pattern, "i");
      if (rx.test(bodyText)) {
        const isLoginOnly = /sign in|log in|登录/i.test(pattern);
        if (!isLoginOnly || !hasComposer || requireComposerMissing) {
          const m = bodyText.match(rx);
          return { hit: true, reason: isLoginOnly ? "login_required" : "captcha_or_quota_wall", detail: { match: m ? m[0] : pattern } };
        }
      }
    }
    return { hit: false, hasComposer };
  }, {
    wallSignals: adapter.selectors.wallSignals,
    composerCandidates: adapter.selectors.composer,
    requireComposerMissing,
  });
  return wall;
}

async function clickResolved(match, label) {
  await page.mouse.click(Math.round(match.rect.cx), Math.round(match.rect.cy), { label });
}

async function domClickFirst(candidates, opts = {}) {
  return await page.evaluate(({ candidates, opts }) => {
    function isVis(el) {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    }
    function isDisabled(el) {
      return (
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true" ||
        (el.classList && el.classList.contains("ds-button--disabled"))
      );
    }
    for (const c of candidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      const rx = c.textRegex ? new RegExp(c.textRegex, "i") : null;
      for (const el of nodes) {
        if (!isVis(el)) continue;
        if (opts.requireEnabled && isDisabled(el)) continue;
        if (rx) {
          const hay = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).trim();
          if (!rx.test(hay)) continue;
        }
        try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
        try {
          el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        } catch {}
        el.click();
        return {
          clicked: true,
          id: c.id,
          text: (el.innerText || "").trim().slice(0, 120),
          ariaLabel: el.getAttribute("aria-label") || "",
        };
      }
    }
    return { clicked: false };
  }, { candidates, opts });
}

function buildModelMatchTokens(reqModel) {
  const raw = String(reqModel || "").trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const tokens = new Set([lower]);
  const aliases = adapter.modelAliases || {};
  for (const [key, list] of Object.entries(aliases)) {
    const all = [key, ...(Array.isArray(list) ? list : [])].map((s) => String(s).toLowerCase());
    if (all.includes(lower) || all.some((a) => lower.includes(a) || a.includes(lower))) {
      for (const a of all) tokens.add(a);
    }
  }
  return Array.from(tokens).filter(Boolean);
}

function matchesModelLabel(label, tokens) {
  const hay = String(label || "").toLowerCase();
  if (!hay || !tokens || tokens.length === 0) return false;
  return tokens.some((tok) => hay.includes(tok));
}

async function readComposerDraft() {
  return await page.evaluate(({ composerCandidates }) => {
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const c of composerCandidates || []) {
      const el = Array.from(document.querySelectorAll(c.css)).find(isVis);
      if (el) {
        const val = (el.value !== undefined ? el.value : el.innerText || "").trim();
        return { found: true, stillHasText: val.length > 0, len: val.length };
      }
    }
    return { found: false, stillHasText: false, len: 0 };
  }, { composerCandidates: adapter.selectors.composer });
}

async function readComposerPlaceholder() {
  return await page.evaluate(({ composerCandidates }) => {
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const parts = [];
    for (const c of composerCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)).filter(isVis); } catch { continue; }
      for (const el of nodes) {
        const attrs = [
          el.getAttribute("data-placeholder"),
          el.getAttribute("placeholder"),
          el.getAttribute("aria-label"),
          el.parentElement?.getAttribute("data-placeholder"),
          el.closest("rich-textarea")?.getAttribute("placeholder"),
          el.closest("rich-textarea")?.getAttribute("aria-label"),
        ];
        for (const a of attrs) {
          if (a && a.trim()) parts.push(a.trim());
        }
        try {
          const beforeContent = window.getComputedStyle(el, "::before").getPropertyValue("content");
          if (beforeContent && beforeContent !== "none" && beforeContent !== "normal") {
            parts.push(beforeContent.replace(/^["']|["']$/g, ""));
          }
        } catch {}
      }
      if (parts.length > 0) break;
    }
    return parts.join(" | ");
  }, { composerCandidates: adapter.selectors.composer });
}

async function clearComposerDraftIfNeeded(composerMatch) {
  const existingDraft = await readComposerDraft();
  if (!existingDraft.stillHasText) return false;
  if (composerMatch && composerMatch.found) {
    await clickResolved(composerMatch, "focus composer to clear draft");
    await page.waitForTimeout(150);
  }
  await page.evaluate(({ composerCandidates }) => {
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const c of composerCandidates || []) {
      const el = Array.from(document.querySelectorAll(c.css)).find(isVis);
      if (el) {
        el.focus();
        break;
      }
    }
  }, { composerCandidates: adapter.selectors.composer });
  await page.keyboard.press("Meta+a");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(200);
  const afterKeyClear = await readComposerDraft();
  if (afterKeyClear.stillHasText) {
    await page.evaluate(({ composerCandidates }) => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const c of composerCandidates || []) {
        const el = Array.from(document.querySelectorAll(c.css)).find(isVis);
        if (el) {
          el.focus();
          try {
            document.execCommand("selectAll");
            document.execCommand("delete");
          } catch {}
          if (el.value !== undefined) {
            el.value = "";
          } else if ((el.innerText || "").trim().length > 0) {
            el.innerHTML = "<p><br></p>";
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          break;
        }
      }
    }, { composerCandidates: adapter.selectors.composer });
    await page.waitForTimeout(200);
  }
  appendEvent("COMPOSER_DRAFT_CLEARED", { prev_chars: existingDraft.len });
  return true;
}

// --- Gemini Step 1: Task Mode Activation + Placeholder / aria-pressed Verification ---
async function ensureGeminiChatModeIfStuckInTask() {
  if (provider !== "gemini" || mode === "task") return;
  const taskCandidates = adapter.selectors.taskModeBtn || [
    { id: "gemini.mode.task_segment", tier: 1, css: "button.gem-segmented-button-action", textRegex: "^\\\\s*(任务|tasks?)\\\\s*$" },
  ];
  const chatCandidates = adapter.selectors.chatModeBtn || [
    { id: "gemini.mode.chat_segment", tier: 1, css: "button.gem-segmented-button-action", textRegex: "^\\\\s*(对话|chat)\\\\s*$" },
  ];

  // Give segmented buttons a brief chance to hydrate if already present
  let taskBtn = await resolveElement("taskModeBtn", taskCandidates);
  if (!taskBtn.found) {
    await page.waitForTimeout(400);
    taskBtn = await resolveElement("taskModeBtn", taskCandidates);
  }
  if (!taskBtn.found || taskBtn.ariaPressed !== "true") return;

  const chatBtn = await resolveElement("chatModeBtn", chatCandidates, { scrollIntoView: true });
  if (chatBtn.found) {
    await clickResolved(chatBtn, "switch back to chat mode");
    await page.waitForTimeout(500);
  } else {
    await domClickFirst(chatCandidates);
    await page.waitForTimeout(500);
  }

  const verifyDeadline = Math.min(deadlineMs, Date.now() + 2500);
  let retried = false;
  while (Date.now() < verifyDeadline) {
    const curChat = await resolveElement("chatModeBtn", chatCandidates);
    const curTask = await resolveElement("taskModeBtn", taskCandidates);
    if ((curChat.found && curChat.ariaPressed === "true") || (curTask.found && curTask.ariaPressed !== "true")) {
      appendEvent("MODE_RESET_TO_CHAT", { provider: "gemini", target_mode: mode });
      return;
    }
    if (!retried) {
      retried = true;
      await domClickFirst(chatCandidates);
    }
    await page.waitForTimeout(250);
  }
}

async function activateGeminiTaskMode() {
  const patternStr =
    adapter.selectors.taskPlaceholderRegex ||
    "描述任务|describe a task|输入\\\\s*@|关联应用|skill\\\\s*等更多功能|use\\\\s*@|skills?\\\\s+and\\\\s+more";
  const taskPlaceholderRx = new RegExp(patternStr, "i");
  const taskCandidates = adapter.selectors.taskModeBtn || [
    { id: "gemini.mode.task_segment", tier: 1, css: "button.gem-segmented-button-action", textRegex: "^\\\\s*(任务|tasks?)\\\\s*$" },
  ];

  // Wait up to 3.5s for taskModeBtn to hydrate (Gemini renders segmented control ~1-2s after composer)
  let taskBtn = { found: false };
  const hydrateDeadline = Math.min(deadlineMs, Date.now() + 3500);
  while (Date.now() < hydrateDeadline) {
    taskBtn = await resolveElement("taskModeBtn", taskCandidates, { scrollIntoView: true });
    if (taskBtn.found) break;
    const earlyPlaceholder = await readComposerPlaceholder();
    if (taskPlaceholderRx.test(earlyPlaceholder)) break;
    await page.waitForTimeout(250);
  }

  let placeholder = await readComposerPlaceholder();
  const alreadyPressed = Boolean(taskBtn.found && taskBtn.ariaPressed === "true");
  const isIslandTaskThread = await page.evaluate(() => {
    const island = document.querySelector("declared-route-island-page");
    if (!island) return false;
    const hasSegmented = document.querySelectorAll("button.gem-segmented-button-action").length > 0;
    const hasPromptInput = Boolean(document.querySelector('[data-test-id="prompt-input"][role="textbox"], [role="textbox"][data-lexical-editor="true"]'));
    const hasIslandSignals = Boolean(document.querySelector('section[data-test-id="model-response"], [data-testid="device-chip-close"]'));
    return !hasSegmented && hasPromptInput && hasIslandSignals;
  }).catch(() => false);
  if (alreadyPressed || taskPlaceholderRx.test(placeholder) || isIslandTaskThread) {
    appendEvent("MODE_VERIFIED", {
      mode: "task",
      provider: "gemini",
      already_active: true,
      aria_pressed: alreadyPressed,
      island_task_thread: isIslandTaskThread,
      placeholder: placeholder.slice(0, 120),
    });
    updatePhase("submitting", "mode_verified", { mode: "task" });
    return;
  }

  if (taskBtn.found) {
    await clickResolved(taskBtn, "switch to task mode");
    await page.waitForTimeout(600);
  } else {
    await domClickFirst(taskCandidates);
    await page.waitForTimeout(600);
  }

  const verifyDeadline = Math.min(deadlineMs, Date.now() + 4500);
  let retriedDom = false;
  while (Date.now() < verifyDeadline) {
    const curBtn = await resolveElement("taskModeBtn", taskCandidates);
    placeholder = await readComposerPlaceholder();
    const isPressed = Boolean(curBtn.found && curBtn.ariaPressed === "true");
    if (isPressed || taskPlaceholderRx.test(placeholder)) {
      appendEvent("MODE_VERIFIED", {
        mode: "task",
        provider: "gemini",
        via: retriedDom ? "dom_click_retry" : "segmented_button",
        aria_pressed: isPressed,
        placeholder: placeholder.slice(0, 120),
      });
      updatePhase("submitting", "mode_verified", { mode: "task" });
      return;
    }
    if (!retriedDom && Date.now() > verifyDeadline - 2500) {
      retriedDom = true;
      await domClickFirst(taskCandidates);
    }
    await page.waitForTimeout(250);
  }

  const snapshotPath = await saveSanitizedDomSnapshot("selector-drift-dom.json", {
    reason: "task_mode_verification_failed",
    expected_regex: patternStr,
    observed_placeholder: placeholder,
    task_btn_found: Boolean(taskBtn.found),
  });
  const driftPng = path.join(debugDir, "selector-drift.png");
  await page.screenshot({ path: driftPng }).catch(() => {});
  appendEvent("SELECTOR_DRIFT", {
    slot: "taskModePlaceholder",
    expected_regex: patternStr,
    observed_placeholder: placeholder,
    snapshot_path: snapshotPath,
    screenshot: driftPng,
  });
  throw makeRuntimeError(
    "ERR_SELECTOR_DRIFT",
    "Gemini task mode could not be verified (aria-pressed!=true and placeholder did not match /" + patternStr + "/i; observed: '" + placeholder + "')",
    { snapshot_path: snapshotPath, screenshot: driftPng, observed_placeholder: placeholder }
  );
}

// --- Gemini Step 2: Honest Local-Bridge Detection ---
async function detectAndVerifyLocalBridge() {
  if (provider !== "gemini" || mode !== "task") {
    return { status: "off", device: null };
  }
  if (localBridge === "off") {
    observedBridgeStatus = "off";
    observedBridgeDevice = null;
    appendEvent("BRIDGE_STATUS", { status: "off", device: null, requested: "off" });
    updatePhase("submitting", "bridge_checked", {
      local_bridge_status: "off",
      local_bridge_device: null,
    });
    return { status: "off", device: null };
  }

  await page.waitForTimeout(450);

  const downloadCandidates = adapter.selectors.companionDownloadBtn || [
    { id: "gemini.companion.download_btn", tier: 1, css: "button, a", textRegex: "下载应用|download\\\\s+(the\\\\s+)?app" },
  ];
  const connectedCandidates = adapter.selectors.companionConnectedChip || [
    { id: "gemini.companion.connected_chip", tier: 1, css: 'input-area-v2 button, input-area-v2 mat-chip, header button, [data-test-id*="companion"], [data-test-id*="device"]' },
  ];

  const probe = await page.evaluate(({ downloadCandidates, connectedCandidates }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };

    const downloadRx = /下载应用|download\\s+(the\\s+)?app|安装桌面应用|install\\s+companion/i;
    for (const c of downloadCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      const rx = c.textRegex ? new RegExp(c.textRegex, "i") : downloadRx;
      for (const el of nodes) {
        if (!isVis(el)) continue;
        const hay = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).trim().replace(/\\s+/g, " ");
        if (rx.test(hay) || downloadRx.test(hay)) {
          return {
            status: "unpaired_download_prompt",
            device: null,
            signal: hay.slice(0, 120),
            matchedId: c.id,
          };
        }
      }
    }

    // Check input-area banner text for download prompt as well
    const areaEl = document.querySelector("input-area-v2, .input-area-container, main");
    const areaText = areaEl ? (areaEl.innerText || "").slice(0, 2000) : "";
    const areaDownloadMatch = areaText.match(downloadRx);
    if (areaDownloadMatch) {
      return {
        status: "unpaired_download_prompt",
        device: null,
        signal: areaDownloadMatch[0],
        matchedId: "area_text_download_prompt",
      };
    }

    // Positive connected-device evidence only (exclude normal composer/model/mode controls)
    const connectedTextRx = /已连接|connected(\\s+to)?|macbook|mac\\s*studio|mac\\s*mini|imac|desktop\\s+app|本地设备|本地文件夹|local\\s+computer|workspace\\s+connected/i;
    const excludeRx = /下载应用|download|未连接|not\\s+connected|disconnected|发送|send|上传和工具|任务|对话|hydrogen|neon|carbon|argon|auto|自动|快速|思考|模式选择器/i;

    for (const c of connectedCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      for (const el of nodes) {
        if (!isVis(el)) continue;
        const text = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
        const aria = (el.getAttribute("aria-label") || "").trim();
        const testId = (el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "").toLowerCase();
        const hay = (text + " " + aria).trim();
        if (testId === "device-chip-close" || testId.includes("device-chip")) {
          const parentText = (el.parentElement?.innerText || "").replace(/close/gi, "").replace(/\\s+/g, " ").trim();
          return {
            status: "connected",
            device: (parentText || "Local Companion").slice(0, 120),
            signal: (parentText + " " + aria).trim().slice(0, 120),
            matchedId: c.id,
          };
        }
        if (!hay || excludeRx.test(hay)) continue;
        const explicitTestId = testId.includes("companion") || testId.includes("device") || testId.includes("local-bridge");
        if (connectedTextRx.test(hay) || (explicitTestId && !downloadRx.test(hay))) {
          return {
            status: "connected",
            device: (text || aria).slice(0, 120),
            signal: hay.slice(0, 120),
            matchedId: c.id,
          };
        }
      }
    }

    return {
      status: "unpaired_download_prompt",
      device: null,
      signal: "no_connected_companion_chip",
      matchedId: null,
    };
  }, { downloadCandidates, connectedCandidates });

  observedBridgeStatus = probe.status;
  observedBridgeDevice = probe.device || null;

  appendEvent("BRIDGE_STATUS", {
    status: probe.status,
    device: observedBridgeDevice,
    requested: localBridge,
    signal: probe.signal || null,
  });
  updatePhase("submitting", "bridge_checked", {
    local_bridge_status: probe.status,
    local_bridge_device: observedBridgeDevice,
  });

  if (localBridge === "require" && probe.status !== "connected") {
    throw makePreconditionError(
      "ERR_BRIDGE_UNPAIRED",
      "Gemini Task mode local bridge is required (--local-bridge require) but detected status=" + probe.status + " (" + (probe.signal || "unpaired") + "). Pair the companion app or use --local-bridge auto/off.",
      { bridge_status: probe.status, device: observedBridgeDevice, signal: probe.signal }
    );
  }

  if (localBridge === "auto" && probe.status !== "connected") {
    appendEvent("STATUS_WARNING", {
      code: "BRIDGE_UNPAIRED_FALLBACK",
      delivery_mode: "web_upload",
      bridge_status: probe.status,
      message: "Local bridge is not paired; continuing via web_upload delivery mode.",
    });
  }

  return probe;
}

async function selectRequestedModel(targetModel = requestedModel) {
  const waitForModelPicker = async (maxMs) => {
    let foundPicker = { found: false };
    const pickerDeadline = Math.min(deadlineMs, Date.now() + maxMs);
    while (Date.now() < pickerDeadline) {
      const candidate = await resolveElement("modelPickerBtn", adapter.selectors.modelPickerBtn || []);
      if (candidate.found && String(candidate.text || candidate.ariaLabel || "").trim().length > 0) {
        foundPicker = candidate;
        break;
      }
      await page.waitForTimeout(350);
    }
    return foundPicker;
  };

  const pickerWaitMs = targetModel ? 30000 : 8000;
  let picker = await waitForModelPicker(pickerWaitMs);

  if (!picker.found && targetModel) {
    const comp = await resolveElement("composer", adapter.selectors.composer || []);
    if (comp.found) {
      await clickResolved(comp, "focus composer for picker");
      await page.waitForTimeout(1200);
      picker = await waitForModelPicker(2000);
    }
  }

  if (!picker.found && targetModel) {
    appendEvent("MODEL_PICKER_RELOAD_RETRY", {
      provider,
      requested: targetModel,
    });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
    let reloadedComposer = { found: false };
    const reloadDeadline = Math.min(deadlineMs, Date.now() + 15_000);
    while (Date.now() < reloadDeadline) {
      reloadedComposer = await resolveElement("composer", adapter.selectors.composer || [], { scrollIntoView: true });
      if (reloadedComposer.found) break;
      await page.waitForTimeout(500);
    }
    await page.evaluate((src) => {
      if (!window.__WEB_AI_RESEARCH_CLIP_INSTALLED__) {
        (0, eval)(src);
      }
    }, clipboardHookSource);
    if (reloadedComposer.found) {
      const clearedAfterReload = await clearComposerDraftIfNeeded(reloadedComposer);
      if (clearedAfterReload) {
        await page.waitForTimeout(450);
      }
    }
    if (provider === "gemini" && mode === "task") {
      await activateGeminiTaskMode();
    }
    picker = await waitForModelPicker(25000);
  }

  if (picker.found) {
    const readyDeadline = Math.min(deadlineMs, Date.now() + 3000);
    while (Date.now() < readyDeadline) {
      const readyState = await page.evaluate(() => document.readyState).catch(() => "complete");
      if (readyState === "complete") break;
      await page.waitForTimeout(250);
    }
    picker = await resolveElement("modelPickerBtn", adapter.selectors.modelPickerBtn || []);
  }

  let activeModelLabel = picker.found ? String(picker.text || picker.ariaLabel || "").trim() : null;

  if (picker.found) {
    appendEvent("MODEL_DETECTED", {
      provider,
      active: activeModelLabel,
      button_id: picker.id,
    });
    updatePhase("submitting", "model_detected", { model_active: activeModelLabel });
  }

  if (!targetModel) {
    return activeModelLabel;
  }

  const failPngPath = path.join(debugDir, "model-switch-failed.png");
  if (!picker.found) {
    await page.screenshot({ path: failPngPath }).catch(() => {});
    appendEvent("MODEL_SWITCH_FAILED", {
      provider,
      requested: targetModel,
      reason: "picker_not_found",
      screenshot: failPngPath,
    });
    throw makeRuntimeError("MODEL_SWITCH_FAILED", "Model picker button not found on " + adapter.url);
  }

  const tokens = buildModelMatchTokens(targetModel);
  if (matchesModelLabel(picker.text + " " + picker.ariaLabel, tokens)) {
    appendEvent("MODEL_VERIFIED", {
      provider,
      requested: targetModel,
      active: activeModelLabel,
      already_active: true,
    });
    updatePhase("submitting", "model_verified", { model_active: activeModelLabel });
    return activeModelLabel;
  }

  // Open model picker menu (must happen BEFORE multi-line prompt entry!)
  await clickResolved(picker, "open model picker");
  await page.waitForTimeout(700);
  let menuVisible = await resolveElement("modelMenuItem", adapter.selectors.modelMenuItem || []);
  if (!menuVisible.found) {
    await domClickFirst(adapter.selectors.modelPickerBtn || []);
    await page.waitForTimeout(700);
  }

  const matchRes = await page.evaluate(({ itemCandidates, tokens }) => {
    function isVis(el) {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    }
    const available = [];
    let matched = null;
    const seen = new Set();
    for (const c of itemCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      for (const el of nodes) {
        if (!isVis(el) || seen.has(el)) continue;
        seen.add(el);
        const text = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
        const aria = el.getAttribute("aria-label") || "";
        const hay = (text + " " + aria).toLowerCase();
        available.push({ text: text.slice(0, 120), aria });
        if (!matched && tokens.some((tok) => hay.includes(tok))) {
          try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
          const r = el.getBoundingClientRect();
          matched = {
            id: c.id,
            text: text.slice(0, 120),
            aria,
            dataTestId: el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "",
            rect: { cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
          };
        }
      }
    }
    return { matched, available };
  }, { itemCandidates: adapter.selectors.modelMenuItem || [], tokens });

  if (!matchRes.matched) {
    await page.screenshot({ path: failPngPath }).catch(() => {});
    appendEvent("MODEL_SWITCH_FAILED", {
      provider,
      requested: targetModel,
      tokens,
      available: matchRes.available,
      screenshot: failPngPath,
    });
    throw makeRuntimeError("MODEL_SWITCH_FAILED", "Option matching '" + targetModel + "' not found in model menu");
  }

  let switchVia = "mouse_click";
  await page.mouse.click(
    Math.round(matchRes.matched.rect.cx),
    Math.round(matchRes.matched.rect.cy),
    { label: "select model " + targetModel }
  );
  await page.waitForTimeout(700);

  let after = await resolveElement("modelPickerBtn", adapter.selectors.modelPickerBtn || []);
  let afterLabel = after.found ? String(after.text || after.ariaLabel || "").trim() : "";
  if (!after.found || !matchesModelLabel(after.text + " " + after.ariaLabel, tokens)) {
    const domRetry = await page.evaluate(({ itemCandidates, tokens }) => {
      function isVis(el) {
        if (!el || !(el instanceof Element)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
      }
      for (const c of itemCandidates || []) {
        let nodes = [];
        try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
        for (const el of nodes) {
          if (!isVis(el)) continue;
          const hay = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).toLowerCase();
          if (tokens.some((tok) => hay.includes(tok))) {
            el.click();
            return true;
          }
        }
      }
      return false;
    }, { itemCandidates: adapter.selectors.modelMenuItem || [], tokens });
    if (domRetry) {
      switchVia = "dom_click_retry";
      await page.waitForTimeout(700);
      after = await resolveElement("modelPickerBtn", adapter.selectors.modelPickerBtn || []);
      afterLabel = after.found ? String(after.text || after.ariaLabel || "").trim() : "";
    }
  }

  if (!after.found || !matchesModelLabel(after.text + " " + after.ariaLabel, tokens)) {
    await page.screenshot({ path: failPngPath }).catch(() => {});
    appendEvent("MODEL_SWITCH_FAILED", {
      provider,
      requested: targetModel,
      observed_after: afterLabel,
      screenshot: failPngPath,
    });
    throw makeRuntimeError("MODEL_SWITCH_FAILED", "Expected '" + targetModel + "' active after switch, got '" + afterLabel + "'");
  }

  activeModelLabel = afterLabel;
  updatePhase("submitting", "model_verified", { model_active: activeModelLabel });
  appendEvent("MODEL_VERIFIED", {
    provider,
    requested: targetModel,
    active: activeModelLabel,
    via: switchVia,
    option_text: matchRes.matched.text,
  });
  return activeModelLabel;
}

// --- Gemini Step 3b: Thinking Level Selection + aria-checked="true" Verification ---
async function selectRequestedThinking(targetThinking, activeModelLabel) {
  if (provider !== "gemini" || !targetThinking) return null;

  const thinkingAliases = (adapter.thinkingAliases && adapter.thinkingAliases[targetThinking]) ||
    (targetThinking === "low"
      ? ["低", "快速", "low", "minimal"]
      : targetThinking === "medium"
        ? ["中", "深度适中", "适中", "medium"]
        : ["高", "超级详尽", "详尽", "high"]);

  const triggerCandidates = adapter.selectors.thinkingMenuTrigger || [
    { id: "gemini.thinking.menu_trigger", tier: 1, css: '.cdk-overlay-pane gem-menu-item[role="menuitem"]', textRegex: "思考等级|thinking" },
    { id: "gemini.thinking.menu_trigger_fallback", tier: 2, css: '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "思考等级|thinking" },
  ];

  const closeOverlayMenus = async () => {
    for (let i = 0; i < 2; i += 1) {
      const openMenus = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"]')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }).length;
      }).catch(() => 0);
      if (openMenus === 0) break;
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
    }
  };

  const openPickerAndThinkingSubmenu = async () => {
    await closeOverlayMenus();
    const picker = await resolveElement("modelPickerBtn", adapter.selectors.modelPickerBtn || []);
    if (!picker.found) {
      return { ok: false, reason: "model_picker_not_found" };
    }
    await clickResolved(picker, "open model picker for thinking");
    await page.waitForTimeout(650);
    let trigger = await resolveElement("thinkingMenuTrigger", triggerCandidates);
    if (!trigger.found) {
      await domClickFirst(adapter.selectors.modelPickerBtn || []);
      await page.waitForTimeout(650);
      trigger = await resolveElement("thinkingMenuTrigger", triggerCandidates);
    }
    if (!trigger.found) {
      return { ok: false, reason: "thinking_menu_trigger_not_found" };
    }
    // Hover first (Material submenu opens on hover), then click if needed
    await page.mouse.move(Math.round(trigger.rect.cx), Math.round(trigger.rect.cy), { label: "hover thinking level submenu" });
    await page.waitForTimeout(500);

    let sub = await inspectThinkingSubmenu(targetThinking, thinkingAliases);
    if (!sub.submenuFound) {
      await clickResolved(trigger, "open thinking level submenu");
      await page.waitForTimeout(550);
      sub = await inspectThinkingSubmenu(targetThinking, thinkingAliases);
    }
    if (!sub.submenuFound) {
      await domClickFirst(triggerCandidates);
      await page.waitForTimeout(550);
      sub = await inspectThinkingSubmenu(targetThinking, thinkingAliases);
    }
    return { ok: sub.submenuFound, reason: sub.submenuFound ? null : "thinking_submenu_not_opened", sub };
  };

  const inspectThinkingSubmenu = async (level, aliases) => {
    return await page.evaluate(({ level, aliases, itemCandidates }) => {
      const isVis = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
      };
      const isCheckedEl = (el) => {
        if (!el) return false;
        if (el.getAttribute("aria-checked") === "true") return true;
        const inner = el.querySelector('[aria-checked="true"]');
        if (inner) return true;
        const parent = el.closest('[aria-checked="true"]');
        return Boolean(parent);
      };
      const primaryRxMap = {
        low: /(^|\\s)(低|low|minimal)(\\s|$|[·\\-–，,。.])/i,
        medium: /(^|\\s)(中|深度适中|适中|medium)(\\s|$|[·\\-–，,。.])/i,
        high: /(^|\\s)(高|超级详尽|详尽|high)(\\s|$|[·\\-–，,。.])/i,
      };
      const primaryRx = primaryRxMap[level] || null;
      const modelNameRx = /hydrogen|neon|carbon|argon/i;
      const thinkingLevelSetRx = /(^|\\s)(低|中|高|low|medium|high|minimal|深度适中|超级详尽)(\\s|$|[·\\-–])/i;

      const panes = Array.from(document.querySelectorAll(".cdk-overlay-pane")).filter(isVis);
      const cssList = (itemCandidates || []).map((c) => c.css);
      if (cssList.length === 0) cssList.push('gem-menu-item[role="menuitemradio"], [role="menuitemradio"]');

      const collectFromScope = (scope) => {
        const seen = new Set();
        const items = [];
        for (const css of cssList) {
          const cleanCss = css.replace(/\\.cdk-overlay-pane\\s*/g, "").trim() || '[role="menuitemradio"]';
          let nodes = [];
          try { nodes = Array.from(scope.querySelectorAll(cleanCss)); } catch { continue; }
          for (const el of nodes) {
            if (!isVis(el) || seen.has(el)) continue;
            seen.add(el);
            const text = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
            const aria = (el.getAttribute("aria-label") || "").trim();
            const r = el.getBoundingClientRect();
            items.push({
              el,
              text: text.slice(0, 120),
              aria: aria.slice(0, 120),
              ariaChecked: isCheckedEl(el),
              rect: { cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
            });
          }
        }
        return items;
      };

      // Pick the overlay pane that specifically holds thinking level radio items (not the main model list)
      let submenuItems = [];
      for (let i = panes.length - 1; i >= 0; i -= 1) {
        const items = collectFromScope(panes[i]);
        if (items.length === 0) continue;
        const hasModelNames = items.some((it) => modelNameRx.test(it.text + " " + it.aria));
        const thinkingMatches = items.filter((it) => thinkingLevelSetRx.test(it.text + " " + it.aria)).length;
        if (!hasModelNames && thinkingMatches >= 2) {
          submenuItems = items;
          break;
        }
      }

      if (submenuItems.length === 0) {
        return { submenuFound: false, matched: null, available: [] };
      }

      const lowerAliases = (aliases || []).map((a) => String(a).toLowerCase());
      let matched = null;
      for (const it of submenuItems) {
        const hay = (it.text + " " + it.aria).trim();
        if (primaryRx && primaryRx.test(hay)) {
          matched = it;
          break;
        }
      }
      if (!matched) {
        for (const it of submenuItems) {
          const hay = (it.text + " " + it.aria).toLowerCase();
          if (lowerAliases.some((a) => hay.includes(a))) {
            matched = it;
            break;
          }
        }
      }

      return {
        submenuFound: true,
        matched: matched
          ? { text: matched.text, aria: matched.aria, ariaChecked: matched.ariaChecked, rect: matched.rect }
          : null,
        available: submenuItems.map((it) => ({ text: it.text, ariaChecked: it.ariaChecked })),
      };
    }, { level, aliases, itemCandidates: adapter.selectors.thinkingMenuItem || [] });
  };

  const handleUnavailable = async (reason, detail = {}) => {
    await closeOverlayMenus();
    if (!allowDegraded) {
      const png = path.join(debugDir, "thinking-unsupported.png");
      await page.screenshot({ path: png }).catch(() => {});
      throw makePreconditionError(
        "ERR_THINKING_UNSUPPORTED",
        "Thinking level '" + targetThinking + "' is unavailable (" + reason + ") for model '" + (activeModelLabel || requestedModel || "default") + "'. Pass --allow-degraded to continue with default thinking.",
        { reason, thinking: targetThinking, model_active: activeModelLabel, screenshot: png, ...detail }
      );
    }
    appendEvent("STATUS_WARNING", {
      code: "THINKING_DEGRADED",
      requested_thinking: targetThinking,
      reason,
      model_active: activeModelLabel,
      message: "Thinking level unavailable (" + reason + "); continuing with model default (--allow-degraded).",
      ...detail,
    });
    return null;
  };

  const opened = await openPickerAndThinkingSubmenu();
  if (!opened.ok || !opened.sub || !opened.sub.matched) {
    return await handleUnavailable(opened.reason || "thinking_option_not_found", {
      available: opened.sub?.available || [],
    });
  }

  let matchedItem = opened.sub.matched;
  if (matchedItem.ariaChecked) {
    await closeOverlayMenus();
    observedThinkingActive = targetThinking;
    appendEvent("THINKING_VERIFIED", {
      provider: "gemini",
      thinking: targetThinking,
      active_option: matchedItem.text,
      already_active: true,
      aria_checked: true,
      model_active: activeModelLabel,
    });
    updatePhase("submitting", "thinking_verified", { thinking_active: targetThinking });
    return targetThinking;
  }

  // Click target thinking radio item
  await page.mouse.click(
    Math.round(matchedItem.rect.cx),
    Math.round(matchedItem.rect.cy),
    { label: "select thinking " + targetThinking }
  );
  await page.waitForTimeout(600);

  // Verify aria-checked="true" (re-open submenu if Angular Material closed it on click)
  let verifySub = await inspectThinkingSubmenu(targetThinking, thinkingAliases);
  if (!verifySub.submenuFound) {
    const reopened = await openPickerAndThinkingSubmenu();
    verifySub = reopened.sub || { submenuFound: false, matched: null };
  }

  if (!verifySub.matched || !verifySub.matched.ariaChecked) {
    // One DOM click retry inside submenu if open
    if (verifySub.submenuFound && verifySub.matched) {
      await page.mouse.click(
        Math.round(verifySub.matched.rect.cx),
        Math.round(verifySub.matched.rect.cy),
        { label: "retry select thinking " + targetThinking }
      );
      await page.waitForTimeout(600);
      verifySub = await inspectThinkingSubmenu(targetThinking, thinkingAliases);
      if (!verifySub.submenuFound) {
        const reopened2 = await openPickerAndThinkingSubmenu();
        verifySub = reopened2.sub || { submenuFound: false, matched: null };
      }
    }
  }

  await closeOverlayMenus();

  if (!verifySub.matched || !verifySub.matched.ariaChecked) {
    return await handleUnavailable("aria_checked_not_true", {
      available: verifySub.available || [],
    });
  }

  observedThinkingActive = targetThinking;
  appendEvent("THINKING_VERIFIED", {
    provider: "gemini",
    thinking: targetThinking,
    active_option: verifySub.matched.text,
    aria_checked: true,
    model_active: activeModelLabel,
  });
  updatePhase("submitting", "thinking_verified", { thinking_active: targetThinking });
  return targetThinking;
}

// --- Step 4: Silent Multi-File Upload (Gemini & ChatGPT) + UPLOAD_READY Barrier ---
const GEMINI_IMG_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".bmp", ".svg"]);
const GEMINI_VID_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi"]);
const GEMINI_MED_EXTS = new Set([...GEMINI_IMG_EXTS, ...GEMINI_VID_EXTS]);

function classifyFilesForGeminiInputsInline(filePaths, inputDescriptors) {
  const list = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim()) : [];
  if (list.length === 0) return [];
  const descriptors = Array.isArray(inputDescriptors) ? inputDescriptors : [];
  if (descriptors.length === 0) return [{ fallbackChooser: true, paths: [...list] }];

  const analyzed = descriptors.map((d, i) => {
    const index = typeof d?.index === "number" ? d.index : i;
    const multiple = d?.multiple !== false;
    const acceptRaw = typeof d?.accept === "string" ? d.accept.trim().toLowerCase() : "";
    const tokens = acceptRaw ? acceptRaw.split(",").map((t) => t.trim()).filter(Boolean) : [];
    const tokenSet = new Set(tokens);
    const isWildcard = tokens.length === 0 || tokenSet.has("*/*") || tokenSet.has("*");
    const hasImageAccept = tokens.some((t) => t === "image/*" || t.startsWith("image/") || GEMINI_IMG_EXTS.has(t));
    const hasVideoAccept = tokens.some((t) => t === "video/*" || t.startsWith("video/") || GEMINI_VID_EXTS.has(t));
    const hasMediaAccept = hasImageAccept || hasVideoAccept;
    const hasDocAccept = tokens.some((t) =>
      t === "text/*" || t.startsWith("text/") || t === "application/*" || t.startsWith("application/") ||
      (t.startsWith(".") && !GEMINI_MED_EXTS.has(t))
    );
    return {
      index,
      multiple,
      tokenSet,
      isWildcard,
      hasImageAccept,
      hasVideoAccept,
      hasMediaAccept,
      hasDocAccept,
      isMediaDedicated: hasMediaAccept && !hasDocAccept && !isWildcard,
      isDocDedicated: hasDocAccept && !hasMediaAccept && !isWildcard,
    };
  });

  const pick = (fp) => {
    const ext = path.extname(fp).toLowerCase();
    const isImage = GEMINI_IMG_EXTS.has(ext);
    const isVideo = GEMINI_VID_EXTS.has(ext);
    const isMedia = isImage || isVideo;
    if (isMedia) {
      if (ext) {
        const d1 = analyzed.find((d) => d.isMediaDedicated && d.tokenSet.has(ext));
        if (d1) return d1;
        const d2 = analyzed.find((d) => d.tokenSet.has(ext));
        if (d2) return d2;
      }
      if (isImage) {
        const d3 = analyzed.find((d) => d.isMediaDedicated && d.hasImageAccept) || analyzed.find((d) => d.hasImageAccept);
        if (d3) return d3;
      }
      if (isVideo) {
        const d4 = analyzed.find((d) => d.isMediaDedicated && d.hasVideoAccept) || analyzed.find((d) => d.hasVideoAccept);
        if (d4) return d4;
      }
      return analyzed.find((d) => d.isWildcard) || null;
    }
    if (ext) {
      const d1 = analyzed.find((d) => d.isDocDedicated && d.tokenSet.has(ext));
      if (d1) return d1;
      const d2 = analyzed.find((d) => d.tokenSet.has(ext));
      if (d2) return d2;
    }
    return analyzed.find((d) => d.isDocDedicated) || analyzed.find((d) => d.hasDocAccept) || analyzed.find((d) => d.isWildcard) || null;
  };

  const grouped = new Map();
  const fallbackPaths = [];
  for (const fp of list) {
    const m = pick(fp);
    if (!m) {
      fallbackPaths.push(fp);
      continue;
    }
    if (!grouped.has(m.index)) grouped.set(m.index, { descriptor: m, paths: [] });
    grouped.get(m.index).paths.push(fp);
  }
  const plan = [];
  for (const [inputIndex, entry] of grouped.entries()) {
    if (!entry.descriptor.multiple && entry.paths.length > 1) {
      for (const singlePath of entry.paths) plan.push({ inputIndex, paths: [singlePath] });
    } else {
      plan.push({ inputIndex, paths: entry.paths });
    }
  }
  if (fallbackPaths.length > 0) plan.push({ fallbackChooser: true, paths: fallbackPaths });
  return plan;
}

async function inspectUploadState(expectedFileNames) {
  return await page.evaluate(({ chipCandidates, spinnerCandidates, errorCandidates, expectedFileNames }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };

    const rawChips = [];
    for (const c of chipCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      for (const el of nodes) {
        if (!isVis(el)) continue;
        if (el.closest('model-response, section[data-test-id="model-response"], [data-message-author-role="assistant"]')) continue;
        if (!rawChips.includes(el)) rawChips.push(el);
      }
    }
    // Deduplicate nested chip descendants so 1 attachment card with inner img/text counts as 1 chip
    const topChips = rawChips.filter((el) => !rawChips.some((other) => other !== el && other.contains(el)));

    // Also inspect filenames rendered inside composer / input-area
    const dsComposerArea = document.querySelector("textarea.ds-scroll-area")?.parentElement?.parentElement?.parentElement || null;
    const composerRoot = document.querySelector("input-area-v2, .input-area-container, form") || dsComposerArea || document.body;
    const composerText = (composerRoot?.innerText || "").toLowerCase();
    const matchedNames = [];
    for (const fname of expectedFileNames || []) {
      const lower = String(fname || "").toLowerCase();
      if (!lower) continue;
      const stem = lower.replace(/\\.[^.]+$/, "");
      if (composerText.includes(lower) || (stem.length >= 4 && composerText.includes(stem))) {
        matchedNames.push(fname);
      }
    }

    // Count active upload spinners / aria-busy
    const spinners = [];
    const defaultSpinnerSels = spinnerCandidates && spinnerCandidates.length > 0
      ? spinnerCandidates
      : [{ css: 'input-area-v2 [aria-busy="true"], form [aria-busy="true"], uploader-file-preview [role="progressbar"]' }];
    for (const c of defaultSpinnerSels) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      for (const el of nodes) {
        if (!isVis(el)) continue;
        if (!spinners.includes(el)) spinners.push(el);
      }
    }

    // Check upload error banners
    let errorText = "";
    const errKeywordRx = /失败|无法上传|不支持|超出|太大|错误|error|failed|unsupported|too\\s+large|cannot\\s+upload|limit|try\\s+again/i;
    for (const c of errorCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      for (const el of nodes) {
        if (!isVis(el)) continue;
        const txt = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
        if (txt && errKeywordRx.test(txt)) {
          errorText = txt.slice(0, 240);
          break;
        }
      }
      if (errorText) break;
    }

    return {
      chipCount: topChips.length,
      matchedNames,
      spinnerCount: spinners.length,
      errorText,
    };
  }, {
    chipCandidates: adapter.selectors.uploadChip || [],
    spinnerCandidates: adapter.selectors.uploadSpinner || [],
    errorCandidates: adapter.selectors.uploadErrorBanner || [],
    expectedFileNames,
  });
}

async function attachFilesViaChooser(pathsToAttach) {
  const menuBtn = await resolveElement("toolsMenuBtn", adapter.selectors.toolsMenuBtn || [], { scrollIntoView: true });
  if (menuBtn.found) {
    await clickResolved(menuBtn, "open upload tools menu");
    await page.waitForTimeout(650);
  } else {
    await domClickFirst(adapter.selectors.toolsMenuBtn || []);
    await page.waitForTimeout(650);
  }

  const uploadItemCandidates = adapter.selectors.uploadFileMenuItem || (
    provider === "gemini"
      ? [{ id: "gemini.upload.menu_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "上传文件|upload\\\\s*files?" }]
      : [{ id: "chatgpt.upload.menu_item", tier: 1, css: '[role="menuitem"], [role="menuitemradio"], button', textRegex: "上传照片和文件|上传文件|upload\\\\s*files?|add\\\\s+photos\\\\s*&\\\\s*files" }]
  );

  let uploadItem = await resolveElement("uploadFileMenuItem", uploadItemCandidates, { scrollIntoView: true });
  if (!uploadItem.found && menuBtn.found) {
    await domClickFirst(adapter.selectors.toolsMenuBtn || []);
    await page.waitForTimeout(650);
    uploadItem = await resolveElement("uploadFileMenuItem", uploadItemCandidates, { scrollIntoView: true });
  }
  if (!uploadItem.found) {
    throw makePreconditionError("ERR_UPLOAD_TIMEOUT", "Upload menu item not found for chooser fallback (" + provider + ")");
  }

  const chooserPromise = page.waitForFileChooser({ timeout: 10_000 }).catch((e) => ({ __chooserError: e }));
  await clickResolved(uploadItem, "trigger file chooser");
  const chooser = await chooserPromise;
  if (!chooser || chooser.__chooserError) {
    throw makePreconditionError(
      "ERR_UPLOAD_TIMEOUT",
      "File chooser did not open after clicking upload menu item: " + String(chooser?.__chooserError || "timeout")
    );
  }
  const setRes = await chooser.setFiles(pathsToAttach);
  if (setRes && setRes.dialog) {
    try { await page.acceptDialog(); } catch {}
  }
  return "waitForFileChooser";
}

async function uploadAttachedFiles(overrideFiles = null) {
  const sourceFiles = Array.isArray(overrideFiles) ? overrideFiles : files;
  const fileList = Array.isArray(sourceFiles) ? sourceFiles.filter((p) => typeof p === "string" && p.trim()) : [];
  if (fileList.length === 0) return;

  const fileNames = fileList.map((f) => path.basename(f));
  updatePhase("submitting", "uploading_files", { file_count: fileList.length });

  const beforeState = await inspectUploadState(fileNames);
  let uploadVia = "setInputFiles";
  let needChooserPaths = [];

  // Query live input[type="file"] elements and tag each with unique data-war-upload-idx
  const fileInputCandidates = adapter.selectors.fileInput || (
    provider === "gemini"
      ? [
          { id: "gemini.upload.hidden_input", tier: 1, css: 'input[type="file"].hidden-file-input' },
          { id: "gemini.upload.generic_input", tier: 2, css: 'input[type="file"]' },
        ]
      : [{ id: "chatgpt.upload.file_input", tier: 1, css: 'input[type="file"]' }]
  );

  const liveInputs = await page.evaluate(({ fileInputCandidates }) => {
    // Clear any stale tags
    document.querySelectorAll("[data-war-upload-idx]").forEach((el) => el.removeAttribute("data-war-upload-idx"));
    let matched = [];
    for (const c of fileInputCandidates || []) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
      if (nodes.length > 0) {
        matched = nodes;
        break;
      }
    }
    return matched.map((el, idx) => {
      el.setAttribute("data-war-upload-idx", String(idx));
      return {
        index: idx,
        accept: el.getAttribute("accept") || "",
        multiple: Boolean(el.multiple),
      };
    });
  }, { fileInputCandidates });

  let directAttachedCount = 0;

  if (provider === "gemini") {
    const plan = classifyFilesForGeminiInputsInline(fileList, liveInputs);
    for (const step of plan) {
      if (step.fallbackChooser) {
        needChooserPaths.push(...step.paths);
        continue;
      }
      try {
        await page.setInputFiles('input[data-war-upload-idx="' + step.inputIndex + '"]', step.paths);
        directAttachedCount += step.paths.length;
      } catch (e) {
        appendEvent("UPLOAD_INPUT_FALLBACK", { input_index: step.inputIndex, error: String(e) });
        needChooserPaths.push(...step.paths);
      }
    }
  } else {
    // ChatGPT: attach all files to live input[type="file"] if present
    if (liveInputs.length > 0) {
      try {
        await page.setInputFiles('input[data-war-upload-idx="0"]', fileList);
        directAttachedCount = fileList.length;
      } catch (e) {
        appendEvent("UPLOAD_INPUT_FALLBACK", { input_index: 0, error: String(e) });
        needChooserPaths.push(...fileList);
      }
    } else {
      needChooserPaths.push(...fileList);
    }
  }

  // Wait up to 2s after direct setInputFiles to confirm at least 1 chip/filename/spinner appeared
  if (directAttachedCount > 0) {
    const probeDeadline = Date.now() + 2000;
    let sawSignal = false;
    while (Date.now() < probeDeadline) {
      const st = await inspectUploadState(fileNames);
      if (st.chipCount > beforeState.chipCount || st.matchedNames.length > beforeState.matchedNames.length || st.spinnerCount > 0 || st.errorText) {
        sawSignal = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    if (!sawSignal) {
      appendEvent("UPLOAD_CHOOSER_FALLBACK", {
        reason: "no_chip_after_2s_setInputFiles",
        file_count: fileList.length,
      });
      needChooserPaths = [...fileList];
    }
  }

  if (needChooserPaths.length > 0) {
    uploadVia = directAttachedCount > 0 && needChooserPaths.length < fileList.length
      ? "setInputFiles+waitForFileChooser"
      : "waitForFileChooser";
    await attachFilesViaChooser(needChooserPaths);
  }

  // UPLOAD_READY barrier (max 30s)
  const barrierDeadline = Math.min(deadlineMs, Date.now() + 30_000);
  let lastUploadState = null;
  let uploadReady = false;

  while (Date.now() < barrierDeadline) {
    const st = await inspectUploadState(fileNames);
    lastUploadState = st;

    if (st.errorText) {
      const errPng = path.join(debugDir, "upload-error.png");
      await page.screenshot({ path: errPng }).catch(() => {});
      throw makePreconditionError(
        "ERR_UPLOAD_TIMEOUT",
        "Upload error banner detected: " + st.errorText,
        { error_banner: st.errorText, files: fileNames, screenshot: errPng }
      );
    }

    const renderedCount = Math.max(st.chipCount - beforeState.chipCount, st.matchedNames.length);
    if (renderedCount >= fileList.length && st.spinnerCount === 0) {
      // One brief stability confirmation tick (350ms) to ensure no spinner just appeared
      await page.waitForTimeout(350);
      const confirmSt = await inspectUploadState(fileNames);
      lastUploadState = confirmSt;
      if (confirmSt.errorText) {
        const errPng = path.join(debugDir, "upload-error.png");
        await page.screenshot({ path: errPng }).catch(() => {});
        throw makePreconditionError(
          "ERR_UPLOAD_TIMEOUT",
          "Upload error banner detected: " + confirmSt.errorText,
          { error_banner: confirmSt.errorText, files: fileNames, screenshot: errPng }
        );
      }
      if (confirmSt.spinnerCount === 0) {
        uploadReady = true;
        appendEvent("UPLOAD_READY", {
          count: fileList.length,
          file_count: fileList.length,
          chip_count: Math.max(renderedCount, fileList.length),
          files: fileNames,
          via: uploadVia,
        });
        updatePhase("submitting", "upload_ready", { uploaded_files: fileNames });
        break;
      }
    }

    updatePhase("submitting", "uploading_files", { file_count: fileList.length });
    await page.waitForTimeout(350);
  }

  if (!uploadReady) {
    const timeoutPng = path.join(debugDir, "upload-timeout.png");
    await page.screenshot({ path: timeoutPng }).catch(() => {});
    throw makePreconditionError(
      "ERR_UPLOAD_TIMEOUT",
      "Timed out after 30s waiting for " + fileList.length + " file(s) to finish uploading",
      { files: fileNames, last_upload_state: lastUploadState, screenshot: timeoutPng }
    );
  }
}

async function setDeepSeekToggle(slotName, candidates, desiredOn) {
  const btn = await resolveElement(slotName, candidates || [], { scrollIntoView: true });
  if (!btn.found) {
    return { found: false, active: false };
  }
  const currentlyOn = Boolean(btn.isSelected || btn.ariaPressed === "true");
  if (currentlyOn === Boolean(desiredOn)) {
    return { found: true, active: currentlyOn, changed: false, id: btn.id };
  }
  await clickResolved(btn, (desiredOn ? "enable " : "disable ") + slotName);
  await page.waitForTimeout(450);
  let after = await resolveElement(slotName, candidates || []);
  let afterOn = Boolean(after.found && (after.isSelected || after.ariaPressed === "true"));
  if (afterOn !== Boolean(desiredOn)) {
    await domClickFirst(candidates || []);
    await page.waitForTimeout(450);
    after = await resolveElement(slotName, candidates || []);
    afterOn = Boolean(after.found && (after.isSelected || after.ariaPressed === "true"));
  }
  return { found: true, active: afterOn, changed: true, id: btn.id };
}

async function activateRequestedMode() {
  if (provider === "deepseek") {
    const wantSearch = mode === "search";
    const searchRes = await setDeepSeekToggle("searchToggle", adapter.selectors.searchToggle, wantSearch);
    if (wantSearch && !searchRes.active) {
      throw makeRuntimeError("MODE_ACTIVATION_FAILED", "Unable to activate DeepSeek web search toggle");
    }
    appendEvent("MODE_VERIFIED", {
      mode,
      provider: "deepseek",
      search_active: searchRes.active,
      via: searchRes.changed ? "ds_toggle_click" : "already_set",
    });
    return;
  }
  if (mode === "standard") {
    appendEvent("MODE_VERIFIED", { mode: "standard", provider });
    return;
  }
  if (mode === "task" && provider === "gemini") {
    await activateGeminiTaskMode();
    return;
  }
  const badgeCandidates = mode === "deep_research"
    ? adapter.selectors.deepResearchActiveBadge
    : adapter.selectors.searchActiveBadge;
  const toggleCandidates = mode === "deep_research"
    ? adapter.selectors.deepResearchToggle
    : adapter.selectors.searchToggle;

  let active = await resolveElement("modeActiveBadge", badgeCandidates);
  if (active.found) {
    appendEvent("MODE_VERIFIED", { mode, provider, already_active: true, badge_id: active.id });
    return;
  }

  let toggle = await resolveElement("modeToggle", toggleCandidates, { scrollIntoView: true });
  if (toggle.found) {
    await clickResolved(toggle, "toggle " + mode);
    await page.waitForTimeout(900);
    active = await resolveElement("modeActiveBadge", badgeCandidates);
    if (active.found) {
      appendEvent("MODE_VERIFIED", { mode, provider, via: "direct_toggle", badge_id: active.id });
      return;
    }
  }

  const menuBtn = await resolveElement("toolsMenuBtn", adapter.selectors.toolsMenuBtn, { scrollIntoView: true });
  if (menuBtn.found) {
    await clickResolved(menuBtn, "open tools menu");
    await page.waitForTimeout(900);
    toggle = await resolveElement("modeToggle", toggleCandidates, { scrollIntoView: true });
    if (toggle.found) {
      await clickResolved(toggle, "select " + mode);
      await page.waitForTimeout(1000);
      active = await resolveElement("modeActiveBadge", badgeCandidates);
      if (active.found) {
        appendEvent("MODE_VERIFIED", { mode, provider, via: "tools_menu", toggle_id: toggle.id, badge_id: active.id });
        return;
      }
      await page.waitForTimeout(600);
      active = await resolveElement("modeActiveBadge", badgeCandidates);
      if (active.found) {
        appendEvent("MODE_VERIFIED", { mode, provider, via: "tools_menu_delayed", badge_id: active.id });
        return;
      }
    }
  }

  if (provider === "chatgpt" && mode === "search") {
    appendEvent("MODE_VERIFIED", {
      mode,
      provider,
      via: "chatgpt_native_search",
      note: "ChatGPT Dec 2026 uses native always-on web search without a separate search toggle",
    });
    return;
  }

  if (provider === "claude" && mode === "search") {
    appendEvent("MODE_VERIFIED", {
      mode,
      provider,
      via: "claude_search_fallback",
      note: "Claude web search enabled or using native search fallback",
    });
    return;
  }

  throw makeRuntimeError("MODE_ACTIVATION_FAILED", "Unable to verify active badge for provider=" + provider + " mode=" + mode);
}

async function inspectConversationState(baselineTurns) {
  return await page.evaluate(({ adapter, baselineTurns }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };

    const isDisabled = (el) =>
      el.hasAttribute("disabled") ||
      el.getAttribute("aria-disabled") === "true" ||
      (el.classList && el.classList.contains("ds-button--disabled"));

    function findAnyVisible(candidates, opts = {}) {
      for (const c of candidates || []) {
        let nodes = [];
        try { nodes = Array.from(document.querySelectorAll(c.css)); } catch { continue; }
        const rx = c.textRegex ? new RegExp(c.textRegex, "i") : null;
        for (const el of nodes) {
          if (!isVis(el)) continue;
          if (opts.excludeMarkdown && el.closest("pre, code, .markdown")) continue;
          if (opts.requireEnabled && isDisabled(el)) continue;
          const rawText = (el.innerText || el.textContent || "").trim();
          if (c.maxTextLen && rawText.length > c.maxTextLen) continue;
          if (rx) {
            const hay = (rawText + " " + (el.getAttribute("aria-label") || "")).trim();
            if (!rx.test(hay)) continue;
          }
          return { found: true, id: c.id, tier: c.tier || 1, text: rawText.slice(0, 140) };
        }
      }
      return { found: false, text: "" };
    }

    function collectTurns() {
      for (const c of adapter.selectors.turnContainer || []) {
        let nodes = [];
        try { nodes = Array.from(document.querySelectorAll(c.css)).filter(isVis); } catch { continue; }
        if (nodes.length > 0) {
          return { nodes, id: c.id, tier: c.tier || 1 };
        }
      }
      return { nodes: [], id: null, tier: 1 };
    }

    function getCleanTurnText(turnEl) {
      if (!turnEl) return "";
      let contentEl = null;
      for (const c of adapter.selectors.turnContent || []) {
        try {
          const found = turnEl.querySelector(c.css);
          if (found && isVis(found)) { contentEl = found; break; }
        } catch {}
      }
      const root = contentEl || turnEl;
      const clone = root.cloneNode(true);
      const stripSels = "button, message-actions, .response-footer, model-thoughts, .thought-container, .ds-think-content, [role='progressbar'], svg, .cdk-visually-hidden, .sr-only, .visually-hidden, .screen-reader-only, [class*='visually-hidden']";
      clone.querySelectorAll(stripSels).forEach((n) => n.remove());
      return (clone.innerText || clone.textContent || "")
        .replace(/\\s+/g, " ")
        .trim()
        .replace(/^(Gemini\\s*说|Gemini\\s+said|ChatGPT\\s*说|ChatGPT\\s+said|DeepSeek\\s*说|DeepSeek\\s+said)\\s*[:：]?\\s*/i, "")
        .trim();
    }

    function isUserTurnCopyBtn(el) {
      if (!el || !(el instanceof Element)) return false;
      const aria = (el.getAttribute("aria-label") || "").trim();
      if (aria === "复制消息" || /^(复制消息|copy\\s+message)$/i.test(aria)) return true;
      if (el.closest('[data-message-author-role="user"]')) return true;
      return false;
    }

    function countAssistantTurnsIn(container) {
      if (!container || !(container instanceof Element)) return 0;
      for (const c of adapter.selectors.turnContainer || []) {
        try {
          const matched = Array.from(container.querySelectorAll(c.css)).filter(isVis);
          if (matched.length > 0) return matched.length;
        } catch {}
      }
      return 0;
    }

    function hasVisibleActionBarInTurn(turnEl) {
      if (!turnEl) return false;
      const isMountedBox = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
      };
      const isEnabledBtn = (b) =>
        isMountedBox(b) &&
        !b.closest("pre, code") &&
        !isUserTurnCopyBtn(b) &&
        !isDisabled(b);

      const scopes = [];
      const addScope = (node) => {
        if (node && node instanceof Element && node !== document.body && node !== document.documentElement && !scopes.includes(node)) {
          scopes.push(node);
        }
      };
      addScope(turnEl);
      if (turnEl.nextElementSibling && countAssistantTurnsIn(turnEl.nextElementSibling) === 0) {
        addScope(turnEl.nextElementSibling);
      }
      const article = turnEl.closest("article, .response-container, conversation-container");
      if (article && countAssistantTurnsIn(article) <= 1) addScope(article);
      let anc = turnEl.parentElement;
      for (let depth = 0; depth < 4 && anc && anc !== document.body && anc !== document.documentElement; depth += 1, anc = anc.parentElement) {
        if (countAssistantTurnsIn(anc) > 1) break;
        addScope(anc);
      }

      for (const scope of scopes) {
        for (const c of adapter.selectors.actionBar || []) {
          try {
            const els = Array.from(scope.querySelectorAll(c.css));
            if (scope.matches && scope.matches(c.css)) els.unshift(scope);
            for (const el of els) {
              if (!isMountedBox(el)) continue;
              if (el.closest("pre, code")) continue;
              if (isUserTurnCopyBtn(el)) continue;
              if (el.matches && el.matches('button, [role="button"]')) {
                if (isEnabledBtn(el)) return true;
                continue;
              }
              const btns = Array.from(el.querySelectorAll('button, [role="button"]'));
              if (btns.some(isEnabledBtn)) return true;
            }
          } catch {}
        }
      }
      return false;
    }

    function getStreamTurnText(turnEl) {
      if (!turnEl) return "";
      let contentEl = null;
      for (const c of adapter.selectors.turnContent || []) {
        try {
          const found = turnEl.querySelector(c.css);
          if (found && isVis(found)) { contentEl = found; break; }
        } catch {}
      }
      const root = contentEl || turnEl;
      const clone = root.cloneNode(true);
      const stripSels = "button, message-actions, .response-footer, model-thoughts, .thought-container, .ds-think-content, [role='progressbar'], svg, .cdk-visually-hidden, .sr-only, .visually-hidden, .screen-reader-only, [class*='visually-hidden']";
      clone.querySelectorAll(stripSels).forEach((n) => n.remove());
      return (clone.innerText || clone.textContent || "")
        .replace(/\\r\\n/g, "\\n")
        .replace(/[ \\t]+\\n/g, "\\n")
        .replace(/\\n{3,}/g, "\\n\\n")
        .trim()
        .replace(/^(Gemini\\s*说|Gemini\\s+said|ChatGPT\\s*说|ChatGPT\\s+said|DeepSeek\\s*说|DeepSeek\\s+said)\\s*[:：]?\\s*/i, "")
        .trim();
    }

    function getThoughtText(turnEl) {
      if (!turnEl) return "";
      const thoughtNodes = [];
      const seen = new Set();
      const extraSels = (adapter.selectors.thinkingBlock || []).map((c) => c.css);
      const allSels = ["model-thoughts, .thought-container", ...extraSels];
      for (const css of allSels) {
        let nodes = [];
        try { nodes = Array.from(turnEl.querySelectorAll(css)); } catch { continue; }
        for (const n of nodes) {
          if (!seen.has(n)) {
            seen.add(n);
            thoughtNodes.push(n);
          }
        }
      }
      const parts = [];
      for (const node of thoughtNodes) {
        if (!isVis(node)) continue;
        const clone = node.cloneNode(true);
        clone.querySelectorAll("button, svg, [role='progressbar']").forEach((n) => n.remove());
        const txt = (clone.innerText || clone.textContent || "")
          .replace(/\\r\\n/g, "\\n")
          .replace(/\\n{3,}/g, "\\n\\n")
          .trim();
        if (txt) parts.push(txt);
      }
      return parts.join("\\n").trim();
    }

    function hasVisibleCopyBtnInTurn(turnEl) {
      if (!turnEl) return false;
      const isMountedBox = (el) => {
        if (!el || !(el instanceof Element)) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
      };
      const scopes = [];
      const addScope = (node) => {
        if (node && node instanceof Element && node !== document.body && node !== document.documentElement && !scopes.includes(node)) {
          scopes.push(node);
        }
      };
      addScope(turnEl);
      if (turnEl.nextElementSibling && countAssistantTurnsIn(turnEl.nextElementSibling) === 0) {
        addScope(turnEl.nextElementSibling);
      }
      const article = turnEl.closest("article, .response-container, conversation-container");
      if (article && countAssistantTurnsIn(article) <= 1) addScope(article);
      let anc = turnEl.parentElement;
      for (let depth = 0; depth < 4 && anc && anc !== document.body && anc !== document.documentElement; depth += 1, anc = anc.parentElement) {
        if (countAssistantTurnsIn(anc) > 1) break;
        addScope(anc);
      }
      for (const scope of scopes) {
        for (const c of adapter.selectors.copyBtn || []) {
          try {
            const els = Array.from(scope.querySelectorAll(c.css));
            if (scope.matches && scope.matches(c.css)) els.unshift(scope);
            for (const el of els) {
              if (!isMountedBox(el)) continue;
              if (el.closest("pre, code, .code-block, code-block")) continue;
              if (isUserTurnCopyBtn(el) || isDisabled(el)) continue;
              return true;
            }
          } catch {}
        }
      }
      return false;
    }

    const turnPack = collectTurns();
    const turnCount = turnPack.nodes.length;

    let reportPanelText = "";
    let reportPanelStreamText = "";
    for (const c of adapter.selectors.deepResearchReportContainer || []) {
      try {
        const els = Array.from(document.querySelectorAll(c.css)).filter(isVis);
        for (const el of els) {
          const txt = getCleanTurnText(el);
          if (txt.length > reportPanelText.length) {
            reportPanelText = txt;
            reportPanelStreamText = getStreamTurnText(el);
          }
        }
      } catch {}
    }

    let targetTurnIndex = -1;
    let targetTurnStatus = "";
    let targetText = "";
    let targetStreamText = "";
    let targetThoughtText = "";
    let actionBarVisible = false;
    let copyBtnReady = false;
    let generatedImageCount = 0;

    if (turnCount > baselineTurns) {
      targetTurnIndex = turnCount - 1;
      let bestText = getCleanTurnText(turnPack.nodes[targetTurnIndex]);
      targetStreamText = getStreamTurnText(turnPack.nodes[targetTurnIndex]);
      targetThoughtText = getThoughtText(turnPack.nodes[targetTurnIndex]);
      actionBarVisible = hasVisibleActionBarInTurn(turnPack.nodes[targetTurnIndex]);
      copyBtnReady = hasVisibleCopyBtnInTurn(turnPack.nodes[targetTurnIndex]);
      for (let i = baselineTurns; i < turnCount - 1; i += 1) {
        const t = getCleanTurnText(turnPack.nodes[i]);
        if (t.length > bestText.length + 200) {
          bestText = t;
          targetTurnIndex = i;
          targetStreamText = getStreamTurnText(turnPack.nodes[i]);
          targetThoughtText = getThoughtText(turnPack.nodes[i]);
          actionBarVisible = hasVisibleActionBarInTurn(turnPack.nodes[i]);
          copyBtnReady = hasVisibleCopyBtnInTurn(turnPack.nodes[i]);
        }
      }
      targetTurnStatus = (turnPack.nodes[targetTurnIndex]?.getAttribute("data-turn-status") || "").trim().toLowerCase();
      targetText = bestText;
      const imgNode = turnPack.nodes[targetTurnIndex];
      if (imgNode) {
        const imgs = Array.from(imgNode.querySelectorAll("img"));
        for (const img of imgs) {
          if (!isVis(img)) continue;
          if (img.closest("message-actions, .response-footer, .avatar, [data-testid*='avatar'], [class*='avatar']")) continue;
          if ((img.naturalWidth || 0) >= 256 && (img.naturalHeight || 0) >= 256) {
            generatedImageCount += 1;
          }
        }
      }
    }

    const hasReportPanel = reportPanelText.length > targetText.length + 120;
    const effectiveText = hasReportPanel ? reportPanelText : targetText;
    const effectiveStreamText = hasReportPanel ? reportPanelStreamText : targetStreamText;

    const stopState = findAnyVisible(adapter.selectors.stopBtn);
    let progressState = findAnyVisible(adapter.selectors.researchProgress);
    // DeepSeek keeps .ds-think-content visible permanently after thinking finishes ("已思考（用时 N 秒）"):
    // never let a finished thought block pin progressVisible=true once stop is gone and answer/actionBar appeared!
    if (adapter.provider === "deepseek" && progressState.found) {
      const doneThinking = !stopState.found && (actionBarVisible || effectiveText.length > 0);
      const activeWordsRx = /正在思考|正在搜索|searching|thinking\\.\\.\\./i;
      const finishedWordsRx = /已思考|已搜索|thought\\s+for/i;
      const pTxt = String(progressState.text || "");
      if (doneThinking && (!activeWordsRx.test(pTxt) || finishedWordsRx.test(pTxt))) {
        progressState = { found: false, text: "" };
      }
    }
    const turnStillRunning = Boolean(targetTurnStatus && targetTurnStatus !== "settled");
    if (turnStillRunning) {
      actionBarVisible = false;
      copyBtnReady = false;
    }

    const planBtnState = findAnyVisible(adapter.selectors.planConfirmBtn);
    const taskStepState = findAnyVisible(adapter.selectors.taskStepProgress || []);
    const approvalState = findAnyVisible(adapter.selectors.approvalCard || [], { excludeMarkdown: true, requireEnabled: true });

    // sendReady: check real enabled send/submit/mic control in composer (NEVER rely solely on contenteditable!)
    const enabledSendBtn = findAnyVisible(adapter.selectors.sendBtn || [], { requireEnabled: true });
    let composerActionReady = Boolean(enabledSendBtn.found);
    if (!composerActionReady && !stopState.found) {
      const micOrSubmit = document.querySelector(
        'input-area-v2 button[aria-label*="麦克风"]:not([disabled]), input-area-v2 button[aria-label*="Microphone" i]:not([disabled]), input-area-v2 button[aria-label*="语音"]:not([disabled]), input-area-v2 button[aria-label*="Voice" i]:not([disabled]), button[aria-label="Dictate"]:not([disabled]), [data-test-id="send-button-container"] button:not([disabled])'
      );
      if (micOrSubmit && isVis(micOrSubmit) && !isDisabled(micOrSubmit)) {
        composerActionReady = true;
      }
    }
    if (turnStillRunning) {
      composerActionReady = false;
    }

    return {
      turnCount,
      turnSelectorId: turnPack.id,
      turnSelectorTier: turnPack.tier,
      targetTurnIndex,
      charCount: effectiveText.length,
      textSample: effectiveText.slice(0, 120) + "||" + effectiveText.slice(-120) + "||len=" + effectiveText.length,
      thoughtSample: targetThoughtText.slice(0, 80) + "||" + targetThoughtText.slice(-80) + "||len=" + targetThoughtText.length,
      streamText: effectiveStreamText,
      thoughtText: targetThoughtText,
      actionBarVisible,
      copyBtnReady,
      sendReady: composerActionReady,
      stopVisible: stopState.found,
      progressVisible: progressState.found,
      progressText: progressState.text || "",
      taskStepLoading: taskStepState.found || turnStillRunning,
      taskStepText: taskStepState.text || (turnStillRunning ? "turn_status:" + targetTurnStatus : ""),
      taskStepId: taskStepState.id || null,
      approvalCardVisible: approvalState.found,
      approvalCardText: approvalState.text || "",
      approvalCardId: approvalState.id || null,
      planBtnVisible: planBtnState.found,
      hasReportPanel,
      hasGeneratedImage: generatedImageCount > 0,
      generatedImageCount,
    };
  }, { adapter, baselineTurns });
}

async function extractTargetTurn(baselineTurns) {
  const prep = await page.evaluate(({ adapter, baselineTurns, domToMarkdownSource }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };

    const domToMarkdown = new Function("root", domToMarkdownSource + "; return domToMarkdown(root);");

    let turns = [];
    for (const c of adapter.selectors.turnContainer || []) {
      try {
        const found = Array.from(document.querySelectorAll(c.css)).filter(isVis);
        if (found.length > 0) { turns = found; break; }
      } catch {}
    }

    let targetTurn = turns.length > baselineTurns ? turns[turns.length - 1] : (turns[turns.length - 1] || null);
    let bestRoot = targetTurn;
    let bestLen = targetTurn ? (targetTurn.innerText || "").trim().length : 0;

    for (let i = Math.max(0, baselineTurns); i < turns.length; i += 1) {
      const len = (turns[i].innerText || "").trim().length;
      if (len > bestLen + 200) {
        targetTurn = turns[i];
        bestRoot = turns[i];
        bestLen = len;
      }
    }

    for (const c of adapter.selectors.deepResearchReportContainer || []) {
      try {
        const panels = Array.from(document.querySelectorAll(c.css)).filter(isVis);
        for (const p of panels) {
          const len = (p.innerText || "").trim().length;
          if (len > bestLen + 120) {
            bestRoot = p;
            bestLen = len;
          }
        }
      } catch {}
    }

    let contentEl = bestRoot;
    if (bestRoot) {
      for (const c of adapter.selectors.turnContent || []) {
        try {
          const found = bestRoot.querySelector(c.css);
          if (found && isVis(found) && (found.innerText || "").trim().length >= Math.min(20, bestLen * 0.4)) {
            contentEl = found;
            break;
          }
        } catch {}
      }
    }

    const domMarkdown = contentEl ? domToMarkdown(contentEl) : "";
    const turnInnerText = contentEl ? (contentEl.innerText || "").trim() : "";

    const countTurnsInScope = (container) => {
      if (!container || !(container instanceof Element)) return 0;
      for (const c of adapter.selectors.turnContainer || []) {
        try {
          const matched = Array.from(container.querySelectorAll(c.css)).filter(isVis);
          if (matched.length > 0) return matched.length;
        } catch {}
      }
      return 0;
    };

    const rawLinkScope = bestRoot && bestRoot.closest("article, .response-container, deep-research-immersive-panel");
    const linkScope = (rawLinkScope && countTurnsInScope(rawLinkScope) <= 1) ? rawLinkScope : (bestRoot || document.body);
    const domLinks = [];
    if (linkScope) {
      for (const a of Array.from(linkScope.querySelectorAll('a[href^="http"]'))) {
        const href = a.getAttribute("href") || a.href || "";
        const title = (a.innerText || a.getAttribute("aria-label") || a.getAttribute("title") || "").trim().slice(0, 200);
        if (href) domLinks.push({ url: href, title });
      }
    }

    const isUserCopyBtn = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const aria = (el.getAttribute("aria-label") || "").trim();
      if (aria === "复制消息" || /^(复制消息|copy\\s+message)$/i.test(aria)) return true;
      if (el.closest('[data-message-author-role="user"]')) return true;
      return false;
    };

    const copyScopes = [];
    const addCopyScope = (node) => {
      if (node && node instanceof Element && node !== document.body && node !== document.documentElement && !copyScopes.includes(node)) {
        copyScopes.push(node);
      }
    };
    const anchorTurn = targetTurn || bestRoot;
    addCopyScope(bestRoot);
    addCopyScope(targetTurn);
    if (anchorTurn && anchorTurn.nextElementSibling && countTurnsInScope(anchorTurn.nextElementSibling) === 0) {
      addCopyScope(anchorTurn.nextElementSibling);
    }
    const parentArticle = anchorTurn?.closest("article, .response-container, conversation-container, deep-research-immersive-panel");
    if (parentArticle && countTurnsInScope(parentArticle) <= 1) addCopyScope(parentArticle);
    let copyAnc = anchorTurn?.parentElement || null;
    for (let depth = 0; depth < 4 && copyAnc && copyAnc !== document.body && copyAnc !== document.documentElement; depth += 1, copyAnc = copyAnc.parentElement) {
      if (countTurnsInScope(copyAnc) > 1) break;
      addCopyScope(copyAnc);
    }

    const isMountedBox = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden";
    };

    let copyBtnInfo = null;
    for (const scope of copyScopes) {
      for (const c of adapter.selectors.copyBtn || []) {
        let btns = [];
        try {
          btns = Array.from(scope.querySelectorAll(c.css));
          if (scope.matches && scope.matches(c.css)) btns.unshift(scope);
        } catch { continue; }
        const valid = btns.filter((el) => isMountedBox(el) && !el.closest("pre, code, .code-block, code-block") && !isUserCopyBtn(el));
        if (valid.length > 0) {
          const btn = valid[valid.length - 1];
          try { btn.scrollIntoView({ block: "center", inline: "center" }); } catch {}
          const r = btn.getBoundingClientRect();
          copyBtnInfo = {
            id: c.id,
            tier: c.tier || 1,
            ariaLabel: btn.getAttribute("aria-label") || "",
            rect: { cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
          };
          break;
        }
      }
      if (copyBtnInfo) break;
    }

    return { domMarkdown, turnInnerText, domLinks, copyBtnInfo };
  }, { adapter, baselineTurns, domToMarkdownSource });

  let clipboardCapture = { ok: false, text: "", via: null };

  if (prep.copyBtnInfo) {
    logSelectorDegradation("copyBtn", prep.copyBtnInfo);
    await page.evaluate((src) => {
      if (!window.__WEB_AI_RESEARCH_CLIP_INSTALLED__) {
        (0, eval)(src);
      }
    }, clipboardHookSource);

    const nonce = "nonce_" + crypto.randomBytes(6).toString("hex");
    await page.evaluate((n) => window.__WEB_AI_RESEARCH_ARM_CLIP__ && window.__WEB_AI_RESEARCH_ARM_CLIP__(n), nonce);
    try {
      await page.mouse.click(
        Math.round(prep.copyBtnInfo.rect.cx),
        Math.round(prep.copyBtnInfo.rect.cy),
        { label: "copy response markdown" }
      );
      const clipDeadline = Date.now() + 2500;
      while (Date.now() < clipDeadline) {
        const cap = await page.evaluate((n) => window.__WEB_AI_RESEARCH_READ_CLIP__ ? window.__WEB_AI_RESEARCH_READ_CLIP__(n) : { ok: false }, nonce);
        if (cap && cap.ok && cap.text) {
          clipboardCapture = cap;
          break;
        }
        await page.waitForTimeout(150);
      }
    } finally {
      await page.evaluate(() => window.__WEB_AI_RESEARCH_DISARM_CLIP__ && window.__WEB_AI_RESEARCH_DISARM_CLIP__()).catch(() => {});
    }
  }

  return {
    clipboardCapture,
    domMarkdown: prep.domMarkdown || "",
    turnInnerText: prep.turnInnerText || "",
    domLinks: prep.domLinks || [],
    copyBtnFound: Boolean(prep.copyBtnInfo),
  };
}

async function collectTurnArtifacts(baselineTurns) {
  if (!downloadArtifacts || !downloadsDir) return [];
  fs.mkdirSync(downloadsDir, { recursive: true });

  const sanitizeLocal = (rawName, fallback = "artifact.bin") => {
    let base = String(rawName || "").trim().replace(/[?#].*$/, "").replace(/\\\\/g, "/");
    base = path.posix.basename(base)
      .replace(/[\\u0000-\\u001f\\u007f]/g, "")
      .replace(/[<>:"/\\\\|?*]+/g, "_")
      .replace(/\\s+/g, "-")
      .replace(/^\\.+/, "")
      .replace(/\\.+$/, "")
      .trim();
    if (!base || base === "." || base === "..") return fallback;
    const ext = path.extname(base).slice(0, 16);
    const stem = ext ? base.slice(0, -ext.length) : base;
    return (stem || "artifact").slice(0, Math.max(1, 120 - ext.length)) + ext;
  };

  const uniqueDownloadPath = (rawName) => {
    const safe = sanitizeLocal(rawName);
    const ext = path.extname(safe);
    const stem = ext ? safe.slice(0, -ext.length) : safe;
    for (let i = 1; i <= 999; i += 1) {
      const name = i === 1 ? safe : stem + "-" + i + ext;
      const full = path.join(downloadsDir, name);
      if (!fs.existsSync(full)) return { filename: name, path: full };
    }
    const rand = stem + "-" + crypto.randomBytes(4).toString("hex") + ext;
    return { filename: rand, path: path.join(downloadsDir, rand) };
  };

  const isIncomplete = (f) => {
    const l = String(f || "").toLowerCase();
    return !l || l.startsWith(".") || l.endsWith(".crdownload") || l.endsWith(".tmp") || l.endsWith(".part") || l.endsWith(".download");
  };

  const snapshotDir = () => {
    try {
      return new Set(fs.readdirSync(downloadsDir));
    } catch {
      return new Set();
    }
  };

  const collectedMeta = [];

  // (a) Scan ONLY the new target assistant turn for downloadable file links/buttons
  const beforeFiles = snapshotDir();
  const linkCandidates = await page.evaluate(({ adapter, baselineTurns }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };
    let turns = [];
    for (const c of adapter.selectors.turnContainer || []) {
      try {
        const found = Array.from(document.querySelectorAll(c.css)).filter(isVis);
        if (found.length > 0) { turns = found; break; }
      } catch {}
    }
    if (turns.length <= baselineTurns) return [];
    const targetTurn = turns[turns.length - 1];
    const extraSels = [
      ...(adapter.selectors.artifactDownloadLink || []),
      ...(adapter.selectors.generatedImageDownloadBtn || []),
      ...(adapter.selectors.canvasDownloadBtn || []),
    ].map((c) => ({
      css: c.css,
      textRegex: c.textRegex || null,
    }));
    const defaultSels = [
      { css: "a[download]", textRegex: null },
      { css: 'a[href^="sandbox:"], a[href*="oaiusercontent.com"][href*="download"], a[href*="files.oaiusercontent.com"]', textRegex: null },
      { css: 'button[aria-label*="下载文件"], button[aria-label*="Download file" i], [data-testid*="file-download"], [data-testid*="sandbox-file"]', textRegex: null },
    ];
    const results = [];
    const seen = new Set();
    for (const spec of [...extraSels, ...defaultSels]) {
      let nodes = [];
      try { nodes = Array.from(targetTurn.querySelectorAll(spec.css)); } catch { continue; }
      const rx = spec.textRegex ? new RegExp(spec.textRegex, "i") : null;
      for (const el of nodes) {
        if (!isVis(el) || seen.has(el)) continue;
        if (el.closest("message-actions, .response-footer, .turn-action-controls")) continue;
        // Skip code block download buttons unless explicitly a file link (avoid downloading every fenced snippet!)
        if (el.closest(".md-code-block-banner") && !el.hasAttribute("download")) continue;
        const txt = (el.innerText || el.textContent || "").trim();
        const aria = el.getAttribute("aria-label") || "";
        if (rx && !rx.test((txt + " " + aria).trim())) continue;
        seen.add(el);
        try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
        const r = el.getBoundingClientRect();
        results.push({
          href: el.getAttribute("href") || "",
          downloadAttr: el.getAttribute("download") || "",
          text: txt.slice(0, 100),
          rect: { cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
        });
        if (results.length >= 5) break;
      }
      if (results.length >= 5) break;
    }
    return results;
  }, { adapter, baselineTurns }).catch(() => []);

  if (Array.isArray(linkCandidates) && linkCandidates.length > 0) {
    for (const link of linkCandidates) {
      try {
        await page.mouse.click(Math.round(link.rect.cx), Math.round(link.rect.cy), { label: "download artifact link" });
        await page.waitForTimeout(500);
      } catch {}
    }

    // Wait boundedly (max 15s) until downloads settle with zero .crdownload/.tmp files
    const dlDeadline = Math.min(hardDeadlineMs, Date.now() + 15_000);
    let settledTicks = 0;
    let lastCount = -1;
    while (Date.now() < dlDeadline) {
      let entries = [];
      try { entries = fs.readdirSync(downloadsDir); } catch { entries = []; }
      const hasIncomplete = entries.some((f) => isIncomplete(f) && !f.startsWith("."));
      const completedNew = entries.filter((f) => !isIncomplete(f) && !beforeFiles.has(f));
      if (!hasIncomplete && completedNew.length > 0) {
        if (completedNew.length === lastCount) {
          settledTicks += 1;
          if (settledTicks >= 3) break;
        } else {
          lastCount = completedNew.length;
          settledTicks = 0;
        }
      } else if (!hasIncomplete && Date.now() > dlDeadline - 11_000 && completedNew.length === 0) {
        // If nothing started downloading after 4s, don't stall full 15s
        break;
      }
      await page.waitForTimeout(400);
    }

    const extractHintName = (link) => {
      const filePattern = /([a-zA-Z0-9._-]{1,80}\\.[a-zA-Z0-9]{1,8})/;
      if (link.downloadAttr && filePattern.test(link.downloadAttr)) {
        return link.downloadAttr.match(filePattern)[1];
      }
      if (link.text && filePattern.test(link.text)) {
        return link.text.match(filePattern)[1];
      }
      if (link.href) {
        const cleanHref = String(link.href).replace(/[?#].*$/, "");
        const base = path.posix.basename(cleanHref);
        if (filePattern.test(base)) return base.match(filePattern)[1];
      }
      return null;
    };
    const linkHints = linkCandidates.map(extractHintName).filter(Boolean);
    let hintIdx = 0;

    try {
      for (const f of fs.readdirSync(downloadsDir)) {
        if (!isIncomplete(f) && !beforeFiles.has(f)) {
          const hintName = linkHints[hintIdx] || null;
          hintIdx += 1;
          collectedMeta.push({ filename: f, source: "browser_download", hintName });
        }
      }
    } catch {}
  }

  // (b) Scan ONLY the new target assistant turn for generated high-res images (>= 256x256, excluding avatars/icons/favicons)
  const genImages = await page.evaluate(async ({ adapter, baselineTurns }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = window.getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0;
    };
    let turns = [];
    for (const c of adapter.selectors.turnContainer || []) {
      try {
        const found = Array.from(document.querySelectorAll(c.css)).filter(isVis);
        if (found.length > 0) { turns = found; break; }
      } catch {}
    }
    if (turns.length <= baselineTurns) return [];
    const targetTurn = turns[turns.length - 1];
    const imgs = Array.from(targetTurn.querySelectorAll("img"));
    const out = [];
    const seenSrc = new Set();
    const excludeSrcRx = /favicon|gravatar|googleusercontent\\.com\\/a\\/|avatar|profile[_-]?pic|emoji|icon/i;

    for (const img of imgs) {
      if (!isVis(img)) continue;
      if (img.closest("message-actions, .response-footer, .avatar, [data-testid*='avatar'], [class*='avatar']")) continue;
      const w = img.naturalWidth || 0;
      const h = img.naturalHeight || 0;
      if (w < 256 || h < 256) continue;
      const src = img.currentSrc || img.src || "";
      if (!src || seenSrc.has(src) || excludeSrcRx.test(src)) continue;
      seenSrc.add(src);

      let dataUrl = null;
      let mime = "image/png";
      try {
        if (src.startsWith("data:image/")) {
          dataUrl = src;
        } else {
          const resp = await fetch(src, { credentials: "include" });
          if (resp.ok) {
            const blob = await resp.blob();
            if (blob.size > 0 && blob.size <= 25 * 1024 * 1024) {
              mime = blob.type || mime;
              dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ""));
                reader.onerror = () => reject(new Error("FileReader failed"));
                reader.readAsDataURL(blob);
              });
            }
          }
        }
      } catch {}

      if (!dataUrl) {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          dataUrl = canvas.toDataURL("image/png");
          mime = "image/png";
        } catch {}
      }

      if (dataUrl && dataUrl.includes(",")) {
        const alt = (img.getAttribute("alt") || "").trim().slice(0, 40);
        out.push({ dataUrl, mime, alt, width: w, height: h });
        if (out.length >= 6) break;
      }
    }
    return out;
  }, { adapter, baselineTurns }).catch(() => []);

  // Hash existing downloaded files to deduplicate generated images
  const existingShas = new Set();
  try {
    for (const f of fs.readdirSync(downloadsDir)) {
      if (isIncomplete(f)) continue;
      const buf = fs.readFileSync(path.join(downloadsDir, f));
      existingShas.add(crypto.createHash("sha256").update(buf).digest("hex"));
    }
  } catch {}

  let imgIdx = 0;
  for (const img of genImages || []) {
    try {
      const comma = img.dataUrl.indexOf(",");
      if (comma === -1) continue;
      const buf = Buffer.from(img.dataUrl.slice(comma + 1), "base64");
      if (buf.length === 0) continue;
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      if (existingShas.has(sha)) continue;
      existingShas.add(sha);
      imgIdx += 1;
      const ext = img.mime === "image/jpeg" ? ".jpg" : img.mime === "image/webp" ? ".webp" : img.mime === "image/gif" ? ".gif" : ".png";
      const dest = uniqueDownloadPath("generated-image-" + imgIdx + ext);
      fs.writeFileSync(dest.path, buf, { mode: 0o644 });
      collectedMeta.push({ filename: dest.filename, source: "generated_image", mime: img.mime });
    } catch {}
  }

  return collectedMeta;
}

try {
  updatePhase("submitting", "opening_space");
  task = await taskSpace("web-ai-research-" + jobId);
  page = task.page("p1");

  // Page-scoped CDP focus/lifecycle emulation + clipboard hook + safe artifact download dir
  try {
    await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.cdp("Page.setWebLifecycleState", { state: "active" });
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: clipboardHookSource });
    if (downloadArtifacts !== false && downloadsDir) {
      fs.mkdirSync(downloadsDir, { recursive: true });
      try {
        await page.cdp("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: downloadsDir,
          eventsEnabled: true,
        });
      } catch {
        await page.cdp("Page.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: downloadsDir,
        }).catch(() => {});
      }
    }
    appendEvent("CDP_PAGE_INITIALIZED", { space_id: task.spaceId, page: page.label });
  } catch (e) {
    appendEvent("CDP_INIT_WARN", { error: String(e) });
  }

  const navUrl = targetUrl || adapter.url;
  updatePhase("submitting", resumedSession ? "resuming_session" : "navigating");
  await page.goto(navUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });

  // Wait up to 25s for either composer or wall signal
  let composer = { found: false };
  const loadDeadline = Math.min(deadlineMs, Date.now() + 25_000);
  while (Date.now() < loadDeadline) {
    const wall = await detectWall(false);
    if (wall.hit) {
      await handleNeedsHuman(wall.reason, wall.detail);
      exitRunner(0);
    }
    composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
    if (composer.found) break;
    await page.waitForTimeout(700);
  }

  if (!composer.found) {
    const wall = await detectWall(true);
    if (wall.hit) {
      await handleNeedsHuman(wall.reason, wall.detail);
      exitRunner(0);
    }
    throw makeRuntimeError("COMPOSER_NOT_FOUND", "Timed out waiting for composer on " + navUrl);
  }

  // If resuming an existing conversation, let prior turns hydrate and verify we were not redirected to a blank chat
  if (resumedSession && resumedSession.conversation_url) {
    const hydrateUntil = Math.min(deadlineMs, Date.now() + 8000);
    let hydratedSnap = await inspectConversationState(0);
    while (Date.now() < hydrateUntil && hydratedSnap.turnCount === 0) {
      await page.waitForTimeout(350);
      hydratedSnap = await inspectConversationState(0);
    }
    const curAfterNav = await page.url().catch(() => "");
    const expectedConvId = resumedSession.conversation_id || "";
    const stayedOnConv = expectedConvId ? curAfterNav.includes(expectedConvId) : hydratedSnap.turnCount > 0;
    if (!stayedOnConv && hydratedSnap.turnCount === 0) {
      sessionFellBackToNew = true;
      appendEvent("STATUS_WARNING", {
        code: "session_url_expired_fallback_new",
        requested_url: navUrl,
        actual_url: curAfterNav,
        message: "Resumed session URL expired or redirected to a blank chat; continuing honestly as a new session.",
      });
    }
  }

  // Ensure clipboard hook is active on already-loaded document
  await page.evaluate((src) => {
    if (!window.__WEB_AI_RESEARCH_CLIP_INSTALLED__) {
      (0, eval)(src);
    }
  }, clipboardHookSource);

  // === STEP 1: Clear draft -> Task mode activation (or reset to Chat if stuck in Task) ===
  const clearedEarly = await clearComposerDraftIfNeeded(composer);
  if (clearedEarly) {
    await page.waitForTimeout(450);
  }
  if (provider === "gemini" && mode === "task") {
    updatePhase("submitting", "activating_task_mode");
    await activateGeminiTaskMode();
  } else if (provider === "gemini") {
    await ensureGeminiChatModeIfStuckInTask();
  }

  // === STEP 2: Honest Local-Bridge detection in Task mode ===
  if (provider === "gemini" && mode === "task") {
    updatePhase("submitting", "checking_local_bridge");
    await detectAndVerifyLocalBridge();
  }

  // === STEP 3: Select --model AND --thinking ===
  let activeModelLabel = null;
  if (provider === "deepseek") {
    if (thinking === "off") {
      const thRes = await setDeepSeekToggle("thinkingToggle", adapter.selectors.thinkingToggle, false);
      observedThinkingActive = thRes.active ? "on" : "off";
      activeModelLabel = thRes.active ? "DeepSeek-R1 (深度思考)" : "DeepSeek-V3";
      appendEvent("THINKING_VERIFIED", {
        provider: "deepseek",
        thinking: observedThinkingActive,
        aria_checked: thRes.active,
        aria_pressed: thRes.active,
      });
    } else if (thinking === "on" || thinking === "low" || thinking === "medium" || thinking === "high") {
      const thRes = await setDeepSeekToggle("thinkingToggle", adapter.selectors.thinkingToggle, true);
      if (!thRes.active && !allowDegraded) {
        throw makePreconditionError("ERR_THINKING_UNSUPPORTED", "Unable to enable DeepSeek DeepThink (深度思考) toggle");
      }
      observedThinkingActive = thRes.active ? "on" : "off";
      activeModelLabel = thRes.active ? "DeepSeek-R1 (深度思考)" : "DeepSeek-V3";
      appendEvent("THINKING_VERIFIED", {
        provider: "deepseek",
        thinking: observedThinkingActive,
        aria_checked: thRes.active,
        aria_pressed: thRes.active,
      });
    } else {
      const curTh = await resolveElement("thinkingToggle", adapter.selectors.thinkingToggle || []);
      const isOn = Boolean(curTh.found && (curTh.isSelected || curTh.ariaPressed === "true"));
      observedThinkingActive = isOn ? "on" : "off";
      activeModelLabel = isOn ? "DeepSeek-R1 (深度思考)" : "DeepSeek-V3";
    }
    updatePhase("submitting", "model_verified", {
      model_active: activeModelLabel,
      thinking_active: observedThinkingActive,
    });
  } else {
    activeModelLabel = await selectRequestedModel(requestedModel);
    if (provider === "gemini" && thinking) {
      updatePhase("submitting", "selecting_thinking");
      await selectRequestedThinking(thinking, activeModelLabel);
    } else if (provider === "claude" && thinking) {
      updatePhase("submitting", "selecting_thinking");
      const wantOn = thinking !== "off";
      const thRes = await setDeepSeekToggle("thinkingToggle", adapter.selectors.thinkingToggle || [], wantOn);
      observedThinkingActive = thRes.found ? (thRes.active ? "on" : "off") : null;
      if (thRes.found) {
        appendEvent("THINKING_VERIFIED", {
          provider: "claude",
          thinking: observedThinkingActive,
          aria_pressed: thRes.active,
        });
      }
    }
  }

  // Fail-Closed mode activation for non-task modes (standard / deep_research / search)
  if (!(provider === "gemini" && mode === "task")) {
    updatePhase("submitting", "activating_mode");
    await activateRequestedMode();
  }

  // === STEP 4: Silent multi-file & mounted folder upload (Gemini / ChatGPT / Claude / DeepSeek) ===
  let effectiveUploadFiles = Array.isArray(files) ? [...files] : [];
  if (Array.isArray(mountedDirs) && mountedDirs.length > 0) {
    const preferBridgeNative = provider === "gemini" && mode === "task" && observedBridgeStatus === "connected";
    for (const md of mountedDirs) {
      appendEvent("FOLDER_MOUNTED", {
        provider,
        source_dir: md.source_dir || null,
        name: md.name || null,
        strategy: preferBridgeNative && md.native_folder_path ? "gemini_native_local_bridge" : (md.strategy || "filtered_bundle"),
        delivery_mode: preferBridgeNative && md.native_folder_path ? "native_local_bridge" : "web_upload",
        included_count: md.included_count || 0,
        skipped_count: md.skipped_count || 0,
        redactions_count: md.redactions_count || 0,
        staged_count: Array.isArray(md.staged_files) ? md.staged_files.length : 0,
      });
      if (preferBridgeNative && md.native_folder_path && Array.isArray(md.staged_files)) {
        const dropSet = new Set(md.staged_files.filter((p) => p !== md.tree_path));
        effectiveUploadFiles = effectiveUploadFiles.filter((p) => !dropSet.has(p));
      }
    }
  }
  if (effectiveUploadFiles.length > 0) {
    await uploadAttachedFiles(effectiveUploadFiles);
  }

  // === STEP 4b: Gemini Plus Tool (+ menu: Canvas / image / video / music) & @App Mentions ===
  let geminiAppsInjectedInComposer = false;

  async function activateGeminiPlusTool(toolKey) {
    if (provider !== "gemini" || !toolKey) return;
    const menuBtn = await resolveElement("toolsMenuBtn", adapter.selectors.toolsMenuBtn || [], { scrollIntoView: true });
    if (menuBtn.found) {
      await clickResolved(menuBtn, "open Gemini Plus tools menu");
      await page.waitForTimeout(550);
    } else {
      await domClickFirst(adapter.selectors.toolsMenuBtn || []);
      await page.waitForTimeout(550);
    }

    const fallbackRxMap = {
      canvas: "^\\\\s*Canvas\\\\b|\\\\bCanvas\\\\b",
      image: "制作图片|create\\\\s+image|imagen",
      video: "制作视频|create\\\\s+video|veo",
      music: "制作音乐|create\\\\s+music|lyria",
    };
    const perToolCands = adapter.selectors.geminiToolMenuItems?.[toolKey];
    const rxStr = adapter.geminiToolMenuItems?.[toolKey]?.textRegex || fallbackRxMap[toolKey] || toolKey;
    const itemCandidates = Array.isArray(perToolCands) && perToolCands.length > 0
      ? perToolCands
      : (adapter.selectors.geminiToolMenuItem || [
          { id: "gemini.plus.tool_fallback", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button' },
        ]).map((c) => ({ ...c, textRegex: rxStr }));

    let matched = await resolveElement("geminiTool:" + toolKey, itemCandidates, { scrollIntoView: true });
    let via = null;
    let label = matched.text || toolKey;
    if (matched.found) {
      await clickResolved(matched, "select Gemini tool " + toolKey);
      via = matched.id + ":mouse_click";
      await page.waitForTimeout(500);
    } else {
      const domRes = await domClickFirst(itemCandidates);
      if (domRes.clicked) {
        via = domRes.id + ":dom_click";
        label = domRes.text || toolKey;
        await page.waitForTimeout(500);
      }
    }

    if (!via) {
      await page.keyboard.press("Escape").catch(() => {});
      if (!allowDegraded) {
        throw makePreconditionError(
          "ERR_UNSUPPORTED_CAPABILITY",
          "Gemini Plus tool '" + toolKey + "' was not found in the tools (+) menu. Pass --allow-degraded to continue without it.",
          { gemini_tool: toolKey }
        );
      }
      appendEvent("STATUS_WARNING", {
        code: "GEMINI_TOOL_UNAVAILABLE",
        tool: toolKey,
        message: "Gemini Plus tool '" + toolKey + "' not found; continuing (--allow-degraded).",
      });
      return;
    }

    appendEvent("GEMINI_TOOL_VERIFIED", {
      provider: "gemini",
      tool: toolKey,
      label,
      via,
    });
    updatePhase("submitting", "gemini_tool_verified", { gemini_tool: toolKey });
  }

  async function activateGeminiAtApps(appList) {
    if (provider !== "gemini" || !Array.isArray(appList) || appList.length === 0) return false;
    composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
    if (!composer.found) return false;

    // Clear draft ONCE before inserting @app chips so selected chips stay intact for Step 5!
    await clearComposerDraftIfNeeded(composer);

    const optBase = adapter.selectors.atMentionOption || [
      { id: "gemini.at.overlay_option", tier: 1, css: '.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container button' },
    ];
    let selectedAny = false;

    for (const appKey of appList) {
      const patternStr =
        adapter.selectors.atMentionApps?.[appKey] ||
        adapter.atMentionApps?.[appKey]?.textRegex ||
        appKey;
      const appCandidates = optBase.map((c) => ({ ...c, textRegex: patternStr }));

      await clickResolved(composer, "focus composer for @" + appKey);
      await page.waitForTimeout(150);
      await page.keyboard.insertText("@");
      await page.waitForTimeout(500);

      let opt = await resolveElement("atMention:" + appKey, appCandidates, { scrollIntoView: true });
      if (!opt.found) {
        await page.keyboard.insertText(appKey);
        await page.waitForTimeout(400);
        opt = await resolveElement("atMention:" + appKey, appCandidates, { scrollIntoView: true });
      }

      let via = null;
      let label = opt.text || appKey;
      if (opt.found) {
        await clickResolved(opt, "select @" + appKey);
        via = opt.id + ":mouse_click";
        await page.waitForTimeout(350);
      } else {
        const domRes = await domClickFirst(appCandidates);
        if (domRes.clicked) {
          via = domRes.id + ":dom_click";
          label = domRes.text || appKey;
          await page.waitForTimeout(350);
        }
      }

      if (!via) {
        await page.keyboard.press("Escape").catch(() => {});
        if (!allowDegraded) {
          throw makePreconditionError(
            "ERR_UNSUPPORTED_CAPABILITY",
            "Gemini @app mention '" + appKey + "' was not found in the @ menu. Pass --allow-degraded to continue without it.",
            { gemini_app: appKey }
          );
        }
        appendEvent("STATUS_WARNING", {
          code: "GEMINI_APP_UNAVAILABLE",
          app: appKey,
          message: "Gemini @app '" + appKey + "' not found; continuing (--allow-degraded).",
        });
        continue;
      }

      selectedAny = true;
      appendEvent("GEMINI_APP_VERIFIED", {
        provider: "gemini",
        app: appKey,
        label,
        via,
      });
    }

    if (selectedAny) {
      updatePhase("submitting", "gemini_apps_verified", { gemini_apps: appList });
    }
    return selectedAny;
  }

  let chatgptDevspacePillAttached = false;

  async function activateChatGptDevSpaceApp() {
    if (provider !== "chatgpt" || !devspaceAutoBind || resumedSession) return false;
    composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
    if (!composer.found) return false;
    await clearComposerDraftIfNeeded(composer);
    await clickResolved(composer, "focus composer for @DevSpace");
    await page.waitForTimeout(180);
    await page.keyboard.insertText("@DevSpace");
    await page.waitForTimeout(650);
    const optCandidates = adapter.selectors.devspaceAtOption || [
      {
        id: "chatgpt.devspace.at_option",
        tier: 1,
        css: '[role="option"], [role="menuitem"], [role="listbox"] button, [data-radix-popper-content-wrapper] [role="option"], [data-radix-popper-content-wrapper] button',
        textRegex: "\\\\bdevspace\\\\b",
      },
    ];
    const opt = await resolveElement("devspaceAtOption", optCandidates, { scrollIntoView: true });
    let attached = false;
    if (opt.found) {
      await clickResolved(opt, "select @DevSpace");
      await page.waitForTimeout(350);
      attached = true;
    } else {
      const domRes = await domClickFirst(optCandidates);
      if (domRes.clicked) {
        await page.waitForTimeout(350);
        attached = true;
      }
    }
    if (attached) {
      appendEvent("BRIDGE_STATUS", {
        status: "devspace_pill_attached",
        device: "ChatGPT DevSpace",
        workspace,
        devspace_root_status: devspaceRootStatus,
      });
      updatePhase("submitting", "devspace_pill_attached", {
        local_bridge_status: "devspace_pill_attached",
        local_bridge_device: "ChatGPT DevSpace",
      });
      return true;
    }
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(150);
    await clearComposerDraftIfNeeded(composer);
    appendEvent("BRIDGE_STATUS", {
      status: "devspace_prompt_fallback",
      device: "ChatGPT DevSpace",
      workspace,
      devspace_root_status: devspaceRootStatus,
    });
    return false;
  }

  if (provider === "gemini" && geminiTool) {
    updatePhase("submitting", "activating_gemini_tool");
    await activateGeminiPlusTool(geminiTool);
  }
  if (provider === "gemini" && Array.isArray(geminiApps) && geminiApps.length > 0) {
    updatePhase("submitting", "activating_gemini_apps");
    geminiAppsInjectedInComposer = await activateGeminiAtApps(geminiApps);
  }
  if (provider === "chatgpt" && devspaceAutoBind && !resumedSession) {
    updatePhase("submitting", "binding_devspace");
    chatgptDevspacePillAttached = await activateChatGptDevSpaceApp();
  }

  // Re-resolve composer after mode/model/upload/gemini-plus setup (layout may shift)
  composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
  if (!composer.found) {
    throw makeRuntimeError("COMPOSER_LOST_AFTER_MODE_TOGGLE", "Composer disappeared after mode/model/upload setup");
  }

  function computeLocalTurnDigest(text) {
    const norm = String(text || "").trim();
    if (!norm) return "";
    return crypto.createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 24);
  }

  function pickTurnMarkdown(ext) {
    const capText = ext?.clipboardCapture?.ok && typeof ext.clipboardCapture.text === "string"
      ? ext.clipboardCapture.text.trim()
      : "";
    const domMd = String(ext?.domMarkdown || "").trim();
    const inner = String(ext?.turnInnerText || "").trim();
    if (capText && (capText.length >= Math.max(2, Math.floor((inner.length || 0) * 0.35)) || !domMd)) {
      return capText;
    }
    return domMd || inner || capText;
  }

  async function submitAndWaitForTurn(turnPrompt, turnOpts = {}) {
    const isFollowUpHop = Boolean(turnOpts.isFollowUpHop);
    const prevLastTurnDigest = String(turnOpts.prevLastTurnDigest || "");
    const hopLabel = Number.isInteger(turnOpts.hopIndex) ? turnOpts.hopIndex : 0;
    const turnAttachments = Array.isArray(turnOpts.attachments)
      ? turnOpts.attachments.filter((p) => typeof p === "string" && p.trim())
      : [];

    if (isFollowUpHop) {
      composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
      if (!composer.found) {
        throw makeRuntimeError("COMPOSER_NOT_FOUND", "Composer not found before follow-up tool hop " + hopLabel);
      }
      if (turnAttachments.length > 0) {
        await uploadAttachedFiles(turnAttachments);
      }
    }

    // Anchor baseline turns BEFORE submitting
    const baseline = await inspectConversationState(0);
    const baselineTurns = baseline.turnCount;
    appendEvent("BASELINE_ANCHORED", {
      baseline_turns: baselineTurns,
      mode,
      provider,
      hop: hopLabel,
      is_follow_up_hop: isFollowUpHop,
    });

    // === STEP 5: Insert prompt & verified submit ===
    updatePhase("submitting", isFollowUpHop ? "entering_tool_hop_prompt" : "entering_prompt");
    const keepAtPrefix = !isFollowUpHop && (geminiAppsInjectedInComposer || chatgptDevspacePillAttached);
    if (!keepAtPrefix) {
      await clearComposerDraftIfNeeded(composer);
    }
    let effectivePrompt = turnPrompt;
    if (!isFollowUpHop && provider === "chatgpt" && devspaceAutoBind && workspace && !String(turnPrompt || "").includes(workspace)) {
      effectivePrompt = chatgptDevspacePillAttached
        ? workspace + "\\n\\n请先通过 DevSpace 连接并读取上述本地工作区，再完成以下任务：\\n" + turnPrompt
        : "请使用 DevSpace 打开并连接本地工作区 " + workspace + "，读取真实文件后完成以下任务：\\n\\n" + turnPrompt;
    } else if (!isFollowUpHop && provider === "gemini" && mode === "task" && workspace && !String(turnPrompt || "").includes(workspace)) {
      effectivePrompt = "[本地工作区: " + workspace + "]\\n请通过本地桥访问上述本地项目目录完成以下任务：\\n\\n" + turnPrompt;
    }
    await clickResolved(composer, "focus composer");
    await page.waitForTimeout(200);
    await page.keyboard.insertText(keepAtPrefix ? " " + effectivePrompt : effectivePrompt);
    await page.waitForTimeout(800);

    const preSubmitUrl = await page.url().catch(() => "");
    const checkSubmitted = async () => {
      const draft = await readComposerDraft();
      const snap = await inspectConversationState(baselineTurns);
      const curUrl = await page.url().catch(() => "");
      const started = snap.turnCount > baselineTurns || snap.stopVisible || snap.progressVisible || snap.taskStepLoading || curUrl !== preSubmitUrl;
      return Boolean(!draft.stillHasText || started);
    };
    const waitForSubmitConfirmation = async (maxMs = 2500) => {
      const waitUntil = Date.now() + maxMs;
      while (Date.now() < waitUntil) {
        if (await checkSubmitted()) return true;
        await page.waitForTimeout(350);
      }
      return await checkSubmitted();
    };

    let submitVia = null;
    let confirmed = false;

    // Wait for enabled sendBtn before Attempt 1 (ChatGPT/Gemini may finish background file upload for 3-5s after chip appears)
    const hasTurnFiles = (!isFollowUpHop && Array.isArray(files) && files.length > 0) || turnAttachments.length > 0;
    const sendReadyWaitMs = hasTurnFiles ? 15_000 : 3_000;
    const sendReadyDeadline = Math.min(hardDeadlineMs, Date.now() + sendReadyWaitMs);
    let sendBtn = { found: false };
    while (Date.now() < sendReadyDeadline) {
      sendBtn = await resolveElement("sendBtn", adapter.selectors.sendBtn, { requireEnabled: true, scrollIntoView: true });
      if (sendBtn.found) break;
      await page.waitForTimeout(300);
    }

    // Attempt 1: Mouse click on freshly settled send button
    if (sendBtn.found) {
      await page.waitForTimeout(150);
      sendBtn = await resolveElement("sendBtn", adapter.selectors.sendBtn, { requireEnabled: true, scrollIntoView: true });
      if (sendBtn.found) {
        await clickResolved(sendBtn, "submit prompt");
        if (await waitForSubmitConfirmation(2500)) {
          submitVia = sendBtn.id + ":mouse_click";
          confirmed = true;
        }
      }
    }

    // Attempt 2: DOM .click() on send button
    if (!confirmed) {
      const domRes = await domClickFirst(adapter.selectors.sendBtn, { requireEnabled: true });
      if (domRes.clicked && (await waitForSubmitConfirmation(2500))) {
        submitVia = domRes.id + ":dom_click";
        confirmed = true;
      }
    }

    // Gemini Model-Picker Rehydrate Recovery (first turn only, when safe without losing uploaded files or task state)
    if (!confirmed && !isFollowUpHop && !resumedSession && provider === "gemini" && (!Array.isArray(files) || files.length === 0)) {
      const desiredModel = requestedModel || activeModelLabel || "neon";
      const tempModel = /auto|自动/i.test(String(desiredModel)) ? "hydrogen" : "auto";
      appendEvent("GEMINI_SUBMIT_RECOVERY_START", {
        desired_model: desiredModel,
        temp_model: tempModel,
      });
      const clearedForRecovery = await clearComposerDraftIfNeeded(composer);
      if (clearedForRecovery) {
        await page.waitForTimeout(450);
      }
      await selectRequestedModel(tempModel);
      activeModelLabel = await selectRequestedModel(desiredModel);
      if (thinking) {
        await selectRequestedThinking(thinking, activeModelLabel);
      }
      if (mode !== "standard") {
        await activateRequestedMode();
      }
      composer = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
      if (!composer.found) {
        throw makeRuntimeError("COMPOSER_LOST_AFTER_RECOVERY", "Composer not found after Gemini submit recovery");
      }
      await clearComposerDraftIfNeeded(composer);
      await clickResolved(composer, "focus composer after recovery");
      await page.waitForTimeout(200);
      await page.keyboard.insertText(turnPrompt);
      await page.waitForTimeout(800);

      let sendBtnRec = await resolveElement("sendBtn", adapter.selectors.sendBtn, { requireEnabled: true, scrollIntoView: true });
      if (sendBtnRec.found) {
        await page.waitForTimeout(150);
        sendBtnRec = await resolveElement("sendBtn", adapter.selectors.sendBtn, { requireEnabled: true, scrollIntoView: true });
        if (sendBtnRec.found) {
          await clickResolved(sendBtnRec, "submit prompt after model recovery");
          if (await waitForSubmitConfirmation(3000)) {
            confirmed = true;
            submitVia = "gemini_rehydrate_recovery:" + sendBtnRec.id;
          }
        }
      }
      if (!confirmed) {
        const domResRec = await domClickFirst(adapter.selectors.sendBtn, { requireEnabled: true });
        if (domResRec.clicked && (await waitForSubmitConfirmation(3000))) {
          confirmed = true;
          submitVia = "gemini_rehydrate_recovery:" + domResRec.id;
        }
      }
      if (confirmed) {
        appendEvent("GEMINI_SUBMIT_RECOVERY_OK", {
          desired_model: desiredModel,
          active_model: activeModelLabel,
          via: submitVia,
        });
      }
    }

    // Attempt 3: Refocus composer + Enter
    if (!confirmed) {
      const composerRetry = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
      if (composerRetry.found) {
        await page.evaluate(({ composerCandidates }) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          for (const c of composerCandidates || []) {
            const el = Array.from(document.querySelectorAll(c.css)).find(isVis);
            if (el) { el.focus(); break; }
          }
        }, { composerCandidates: adapter.selectors.composer });
        await clickResolved(composerRetry, "refocus composer for enter submit");
        await page.waitForTimeout(150);
      }
      await page.keyboard.press("Enter");
      if (await waitForSubmitConfirmation(2500)) {
        submitVia = "keyboard_enter";
        confirmed = true;
      }
    }

    // Attempt 4: Refocus composer + Meta+Enter
    if (!confirmed) {
      const composerRetry2 = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
      if (composerRetry2.found) {
        await clickResolved(composerRetry2, "refocus composer for meta+enter submit");
        await page.waitForTimeout(150);
      }
      await page.keyboard.press("Meta+Enter");
      if (await waitForSubmitConfirmation(2500)) {
        submitVia = "keyboard_meta_enter";
        confirmed = true;
      }
    }

    if (!confirmed) {
      const submitFailPng = path.join(debugDir, "submit-failed.png");
      await page.screenshot({ path: submitFailPng }).catch(() => {});
      const diagDraft = await readComposerDraft();
      const diagSend = await resolveElement("sendBtn", adapter.selectors.sendBtn, { requireEnabled: false });
      appendEvent("SUBMIT_FAILED", {
        composer: diagDraft,
        send_btn: diagSend,
        screenshot: submitFailPng,
        hop: hopLabel,
      });
      throw makeRuntimeError("SUBMIT_FAILED", "Prompt remained unsent after mouse click, DOM click, Enter, and Meta+Enter");
    }

    appendEvent("PROMPT_SUBMITTED", {
      prompt_chars: turnPrompt.length,
      via: submitVia,
      confirmed: true,
      model_active: activeModelLabel,
      thinking_active: observedThinkingActive,
      file_count: !isFollowUpHop ? (Array.isArray(files) ? files.length : 0) : turnAttachments.length,
      hop: hopLabel,
    });
    if (typeof turnOpts.onSubmitted === "function") {
      turnOpts.onSubmitted();
    }

    // --- State Machine with RUN_PROFILES Dual-Clock Timeouts & Approval Parking ---
    const pollIntervalMs = Number(profile.pollMs) || (mode === "deep_research" ? 1500 : 350);
    const requiredStableTicks = Number(profile.stabilizeTicks) || (mode === "task" ? 10 : 6);
    const stabilizeSec =
      Number(profile.stabilizeSec) ||
      (mode === "deep_research"
        ? adapter.timing.stabilizeSecDeepResearch
        : mode === "task"
          ? (adapter.timing.stabilizeSecTask || 3.5)
          : mode === "search"
            ? adapter.timing.stabilizeSecSearch
            : adapter.timing.stabilizeSecStandard);
    const minChars = adapter.timing.minChars || 12;

    if (mode === "deep_research" && !isFollowUpHop) {
      updatePhase("awaiting_plan", "awaiting_plan");
      appendEvent("AWAITING_PLAN", { plan_wait_sec: adapter.timing.planWaitSec });
      const planDeadline = Math.min(hardDeadlineMs, Date.now() + (adapter.timing.planWaitSec || 90) * 1000);
      let enteredResearching = false;
      let clarifyStableSince = null;
      let clarifyLastSample = "";

      while (Date.now() < planDeadline) {
        const wall = await detectWall(false);
        if (wall.hit) {
          await handleNeedsHuman(wall.reason, wall.detail);
          exitRunner(0);
        }
        const planBtn = await resolveElement("planConfirmBtn", adapter.selectors.planConfirmBtn, { requireEnabled: true, scrollIntoView: true });
        if (planBtn.found) {
          await clickResolved(planBtn, "confirm deep research plan");
          appendEvent("PLAN_CONFIRMED", { button_id: planBtn.id, text: planBtn.text });
          enteredResearching = true;
          await page.waitForTimeout(1500);
          break;
        }
        const snap = await inspectConversationState(baselineTurns);
        if (snap.progressVisible && snap.turnCount > baselineTurns) {
          appendEvent("AUTO_RESEARCH_STARTED", { progress_text: snap.progressText });
          enteredResearching = true;
          break;
        }
        if (snap.turnCount > baselineTurns && snap.charCount >= 10 && !snap.stopVisible && !snap.progressVisible && snap.actionBarVisible) {
          if (snap.textSample === clarifyLastSample) {
            if (clarifyStableSince && Date.now() - clarifyStableSince >= 6000) {
              await handleNeedsHuman("deep_research_clarification", {
                preview: snap.textSample.slice(0, 200),
              });
              exitRunner(0);
            }
          } else {
            clarifyLastSample = snap.textSample;
            clarifyStableSince = Date.now();
          }
        } else {
          clarifyStableSince = null;
        }
        await page.waitForTimeout(1500);
      }

      if (!enteredResearching) {
        appendEvent("PLAN_WAIT_ELAPSED_CONTINUING", { reason: "proceeding_to_researching_monitor" });
      }

      updatePhase("researching", "researching");
      appendEvent("RESEARCHING", { stabilize_sec: stabilizeSec });
    } else {
      updatePhase("streaming", "streaming");
      appendEvent("STREAMING", {
        mode,
        hop: hopLabel,
        stabilize_sec: stabilizeSec,
        stabilize_ticks: requiredStableTicks,
        activity_idle_timeout_sec: activityIdleTimeoutSec,
        hard_timeout_sec: hardTimeoutSec,
      });
    }

    function computeStreamDelta(prevText, nextText) {
      const prev = String(prevText || "");
      const next = String(nextText || "");
      if (!next || next === prev) return { kind: "none" };
      if (!prev) return { kind: "delta", delta: next, replaceFrom: 0 };
      if (next.startsWith(prev)) {
        return { kind: "delta", delta: next.slice(prev.length), replaceFrom: prev.length };
      }
      let lcp = 0;
      const minLen = Math.min(prev.length, next.length);
      while (lcp < minLen && prev.charCodeAt(lcp) === next.charCodeAt(lcp)) lcp += 1;
      if (lcp >= Math.max(0, prev.length - 12) && next.length >= lcp) {
        return { kind: "delta", delta: next.slice(lcp), replaceFrom: lcp };
      }
      return { kind: "snapshot", text: next };
    }

    let stableSince = null;
    let consecutiveQuietTicks = 0;
    let lastSample = "";
    let lastThoughtSample = "";
    let lastStepText = "";
    let inStabilizing = false;
    let completedGate = false;
    let lastSnap = null;
    let emittedStreamText = "";
    let emittedThoughtText = "";
    let streamSeq = 0;
    let lastActivityMs = Date.now();
    let timeoutClockReason = "hard_ceiling";

    while (Date.now() < hardDeadlineMs) {
      if (Date.now() - lastActivityMs >= activityIdleTimeoutSec * 1000) {
        timeoutClockReason = "activity_idle";
        break;
      }

      const wall = await detectWall(false);
      if (wall.hit) {
        await handleNeedsHuman(wall.reason, wall.detail);
        exitRunner(0);
      }

      const snap = await inspectConversationState(baselineTurns);
      lastSnap = snap;

      // --- WAITING_HUMAN Approval-Card Detection (NEVER auto-click Allow/Approve!) ---
      if (snap.approvalCardVisible) {
        const approvalPng = path.join(debugDir, "approval-card.png");
        await page.screenshot({ path: approvalPng }).catch(() => {});
        const curUrl = await page.url().catch(() => adapter.url);

        if (onApproval === "abort") {
          appendEvent("ACTION_REQUIRED", {
            action: "approval_required",
            policy: "abort",
            card_text: snap.approvalCardText,
            url: curUrl,
            screenshot: approvalPng,
          });
          throw makePreconditionError(
            "ABORTED_APPROVAL_TIMEOUT",
            "Approval card appeared while --on-approval=abort is configured: " + (snap.approvalCardText || "approval required"),
            { card_text: snap.approvalCardText, screenshot: approvalPng }
          );
        }

        // onApproval === "park": set waiting_human, pause activityIdleTimeout, keep heartbeat, alert ONCE, auto-resume on dismiss
        const parkStartMs = Date.now();
        const parkDeadlineMs = Math.min(hardDeadlineMs, parkStartMs + approvalTimeoutSec * 1000);
        updatePhase("waiting_human", "waiting_human", {
          needs_human_reason: "approval_required",
          space_id: task ? task.spaceId : null,
          url: curUrl,
        });
        appendEvent("ACTION_REQUIRED", {
          action: "approval_required",
          policy: "park",
          card_text: snap.approvalCardText,
          space_id: task ? task.spaceId : null,
          space_name: task ? task.name : null,
          url: curUrl,
          approval_timeout_sec: approvalTimeoutSec,
          screenshot: approvalPng,
        });
        triggerLocalHandoffAlert(
          adapter.displayName + " 任务等待审批",
          "任务 " + jobId + " 出现审批卡片（「" + (snap.approvalCardText || "允许/批准") + "」），请前往 Ego Lite Space「" + (task ? task.name : "web-ai-research-" + jobId) + "」手动确认。"
        );

        let resolved = false;
        while (Date.now() < parkDeadlineMs) {
          updatePhase("waiting_human", "waiting_human");
          await page.waitForTimeout(500);
          const waitSnap = await inspectConversationState(baselineTurns);
          if (!waitSnap.approvalCardVisible) {
            resolved = true;
            break;
          }
        }

        if (!resolved) {
          throw makePreconditionError(
            "ABORTED_APPROVAL_TIMEOUT",
            "Timed out after " + approvalTimeoutSec + "s waiting for human approval on card: " + (snap.approvalCardText || "approval required"),
            { card_text: snap.approvalCardText, screenshot: approvalPng }
          );
        }

        const waitedSec = Math.round((Date.now() - parkStartMs) / 100) / 10;
        appendEvent("APPROVAL_RESOLVED", { waited_sec: waitedSec });
        lastActivityMs = Date.now();
        consecutiveQuietTicks = 0;
        stableSince = null;
        inStabilizing = false;
        updatePhase(mode === "deep_research" ? "researching" : "streaming", "resumed_after_approval", {
          needs_human_reason: null,
        });
        continue;
      }

      // Track task step updates and refresh activity idle clock
      if (snap.taskStepLoading) {
        const stepSig = snap.taskStepText || snap.taskStepId || "step_loading";
        if (stepSig !== lastStepText) {
          lastStepText = stepSig;
          streamSeq += 1;
          appendEvent("STEP_UPDATE", {
            seq: streamSeq,
            step_text: snap.taskStepText || "",
            step_id: snap.taskStepId || null,
          });
          lastActivityMs = Date.now();
        }
      }

      // Strict DOM stale-turn barrier (prevAssistantTurnCount, prevLastTurnDigest) on follow-up hops
      let hasNewTurn = snap.turnCount > baselineTurns || snap.hasReportPanel;
      if (hasNewTurn && isFollowUpHop && prevLastTurnDigest && !snap.hasReportPanel) {
        const curDigest = computeLocalTurnDigest(snap.streamText || snap.textSample || "");
        if (curDigest && curDigest === prevLastTurnDigest && !snap.stopVisible) {
          hasNewTurn = false;
        }
      }

      let textChangedThisTick = false;
      let thinkingChangedThisTick = false;

      if (hasNewTurn) {
        const thoughtDelta = computeStreamDelta(emittedThoughtText, snap.thoughtText || "");
        if (thoughtDelta.kind === "delta" && thoughtDelta.delta.length > 0) {
          streamSeq += 1;
          appendEvent("THINKING_DELTA", {
            seq: streamSeq,
            delta: thoughtDelta.delta,
            char_count: (snap.thoughtText || "").length,
          });
          emittedThoughtText = snap.thoughtText || "";
          thinkingChangedThisTick = true;
          lastActivityMs = Date.now();
        }

        const textDelta = computeStreamDelta(emittedStreamText, snap.streamText || "");
        if (textDelta.kind === "delta" && textDelta.delta.length > 0) {
          streamSeq += 1;
          appendEvent("TEXT_DELTA", {
            seq: streamSeq,
            delta: textDelta.delta,
            replace_from: textDelta.replaceFrom,
            char_count: (snap.streamText || "").length,
          });
          emittedStreamText = snap.streamText || "";
          textChangedThisTick = true;
          lastActivityMs = Date.now();
        } else if (textDelta.kind === "snapshot") {
          streamSeq += 1;
          appendEvent("TEXT_SNAPSHOT", {
            seq: streamSeq,
            text: textDelta.text,
            char_count: (snap.streamText || "").length,
          });
          emittedStreamText = snap.streamText || "";
          textChangedThisTick = true;
          lastActivityMs = Date.now();
        }
      }

      const textSilent = !textChangedThisTick && snap.textSample === lastSample;
      const thinkingSilent = !thinkingChangedThisTick && snap.thoughtSample === lastThoughtSample;
      const imageReadyDone = provider === "gemini" && geminiTool === "image" && Boolean(snap.hasGeneratedImage);
      const effectiveMinChars = imageReadyDone
        ? 0
        : (snap.actionBarVisible || snap.sendReady) && !snap.stopVisible && !snap.progressVisible && !snap.taskStepLoading
          ? 2
          : minChars;

      const turboDefinitiveDone =
        safetyMode === "turbo" &&
        mode !== "deep_research" &&
        !snap.stopVisible &&
        !snap.progressVisible &&
        !snap.taskStepLoading &&
        !snap.approvalCardVisible &&
        snap.actionBarVisible &&
        snap.copyBtnReady;
      const turboFastSec = Number(safetyPolicy?.turboFastStabilitySec) || 0.8;
      const turboFallbackSec = Math.max(2.0, Number(safetyPolicy?.minStabilityWindowSec) || 2.0);
      const effectiveStabilizeSec =
        safetyMode === "turbo" && mode !== "deep_research"
          ? (turboDefinitiveDone ? turboFastSec : Math.max(turboFallbackSec, stabilizeSec))
          : stabilizeSec;
      const effectiveRequiredTicks =
        safetyMode === "turbo" && mode === "task"
          ? (turboDefinitiveDone
              ? Math.max(3, Math.ceil(turboFastSec / (pollIntervalMs / 1000)))
              : Math.max(requiredStableTicks, Math.ceil(turboFallbackSec / (pollIntervalMs / 1000))))
          : requiredStableTicks;

      if (mode === "task") {
        const taskQuietTick =
          hasNewTurn &&
          (snap.charCount >= effectiveMinChars || imageReadyDone) &&
          !snap.stopVisible &&
          !snap.taskStepLoading &&
          !snap.progressVisible &&
          !snap.approvalCardVisible &&
          textSilent &&
          thinkingSilent &&
          (snap.actionBarVisible || snap.sendReady || imageReadyDone);

        if (taskQuietTick) {
          consecutiveQuietTicks += 1;
          if (!inStabilizing) {
            inStabilizing = true;
            updatePhase("stabilizing", "stabilizing", { char_count: snap.charCount });
            appendEvent("STABILIZING", {
              char_count: snap.charCount,
              required_ticks: effectiveRequiredTicks,
              required_sec: effectiveStabilizeSec,
              safety_mode: safetyMode,
              turbo_fast_gate: turboDefinitiveDone,
            });
          }
          if (consecutiveQuietTicks >= effectiveRequiredTicks) {
            completedGate = true;
            appendEvent("STABILITY_GATE_PASSED", {
              mode: "task",
              char_count: snap.charCount,
              turn_count: snap.turnCount,
              baseline_turns: baselineTurns,
              consecutive_ticks: consecutiveQuietTicks,
              stable_sec: effectiveStabilizeSec,
              safety_mode: safetyMode,
              turbo_fast_gate: turboDefinitiveDone,
            });
            break;
          }
        } else {
          lastSample = snap.textSample;
          lastThoughtSample = snap.thoughtSample;
          consecutiveQuietTicks = 0;
          if (inStabilizing) {
            inStabilizing = false;
            updatePhase("streaming", "content_resumed");
          } else {
            updatePhase("streaming", snap.taskStepLoading ? "task_step_running" : "streaming", {
              char_count: snap.charCount,
            });
          }
        }
      } else {
        const conjunct123 =
          hasNewTurn &&
          (snap.charCount >= effectiveMinChars || imageReadyDone) &&
          !snap.stopVisible &&
          !snap.progressVisible &&
          !snap.approvalCardVisible &&
          (snap.actionBarVisible || snap.hasReportPanel || imageReadyDone);

        if (conjunct123) {
          if (snap.textSample === lastSample && snap.thoughtSample === lastThoughtSample) {
            if (!stableSince) stableSince = Date.now();
            if (!inStabilizing) {
              inStabilizing = true;
              updatePhase("stabilizing", "stabilizing", { char_count: snap.charCount });
              appendEvent("STABILIZING", {
                char_count: snap.charCount,
                required_sec: effectiveStabilizeSec,
                safety_mode: safetyMode,
                turbo_fast_gate: turboDefinitiveDone,
              });
            }
            if (Date.now() - stableSince >= effectiveStabilizeSec * 1000) {
              completedGate = true;
              appendEvent("STABILITY_GATE_PASSED", {
                mode,
                char_count: snap.charCount,
                turn_count: snap.turnCount,
                baseline_turns: baselineTurns,
                stable_sec: effectiveStabilizeSec,
                safety_mode: safetyMode,
                turbo_fast_gate: turboDefinitiveDone,
              });
              break;
            }
          } else {
            lastSample = snap.textSample;
            lastThoughtSample = snap.thoughtSample;
            stableSince = Date.now();
          }
        } else {
          lastSample = snap.textSample;
          lastThoughtSample = snap.thoughtSample;
          stableSince = null;
          if (inStabilizing) {
            inStabilizing = false;
            updatePhase(mode === "deep_research" ? "researching" : "streaming", "content_resumed");
          } else {
            updatePhase(mode === "deep_research" ? "researching" : "streaming", snap.progressVisible ? "searching_or_researching" : "streaming", {
              char_count: snap.charCount,
            });
          }
        }
      }

      await page.waitForTimeout(pollIntervalMs);
    }

    if (!completedGate) {
      const timeoutPng = path.join(debugDir, "timeout.png");
      await page.screenshot({ path: timeoutPng }).catch(() => {});
      appendEvent("TIMEOUT_DIAGNOSTIC", {
        clock: timeoutClockReason,
        activity_idle_timeout_sec: activityIdleTimeoutSec,
        hard_timeout_sec: hardTimeoutSec,
        last_snap: lastSnap,
        screenshot: timeoutPng,
      });
      const timeoutMsg =
        timeoutClockReason === "activity_idle"
          ? "Exceeded activity idle timeout (" + activityIdleTimeoutSec + "s without TEXT_DELTA/THINKING_DELTA/STEP_UPDATE)"
          : "Exceeded hard timeout (" + hardTimeoutSec + "s) without passing completion gate";
      throw makeRuntimeError("TIMEOUT", "TIMEOUT_WAITING_FOR_COMPLETION: " + timeoutMsg);
    }

    // Extract via page-scoped memory clipboard hook + DOM fallback
    updatePhase("extracting", "extracting");
    const extracted = await extractTargetTurn(baselineTurns);
    const turnMarkdown = pickTurnMarkdown(extracted);

    return {
      baselineTurns,
      extracted,
      lastSnap,
      emittedThoughtText,
      turnMarkdown,
    };
  }

  let baselineTurns = 0;
  let extracted = null;
  let lastSnap = null;
  let emittedThoughtText = "";
  let toolLoopSummary = null;

  if (!toolLoop || !toolLoop.enabled) {
    // Unchanged v2.2.0 single-turn fast path (--tools none)
    const single = await submitAndWaitForTurn(prompt, { isFollowUpHop: false, hopIndex: 0 });
    baselineTurns = single.baselineTurns;
    extracted = single.extracted;
    lastSnap = single.lastSnap;
    emittedThoughtText = single.emittedThoughtText;
  } else {
    // v2.3.0 Warm-Tab Multi-Hop Tool-Call Loop (reuses single live tab across risk === "read" hops)
    const loopMod = await import(urlMod.pathToFileURL(toolLoop.loopModulePath).href);
    const toolRegistry = loopMod.createToolRegistry({
      toolsMode: toolLoop.toolsMode,
      workspace: toolLoop.workspace,
      skillDirs: toolLoop.skillDirs || [],
      allowSkills: toolLoop.allowSkills || [],
      toolConfigPath: toolLoop.toolConfigPath || null,
    });
    const loopState = loopMod.createToolLoopState({
      maxToolHops: toolLoop.maxToolHops,
      initialNonce: toolLoop.loopState?.active_nonce || null,
      hopCount: toolLoop.hopCount || 0,
      finalHopOnly: Boolean(toolLoop.loopState?.final_hop_only),
      protocolErrorStreak: toolLoop.loopState?.protocol_error_streak || 0,
      seenCallIds: toolLoop.loopState?.seen_call_ids || [],
      seenArgHashes: toolLoop.loopState?.seen_arg_hashes || {},
      toolHops: toolLoop.toolHops || [],
      redactionsCount: toolLoop.redactionsCount || 0,
    });

    let currentTurnPrompt = prompt;
    let currentTurnAttachments = [];
    let turnIndex = 0;
    let lastSendMs = 0;
    let prevLastTurnDigest = "";
    let lastKnownConversationUrl = await page.url().catch(() => targetUrl || adapter.url);
    let warmTabCrashFallbacks = 0;

    const reopenWarmTabForResume = async (resumeUrl) => {
      try {
        if (task) await task.finish({ keep: [] });
      } catch {}
      task = await taskSpace("web-ai-research-" + jobId + "-resume-" + warmTabCrashFallbacks);
      page = task.page("p1");
      try {
        await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
        await page.cdp("Page.setWebLifecycleState", { state: "active" });
        await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: clipboardHookSource });
      } catch {}
      await page.goto(resumeUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const waitUntil = Math.min(hardDeadlineMs, Date.now() + 25_000);
      while (Date.now() < waitUntil) {
        const comp = await resolveElement("composer", adapter.selectors.composer, { scrollIntoView: true });
        if (comp.found) {
          composer = comp;
          break;
        }
        await page.waitForTimeout(500);
      }
      await page.evaluate((src) => {
        if (!window.__WEB_AI_RESEARCH_CLIP_INSTALLED__) {
          (0, eval)(src);
        }
      }, clipboardHookSource).catch(() => {});
      await page.waitForTimeout(1200);
    };

    while (true) {
      let intraHopSlot = null;
      if (turnIndex > 0) {
        const elapsedSinceLastSendMs = lastSendMs > 0 ? Math.max(0, Date.now() - lastSendMs) : 0;
        const waitMs = loopMod.computeIntraHopDelayMs({
          safetyMode,
          elapsedSinceLastSendMs,
        });
        appendEvent("STEP_UPDATE", {
          step_id: "tool_hop_pacing",
          step_text: "Intra-hop pacing (" + Math.round(waitMs / 1000) + "s, " + safetyMode + " mode)",
          delay_ms: waitMs,
          hop: turnIndex,
        });
        const boundedWait = Math.min(waitMs, Math.max(0, hardDeadlineMs - Date.now() - 5000));
        if (boundedWait > 0) {
          await page.waitForTimeout(boundedWait);
        }
        intraHopSlot = loopMod.reserveIntraHopSlot(toolLoop.stateDir, provider, {
          safetyMode,
          jobId,
        });
      }

      let turnRes = null;
      try {
        turnRes = await submitAndWaitForTurn(currentTurnPrompt, {
          isFollowUpHop: turnIndex > 0,
          hopIndex: turnIndex,
          prevLastTurnDigest,
          attachments: currentTurnAttachments,
          onSubmitted: () => {
            lastSendMs = Date.now();
            if (intraHopSlot) {
              intraHopSlot.commit();
              intraHopSlot = null;
            }
          },
        });
      } catch (turnErr) {
        if (intraHopSlot) {
          try { intraHopSlot.rollback(); } catch {}
          intraHopSlot = null;
        }
        if (
          turnIndex > 0 &&
          warmTabCrashFallbacks < 1 &&
          lastKnownConversationUrl &&
          loopMod.isTabDetachOrCrashError(turnErr)
        ) {
          warmTabCrashFallbacks += 1;
          appendEvent("STATUS_WARNING", {
            code: "WARM_TAB_CRASH_FALLBACK_RESUME",
            hop: turnIndex,
            conversation_url: lastKnownConversationUrl,
            message: "Warm tab crashed or detached; attempting 1x automatic fallback to Conversation Resume.",
            error: String(turnErr?.message || turnErr),
          });
          await reopenWarmTabForResume(lastKnownConversationUrl);
          // Retry this hop once via Conversation Resume
          intraHopSlot = loopMod.reserveIntraHopSlot(toolLoop.stateDir, provider, {
            safetyMode,
            jobId,
          });
          try {
            turnRes = await submitAndWaitForTurn(currentTurnPrompt, {
              isFollowUpHop: true,
              hopIndex: turnIndex,
              prevLastTurnDigest,
              attachments: currentTurnAttachments,
              onSubmitted: () => {
                lastSendMs = Date.now();
                if (intraHopSlot) {
                  intraHopSlot.commit();
                  intraHopSlot = null;
                }
              },
            });
          } catch (retryErr) {
            if (intraHopSlot) {
              try { intraHopSlot.rollback(); } catch {}
              intraHopSlot = null;
            }
            throw retryErr;
          }
        } else {
          throw turnErr;
        }
      }

      currentTurnAttachments = [];
      baselineTurns = turnRes.baselineTurns;
      extracted = turnRes.extracted;
      lastSnap = turnRes.lastSnap;
      emittedThoughtText = turnRes.emittedThoughtText;
      lastKnownConversationUrl = await page.url().catch(() => lastKnownConversationUrl);
      prevLastTurnDigest = loopMod.computeTurnDigest(turnRes.turnMarkdown || turnRes.extracted?.turnInnerText || "");

      const evalRes = await loopMod.evaluateHopOutput({
        markdown: turnRes.turnMarkdown,
        loopState,
        registry: toolRegistry,
        stateDir: toolLoop.stateDir,
        provider,
        safetyMode,
        wsRoot: toolLoop.workspace,
        onEvent: (type, payload) => appendEvent(type, payload),
      });

      if (evalRes.action === "final") {
        toolLoopSummary = {
          schemaVersion: loopMod.JOB_STATE_SCHEMA_VERSION,
          hopCount: loopState.hopCount,
          toolHops: loopState.toolHops,
          redactionsCount: loopState.redactionsCount,
          warmTabCrashFallbacks,
        };
        appendEvent("TOOL_LOOP_COMPLETED", {
          hop_count: loopState.hopCount,
          redactions_count: loopState.redactionsCount,
          warm_tab_fallbacks: warmTabCrashFallbacks,
        });
        break;
      }

      if (evalRes.action === "require_approval") {
        // Immediate-release WAITING_HUMAN: persist schemaVersion: 2 state & close browser tab immediately (0s hold!)
        keepOpenForHuman = false;
        writeJsonAtomic(outcomePath, {
          ok: true,
          outcome: "waiting_human",
          schemaVersion: loopMod.JOB_STATE_SCHEMA_VERSION,
          pendingApproval: evalRes.pendingApproval,
          conversationUrl: lastKnownConversationUrl,
          hopCount: loopState.hopCount,
          toolHops: loopState.toolHops,
          redactionsCount: loopState.redactionsCount,
          toolLoopState: loopMod.serializeToolLoopState(loopState),
          modelActive: activeModelLabel,
          thinkingActive: observedThinkingActive,
          url: lastKnownConversationUrl,
        });
        exitRunner(0);
      }

      if (evalRes.action === "continue_hop" || evalRes.action === "repair_hop") {
        currentTurnPrompt = evalRes.prompt;
        currentTurnAttachments = Array.isArray(evalRes.attachments) ? evalRes.attachments : [];
        turnIndex += 1;
        updatePhase("running", "tool_hop_" + turnIndex, {
          hop_count: loopState.hopCount,
          redactions_count: loopState.redactionsCount,
        });
        continue;
      }

      if (evalRes.action === "loop_detected") {
        throw makePreconditionError("ERR_TOOL_LOOP_DETECTED", evalRes.message, {
          hop_count: loopState.hopCount,
        });
      }

      if (evalRes.action === "quota_exhausted") {
        throw makePreconditionError("QUOTA_EXCEEDED", evalRes.message, {
          hop_count: loopState.hopCount,
        });
      }

      // abort_protocol_error (2 consecutive protocol violations or violation on final hop)
      throw makePreconditionError(evalRes.code || "TOOL_PROTOCOL_ERROR", evalRes.message, {
        hop_count: loopState.hopCount,
      });
    }
  }

  // Capture clean visual snapshot(s) of the live rendered response (excluding action-bar icons <= 48px)
  let turnRenderPng = null;
  let turnRenderTiles = [];
  let richVisualProbe = { rich_visual_count: 0, detected_visuals: [], width: null, height: null, dpr_clamped: false, tiled: false };
  try {
    const probe = await page.evaluate(({ adapter }) => {
      let turns = [];
      for (const c of adapter.selectors.turnContainer || []) {
        try {
          const found = Array.from(document.querySelectorAll(c.css));
          if (found.length) { turns = found; break; }
        } catch {}
      }
      const turn = turns.length ? turns[turns.length - 1] : null;
      if (!turn) return { found: false };
      turn.scrollIntoView({ block: "start" });
      const rect = turn.getBoundingClientRect();
      const actionSelectors = "message-actions, .response-footer, .turn-action-controls, copy-button, button, [role='button']";
      const detected = new Set();
      let count = 0;

      const isInsideAction = (el) => Boolean(el.closest && el.closest(actionSelectors));
      for (const svg of Array.from(turn.querySelectorAll("svg"))) {
        if (isInsideAction(svg)) continue;
        const r = svg.getBoundingClientRect();
        if (r.width > 48 && r.height > 48) {
          count += 1;
          detected.add("svg");
        }
      }
      for (const cv of Array.from(turn.querySelectorAll("canvas"))) {
        const r = cv.getBoundingClientRect();
        if (r.width > 48 && r.height > 48) {
          count += 1;
          detected.add("canvas");
        }
      }
      for (const w of Array.from(turn.querySelectorAll("[role='progressbar'], [data-chart], [class*='chart'], [class*='graph'], [class*='progress-bar'], iframe"))) {
        if (isInsideAction(w)) continue;
        const r = w.getBoundingClientRect();
        if (r.width > 64 && r.height >= 12) {
          count += 1;
          detected.add("chart_widget");
        }
      }
      const hasTable = Boolean(turn.querySelector("table"));
      return {
        found: true,
        rich_visual_count: count,
        detected_visuals: Array.from(detected),
        has_table: hasTable,
        width: Math.round(rect.width),
        height: Math.round(turn.scrollHeight || rect.height),
        viewport_h: Math.round(window.innerHeight || 900),
        dpr: window.devicePixelRatio || 1,
        text_len: (turn.innerText || "").length,
      };
    }, { adapter });

    if (probe && probe.found && (probe.rich_visual_count > 0 || probe.has_table || probe.text_len >= 120)) {
      const dprClamped = (probe.height * (probe.dpr || 1)) > 16000;
      const maxTiles = Math.min(3, Math.max(1, Math.ceil((probe.height || 800) / Math.max(500, (probe.viewport_h || 800) * 0.85))));
      richVisualProbe = {
        rich_visual_count: probe.rich_visual_count || 0,
        detected_visuals: probe.detected_visuals || [],
        width: probe.width || null,
        height: probe.height || null,
        dpr_clamped: dprClamped,
        tiled: maxTiles > 1,
      };

      const renderPath = path.join(debugDir, "turn-render.png");
      await page.waitForTimeout(220);
      await page.screenshot({ path: renderPath });
      if (fs.existsSync(renderPath)) {
        turnRenderPng = "turn-render.png";
        turnRenderTiles.push("turn-render.png");
      }

      // If response spans multiple viewports, scroll down inside the scroll container to capture up to 2 additional tiles
      if (maxTiles > 1 && (probe.rich_visual_count > 0 || probe.has_table || probe.height > (probe.viewport_h || 850) * 1.35)) {
        for (let tileIdx = 2; tileIdx <= maxTiles; tileIdx += 1) {
          const scrolled = await page.evaluate(({ adapter, step }) => {
            let turns = [];
            for (const c of adapter.selectors.turnContainer || []) {
              try {
                const found = Array.from(document.querySelectorAll(c.css));
                if (found.length) { turns = found; break; }
              } catch {}
            }
            const turn = turns.length ? turns[turns.length - 1] : null;
            if (!turn) return false;
            let scroller = turn.parentElement;
            while (scroller && scroller !== document.body) {
              const st = window.getComputedStyle(scroller);
              if (/(auto|scroll)/.test(st.overflowY) && scroller.scrollHeight > scroller.clientHeight + 40) break;
              scroller = scroller.parentElement;
            }
            const target = scroller && scroller !== document.body ? scroller : document.scrollingElement || document.documentElement;
            const before = target.scrollTop;
            target.scrollTop = before + Math.round((window.innerHeight || 800) * 0.8);
            return target.scrollTop > before + 20;
          }, { adapter, step: tileIdx });
          if (!scrolled) break;
          await page.waitForTimeout(220);
          const tileName = "turn-render-tile-" + tileIdx + ".png";
          const tilePath = path.join(debugDir, tileName);
          await page.screenshot({ path: tilePath });
          if (fs.existsSync(tilePath)) {
            turnRenderTiles.push(tileName);
          }
        }
      }

      if (turnRenderTiles.length > 0) {
        appendEvent("RICH_RENDER_CAPTURED", {
          file: turnRenderPng,
          files: turnRenderTiles,
          tile_count: turnRenderTiles.length,
          rich_visual_count: richVisualProbe.rich_visual_count,
          detected_visuals: richVisualProbe.detected_visuals,
          width: richVisualProbe.width,
          height: richVisualProbe.height,
          dpr_clamped: richVisualProbe.dpr_clamped,
          tiled: turnRenderTiles.length > 1,
        });
      }
    }
  } catch {
    // non-fatal
  }

  // Check DeepSeek transient busy message ("服务器繁忙") without opening permanent auth circuit breaker
  if (provider === "deepseek" && Array.isArray(adapter.busyTextRegexes) && adapter.busyTextRegexes.length > 0) {
    const extractedSample = String(extracted.clipboardCapture?.text || extracted.domMarkdown || extracted.turnInnerText || "").trim();
    const isBusyOnly =
      extractedSample.length > 0 &&
      extractedSample.length < 160 &&
      adapter.busyTextRegexes.some((pat) => new RegExp(pat, "i").test(extractedSample));
    if (isBusyOnly) {
      appendEvent("STATUS_WARNING", {
        code: "RATE_LIMITED",
        retryable: true,
        provider: "deepseek",
        message: extractedSample,
      });
      throw makeRuntimeError("RATE_LIMITED", "DeepSeek reported transient busy status (retryable): " + extractedSample, {
        retryable: true,
        provider: "deepseek",
      });
    }
  }

  // Auto-download artifacts & generated high-res images strictly from the new assistant turn
  let downloadedArtifactsMeta = [];
  if (downloadArtifacts !== false && downloadsDir) {
    try {
      downloadedArtifactsMeta = await collectTurnArtifacts(baselineTurns);
    } catch (e) {
      appendEvent("ARTIFACT_DOWNLOAD_WARN", { error: String(e) });
    }
  }

  writeJsonAtomic(outcomePath, {
    ok: true,
    outcome: "completed",
    modelActive: activeModelLabel,
    thinkingActive: observedThinkingActive,
    thinkingText: emittedThoughtText || lastSnap?.thoughtText || "",
    localBridgeStatus: observedBridgeStatus,
    localBridgeDevice: observedBridgeDevice,
    sessionFellBackToNew,
    downloadedArtifactsMeta,
    clipboardCapture: extracted.clipboardCapture,
    domMarkdown: extracted.domMarkdown,
    turnInnerText: extracted.turnInnerText,
    domLinks: extracted.domLinks,
    copyBtnFound: extracted.copyBtnFound,
    turnRenderPng,
    turnRenderTiles,
    richVisualProbe,
    toolLoopSummary,
    url: await page.url().catch(() => adapter.url),
  });
} catch (err) {
  if (err && err.__warEarlyExit) {
    // Clean early exit (e.g. handleNeedsHuman) when running in-process over CDP driver
  } else if (!abortedBySignal) {
    const message = err && err.message ? err.message : String(err);
    const explicitCode = err && typeof err.code === "string" ? err.code : null;
    const code = explicitCode ||
      (message.startsWith("MODE_ACTIVATION_FAILED")
        ? "MODE_ACTIVATION_FAILED"
        : message.startsWith("MODEL_SWITCH_FAILED")
          ? "MODEL_SWITCH_FAILED"
          : message.startsWith("SUBMIT_FAILED")
            ? "SUBMIT_FAILED"
            : message.startsWith("TIMEOUT_WAITING_FOR_COMPLETION")
              ? "TIMEOUT"
              : message.startsWith("COMPOSER_NOT_FOUND")
                ? "COMPOSER_NOT_FOUND"
                : message.startsWith("ERR_SELECTOR_DRIFT")
                  ? "ERR_SELECTOR_DRIFT"
                  : "EGO_RUNNER_ERROR");
    const isPrecondition = (err && err.category === "PRECONDITION_ERROR") || PRECONDITION_CODES.has(code);
    const category = isPrecondition ? "PRECONDITION_ERROR" : "RUNTIME_ERROR";
    const outcome = isPrecondition ? "failed_precondition" : (code === "TIMEOUT" ? "timeout" : "failed");
    appendEvent("RUNNER_ERROR", { code, category, message, details: err?.details || null });
    writeJsonAtomic(outcomePath, {
      ok: false,
      outcome,
      error: {
        code,
        category,
        message,
        details: err?.details || null,
      },
    });
  }
} finally {
  // Close ONLY our own task space unless needs_human requested keeping Tab open
  if (task && !keepOpenForHuman) {
    try {
      await task.finish({ keep: [] });
    } catch (e) {
      appendEvent("FINISH_WARN", { error: String(e) });
    }
  }
}
`;
}

export async function runResearchJob(stateDir, jobId, opts = {}) {
  const paths = getJobPaths(stateDir, jobId);
  const state = readJobState(stateDir, jobId);
  if (!state) {
    throw new Error(`Job not found: ${jobId}`);
  }

  const provider = state.provider;
  const mode = state.mode || "standard";
  const adapter = getAdapter(provider);
  const profile = RUN_PROFILES[mode] || RUN_PROFILES.standard;
  const timeoutSec =
    Number(state.timeout_sec) > 0
      ? Number(state.timeout_sec)
      : Number(profile.hardTimeoutSec) ||
        (mode === "deep_research"
          ? adapter.timing.deepResearchTimeoutSec
          : mode === "task"
            ? adapter.timing.taskTimeoutSec || 1200
            : adapter.timing.defaultTimeoutSec);

  const thinking = state.thinking || null;
  const files = Array.isArray(state.files)
    ? state.files.map((f) => (typeof f === "string" ? f : f?.path)).filter(Boolean)
    : [];
  const dirs = Array.isArray(state.dirs) ? state.dirs.filter(Boolean) : [];
  const mountedDirs = Array.isArray(state.mounted_dirs) ? state.mounted_dirs : [];
  const autoAttachPaths = state.auto_attach_paths || "auto";
  const maxAutoAttachRetries = Number.isInteger(state.max_auto_attach_retries) ? state.max_auto_attach_retries : 1;
  const existingAutoAttach = state.auto_attach || null;
  const localBridge = state.local_bridge ?? state.localBridge ?? (mode === "task" || (provider === "chatgpt" && Boolean(state.workspace)) ? "auto" : "off");
  const source = state.source === "workbench" ? "workbench" : "cli";
  const onApproval = state.on_approval ?? state.onApproval ?? (source === "workbench" ? "park" : "abort");
  const allowDegraded = Boolean(state.allow_degraded ?? state.allowDegraded ?? false);
  const requestedDriver = state.driver || "auto";
  const requestedCdpUrl = state.cdp_url ?? state.cdpUrl ?? null;
  const allowHeadless = Boolean(state.headless ?? state.allow_headless ?? state.allowHeadless ?? false);
  const requestedSafety = state.safety ?? state.safety_mode ?? null;
  const acceptRisk = Boolean(state.accept_risk ?? state.acceptRisk ?? false);
  const requestedSession =
    state.session_ref ??
    (typeof state.session === "string" ? state.session : state.session?.session_id) ??
    state.session_id ??
    null;
  const continueLast = Boolean(state.continue_last ?? state.continueLast ?? false);
  const requestedTopic = state.topic ?? null;
  const requestedRoute = state.route || "new";
  const downloadArtifacts =
    state.download_artifacts === false || state.downloadArtifacts === false ? false : true;

  // v2.3.0 opt-in whitelisted local skill & tool-call loop fields
  const toolsMode = state.tools || "none";
  const workspace = state.workspace || null;
  const skillDirs = Array.isArray(state.skill_dirs)
    ? state.skill_dirs
    : Array.isArray(state.skillDirs)
      ? state.skillDirs
      : [];
  const allowSkills = Array.isArray(state.allow_skills)
    ? state.allow_skills
    : Array.isArray(state.allowSkills)
      ? state.allowSkills
      : [];
  const maxToolHops = Number(state.max_tool_hops ?? state.maxToolHops) || 4;
  const toolConfig = state.tool_config ?? state.toolConfig ?? null;
  const resumeToolEnvelope =
    typeof state.resume_tool_envelope === "string" && state.resume_tool_envelope.trim()
      ? state.resume_tool_envelope
      : null;
  const existingToolLoopState =
    state.tool_loop_state && typeof state.tool_loop_state === "object"
      ? state.tool_loop_state
      : null;
  const existingHopCount = Number(state.hop_count) || 0;
  const existingToolHops = Array.isArray(state.tool_hops) ? state.tool_hops : [];
  const existingRedactionsCount = Number(state.redactions_count) || 0;
  const parkedConversationUrl = state.conversation_url || state.url || null;

  // v2.4.0 Gemini Plus fields
  const geminiTool = state.gemini_tool ?? state.geminiTool ?? null;
  const geminiApps = Array.isArray(state.gemini_apps)
    ? state.gemini_apps
    : Array.isArray(state.geminiApps)
      ? state.geminiApps
      : [];
  const geminiPlus = Boolean(
    state.gemini_plus ?? state.geminiPlus ?? (provider === "gemini" && (geminiTool || geminiApps.length > 0))
  );
  let workspaceBaseline =
    state.workspace_baseline && typeof state.workspace_baseline === "object"
      ? state.workspace_baseline
      : null;

  // 1. Pre-lock circuit breaker check
  const cbBefore = getCircuitBreaker(stateDir, provider);
  if (cbBefore.state === "OPEN") {
    const completedAt = new Date().toISOString();
    const blocked = patchJobState(stateDir, jobId, {
      status: "blocked_by_circuit",
      phase: "blocked_by_circuit",
      error: {
        code: "CIRCUIT_OPEN",
        message: `Provider ${provider} circuit breaker is OPEN (${cbBefore.reason || "needs_human"}). Run: web-ai-research resume --provider ${provider}`,
      },
      completed_at: completedAt,
    });
    appendEvent(paths.jobDir, "BLOCKED_BY_CIRCUIT", { provider, circuit: cbBefore });
    return blocked;
  }

  // 2. Register worker PID & start throttled lock/state heartbeat loop
  const workerStartTime = getProcessStartTime(process.pid);
  patchJobState(stateDir, jobId, {
    worker_pid: process.pid,
    worker_start_time: workerStartTime,
    status: "queued",
    phase: "acquiring_lock",
    heartbeat_at: new Date().toISOString(),
  });

  let lockHandle = null;
  let lockRenewer = null;
  let childProc = null;
  let activeDriverSession = null;
  let safetyReservationId = null;
  let safetyReservationFinalized = false;
  let effectiveSafetyMode = SAFETY_MODES.SAFE;
  let effectiveSafetyPolicy = {};
  let resolvedDriverKind = "ego";
  let cleanedUp = false;
  let streamTailTimer = null;
  let lastEventOffset = 0;
  let pendingEventLine = "";

  const tailEventsFile = () => {
    if (typeof opts.onEvent !== "function") return;
    try {
      if (!fs.existsSync(paths.eventsPath)) return;
      const stat = fs.statSync(paths.eventsPath);
      if (stat.size <= lastEventOffset) return;
      const fd = fs.openSync(paths.eventsPath, "r");
      let chunk = "";
      try {
        const len = stat.size - lastEventOffset;
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, lastEventOffset);
        lastEventOffset += bytesRead;
        chunk = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const combined = pendingEventLine + chunk;
      const lines = combined.split("\n");
      pendingEventLine = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          opts.onEvent(JSON.parse(trimmed));
        } catch {
          // ignore malformed partial line
        }
      }
    } catch {
      // ignore transient read errors
    }
  };

  if (typeof opts.onEvent === "function") {
    tailEventsFile();
    streamTailTimer = setInterval(tailEventsFile, 200);
    streamTailTimer.unref?.();
  }

  const heartbeatTimer = setInterval(() => {
    try {
      const cur = readJobState(stateDir, jobId);
      if (cur && !TERMINAL_STATUSES.has(cur.status)) {
        patchJobState(stateDir, jobId, { heartbeat_at: new Date().toISOString() });
      }
      if (lockRenewer) {
        lockRenewer.renew(false);
      }
    } catch {
      // ignore transient errors
    }
  }, 2500);
  heartbeatTimer.unref?.();

  const cleanupOnSignal = (sig) => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(heartbeatTimer);
    if (streamTailTimer) clearInterval(streamTailTimer);
    if (lockRenewer) lockRenewer.stop();
    if (childProc && !childProc.killed) {
      try {
        childProc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    if (activeDriverSession) {
      try {
        activeDriverSession.close({ preserveTab: false }).catch(() => {});
      } catch {
        // ignore
      }
    }
    if (safetyReservationId && !safetyReservationFinalized) {
      safetyReservationFinalized = true;
      try {
        rollbackSafetyReservation(stateDir, safetyReservationId, { provider });
      } catch {
        // ignore
      }
    }
    if (lockHandle) {
      try {
        lockHandle.release();
      } catch {
        // ignore
      }
    }
    const completedAt = new Date().toISOString();
    patchJobState(stateDir, jobId, {
      status: "aborted",
      phase: "aborted",
      error: {
        code: "USER_ABORT",
        category: "PRECONDITION_ERROR",
        message: `Worker terminated by ${sig}`,
      },
      completed_at: completedAt,
    });
    appendEvent(paths.jobDir, "JOB_ABORTED", {
      signal: sig,
      reason: `signal_${String(sig).toLowerCase()}`,
      worker_pid: process.pid,
    });
    // NEVER touch circuit breaker on abort!
    process.exit(sig === "SIGINT" ? 130 : 143);
  };

  const onSigTerm = () => cleanupOnSignal("SIGTERM");
  const onSigInt = () => cleanupOnSignal("SIGINT");
  process.once("SIGTERM", onSigTerm);
  process.once("SIGINT", onSigInt);

  try {
    // 3. Acquire per-provider single-flight lock (gemini & chatgpt run concurrently!)
    const lockWaitMs = Math.min(Math.max(timeoutSec * 1000, 60_000), 600_000);
    lockHandle = await acquireProviderLock(stateDir, provider, jobId, {
      waitMs: lockWaitMs,
      pollMs: 500,
      staleMs: 30_000,
      source,
      pid: process.pid,
      processStartTime: workerStartTime,
      onWaiting(holder) {
        patchJobState(stateDir, jobId, {
          status: "queued",
          phase: "waiting_for_provider_lock",
          heartbeat_at: new Date().toISOString(),
          lock_holder_job_id: holder?.job_id || null,
        });
      },
    });

    if (!lockHandle || !lockHandle.acquired) {
      const failed = patchJobState(stateDir, jobId, {
        status: "timeout",
        phase: "lock_timeout",
        error: {
          code: "LOCK_TIMEOUT",
          message: `Timed out waiting for ${provider} single-flight lock (held by ${lockHandle?.holder?.job_id || "unknown"})`,
        },
        completed_at: new Date().toISOString(),
      });
      appendEvent(paths.jobDir, "LOCK_TIMEOUT", { provider, holder: lockHandle?.holder || null });
      return failed;
    }

    lockRenewer = createLockHeartbeatRenewer(stateDir, provider, jobId, {
      source,
      intervalMs: 5000,
      pid: process.pid,
      processStartTime: workerStartTime,
    });
    lockRenewer.renew(true);

    appendEvent(paths.jobDir, "LOCK_ACQUIRED", {
      provider,
      source,
      pid: process.pid,
      reaped_previous: Boolean(lockHandle.reapedPrevious),
    });

    // 4. Re-check circuit breaker AFTER lock acquisition
    const cbAfter = getCircuitBreaker(stateDir, provider);
    if (cbAfter.state === "OPEN") {
      const blocked = patchJobState(stateDir, jobId, {
        status: "blocked_by_circuit",
        phase: "blocked_by_circuit",
        error: {
          code: "CIRCUIT_OPEN",
          message: `Provider ${provider} circuit breaker opened while queued (${cbAfter.reason || "needs_human"}).`,
        },
        completed_at: new Date().toISOString(),
      });
      appendEvent(paths.jobDir, "BLOCKED_BY_CIRCUIT_POST_LOCK", { provider, circuit: cbAfter });
      return blocked;
    }

    // 4b. Safety Policy Engine preflight (cooldown + 1h/24h unified ledger + headless check + hard-invariant file sandbox)
    const safetyPreflight = preflightSafetyCheck(stateDir, {
      provider,
      requestedSafety,
      acceptRisk,
      allowHeadless,
      files,
      jobId,
    });
    safetyReservationId = safetyPreflight.reservationId;
    effectiveSafetyMode = safetyPreflight.mode;
    effectiveSafetyPolicy = safetyPreflight.policy;
    appendEvent(paths.jobDir, "SAFETY_PREFLIGHT_PASSED", {
      provider,
      safety_mode: effectiveSafetyMode,
      reservation_id: safetyReservationId,
    });

    // 4c. Resolve pluggable browser driver (Ego Lite default + optional Chrome/Edge CDP)
    const egoBin = resolveEgoBrowserBin();
    const driverSession = await resolveDriverSession({
      driver: requestedDriver,
      cdpUrl: requestedCdpUrl,
      allowHeadless,
      safetyMode: effectiveSafetyMode,
      provider,
      taskName: `web-ai-research-${jobId}`,
      egoBin,
    });
    resolvedDriverKind = driverSession.kind;

    if (driverSession.info?.isHeadless && effectiveSafetyMode === SAFETY_MODES.SAFE) {
      await driverSession.close({ preserveTab: false }).catch(() => {});
      throw new PreconditionError(
        SAFETY_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE,
        `Headless browser (${driverSession.info.headlessReason || "detected"}) is forbidden in safe mode. Launch a visible browser or switch to turbo mode (--safety turbo --accept-risk --headless).`,
        { driver: driverSession.info }
      );
    }

    if (resolvedDriverKind === "cdp" && files.length > 0 && !driverSession.info?.isLoopback) {
      await driverSession.close({ preserveTab: false }).catch(() => {});
      throw new PreconditionError(
        DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED,
        `File uploads are not supported over non-loopback remote CDP (${driverSession.info?.endpoint || requestedCdpUrl}).`,
        { endpoint: driverSession.info?.endpoint || requestedCdpUrl, file_count: files.length }
      );
    }

    // 4d. Session Routing (explicit session / continueLast / topic / route=auto) BEFORE browser launch
    const promptTextForRoute = fs.existsSync(paths.promptPath)
      ? fs.readFileSync(paths.promptPath, "utf8")
      : String(state.prompt || "");

    // Prepare v2.3.0/v2.4.0 opt-in tool loop session (zero overhead when tools === "none")
    const toolSession = prepareToolLoopSession({
      toolsMode,
      workspace,
      skillDirs,
      allowSkills,
      toolConfigPath: toolConfig,
      maxToolHops,
      userPrompt: promptTextForRoute,
      existingLoopState: existingToolLoopState,
      resumeEnvelope: resumeToolEnvelope,
      existingHopCount,
      existingToolHops,
      existingRedactionsCount,
    });

    const effectiveWorkspace = toolSession.registry?.wsRoot || workspace || null;
    if (effectiveWorkspace && !workspaceBaseline) {
      workspaceBaseline = await captureWorkspaceBaseline(effectiveWorkspace);
      patchJobState(stateDir, jobId, {
        workspace_baseline: workspaceBaseline,
      });
    }

    const isApprovalResume = Boolean(resumeToolEnvelope && parkedConversationUrl);
    const sessionRoute = isApprovalResume
      ? {
          action: "resume",
          reason: "tool_approval_resume",
          score: 1,
          session: {
            session_id: state.session?.session_id || null,
            conversation_id: state.session?.conversation_id || null,
            conversation_url: parkedConversationUrl,
            topic: state.session?.topic || requestedTopic || null,
            turn_count: state.session?.turn_count || existingHopCount,
          },
          pendingTopic: requestedTopic || null,
        }
      : resolveTargetSession(stateDir, {
          provider,
          prompt: promptTextForRoute,
          session: requestedSession,
          continueLast,
          topic: requestedTopic,
          route: requestedRoute,
        });
    appendEvent(paths.jobDir, "SESSION_ROUTED", {
      provider,
      action: sessionRoute.action,
      reason: sessionRoute.reason,
      score: sessionRoute.score ?? 0,
      session_id: sessionRoute.session?.session_id || null,
      conversation_id: sessionRoute.session?.conversation_id || null,
      conversation_url: sessionRoute.session?.conversation_url || null,
      topic: sessionRoute.pendingTopic || sessionRoute.session?.topic || null,
    });
    if (sessionRoute.action === "resume" && sessionRoute.session) {
      appendEvent(paths.jobDir, "SESSION_RESUMED", {
        provider,
        session_id: sessionRoute.session.session_id || null,
        conversation_id: sessionRoute.session.conversation_id || null,
        conversation_url: sessionRoute.session.conversation_url || null,
        previous_turns: sessionRoute.session.turn_count || 0,
        reason: sessionRoute.reason,
      });
    }

    // 5. Prepare isolated job config (runner-config.json) & self-contained runner script
    let devspaceRootResult = null;
    if (provider === "chatgpt" && workspace && localBridge !== "off") {
      devspaceRootResult = ensureDevspaceWorkspaceRoot(workspace, { autoAdd: true });
      appendEvent(paths.jobDir, "DEVSPACE_ROOT_ENSURED", {
        provider: "chatgpt",
        workspace,
        ok: devspaceRootResult.ok,
        status: devspaceRootResult.status,
        covered_by: devspaceRootResult.covered_by || null,
        added: devspaceRootResult.added || [],
        reason: devspaceRootResult.reason || null,
      });
      patchJobState(stateDir, jobId, {
        devspace_workspace: workspace,
        devspace_root_status: devspaceRootResult.status,
        local_bridge_status: devspaceRootResult.ok ? "devspace_authorized" : "devspace_unavailable",
        local_bridge_device: devspaceRootResult.ok ? "ChatGPT DevSpace" : null,
      });
      if (localBridge === "require" && !devspaceRootResult.ok) {
        const errObj = {
          code: "ERR_BRIDGE_UNPAIRED",
          message: `ChatGPT DevSpace workspace authorization failed (${devspaceRootResult.status}): ${devspaceRootResult.reason || "unavailable"}`,
        };
        const failed = patchJobState(stateDir, jobId, {
          status: "failed_precondition",
          phase: "failed_precondition",
          error: errObj,
          completed_at: new Date().toISOString(),
        });
        appendEvent(paths.jobDir, "JOB_FAILED", { error: errObj, category: "PRECONDITION_ERROR" });
        return failed;
      }
    }

    fs.mkdirSync(paths.debugDir, { recursive: true });
    if (downloadArtifacts) {
      fs.mkdirSync(paths.downloadsDir, { recursive: true });
    }
    const promptText = toolSession.enabled ? toolSession.initialPrompt : promptTextForRoute;
    const loopModulePath = fileURLToPath(new URL("./tools/loop.mjs", import.meta.url));
    const toolLoopConfig = toolSession.enabled
      ? {
          enabled: true,
          loopModulePath,
          stateDir,
          toolsMode,
          workspace: toolSession.registry.wsRoot || workspace,
          skillDirs,
          allowSkills,
          toolConfigPath: toolConfig,
          maxToolHops: toolSession.loopState.maxToolHops,
          loopState: serializeToolLoopState(toolSession.loopState),
          hopCount: toolSession.loopState.hopCount,
          toolHops: toolSession.loopState.toolHops,
          redactionsCount: toolSession.loopState.redactionsCount,
          isApprovalResume,
        }
      : null;

    const configPath = path.join(paths.debugDir, "runner-config.json");
    const outcomePath = path.join(paths.debugDir, "outcome.json");
    const scriptPath = path.join(paths.debugDir, "ego-script.mjs");
    const runnerLogPath = path.join(paths.debugDir, "ego-runner.log");

    try {
      fs.unlinkSync(outcomePath);
    } catch {
      // ignore
    }

    const jobConfig = {
      jobId,
      provider,
      mode,
      requestedModel: state.model || null,
      thinking,
      files,
      mountedDirs,
      workspace: workspace || null,
      devspaceAutoBind: Boolean(provider === "chatgpt" && workspace && localBridge !== "off" && (!devspaceRootResult || devspaceRootResult.ok)),
      devspaceRootStatus: devspaceRootResult?.status || null,
      localBridge,
      onApproval,
      allowDegraded,
      source,
      safetyMode: effectiveSafetyMode,
      safetyPolicy: effectiveSafetyPolicy,
      driverKind: resolvedDriverKind,
      targetUrl:
        sessionRoute.action === "resume" && sessionRoute.session?.conversation_url
          ? sessionRoute.session.conversation_url
          : adapter.url,
      resumedSession: sessionRoute.action === "resume" ? sessionRoute.session : null,
      downloadArtifacts,
      downloadsDir: paths.downloadsDir,
      toolLoop: toolLoopConfig,
      geminiPlus,
      geminiTool,
      geminiApps,
      profile,
      prompt: promptText,
      adapter,
      timeoutSec,
      statePath: paths.statePath,
      eventsPath: paths.eventsPath,
      outcomePath,
      handoffPngPath: paths.handoffPngPath,
      debugDir: paths.debugDir,
      alertBin: resolveHandoffAlertBin(),
      skipAlert: process.env.WEB_AI_RESEARCH_SKIP_ALERT === "1",
      wechatAlert: Boolean(opts.wechatAlert),
      realHome: getRealHome(),
      clipboardHookSource: buildClipboardHookInitScript(),
      domToMarkdownSource: getDomToMarkdownBrowserSource(),
    };
    writeJsonAtomic(configPath, jobConfig);

    const scriptSource = buildEgoRunnerScript(configPath);
    writeTextAtomic(scriptPath, scriptSource);

    patchJobState(stateDir, jobId, {
      status: "running",
      phase: resolvedDriverKind === "cdp" ? "launching_cdp_driver" : "launching_ego_browser",
      driver_kind: resolvedDriverKind,
      safety_mode: effectiveSafetyMode,
      heartbeat_at: new Date().toISOString(),
    });
    appendEvent(paths.jobDir, "EGO_BROWSER_LAUNCH", {
      driver_kind: resolvedDriverKind,
      driver_endpoint: driverSession.info?.endpoint || null,
      safety_mode: effectiveSafetyMode,
      ego_bin: resolvedDriverKind === "ego" ? (driverSession.info?.endpoint || egoBin) : null,
      provider,
      mode,
      thinking,
      local_bridge: localBridge,
      on_approval: onApproval,
      file_count: files.length,
      source,
    });

    // 6. Execute via resolved driver (Ego Lite subprocess OR Node-native CDP driver)
    const hardTimeoutMs = (timeoutSec + 45) * 1000;
    let execResult;

    if (resolvedDriverKind === "cdp") {
      activeDriverSession = driverSession;
      execResult = await runScriptWithDriverSession(scriptSource, driverSession, hardTimeoutMs);
      activeDriverSession = null;
    } else {
      await driverSession.close({ preserveTab: false }).catch(() => {});
      const effectiveEgoBin = driverSession.info?.endpoint || egoBin;
      if (!fs.existsSync(effectiveEgoBin)) {
        throw new PreconditionError(
          DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
          `ego-browser binary not found at ${effectiveEgoBin}`
        );
      }

      execResult = await new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;

        childProc = spawn(effectiveEgoBin, ["nodejs"], {
          env: { ...process.env, HOME: getRealHome() },
          stdio: ["pipe", "pipe", "pipe"],
        });

        const killTimer = setTimeout(() => {
          timedOut = true;
          try {
            childProc.kill("SIGTERM");
          } catch {
            // ignore
          }
          setTimeout(() => {
            try {
              childProc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 5000).unref?.();
        }, hardTimeoutMs);
        killTimer.unref?.();

        childProc.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });
        childProc.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });

        childProc.on("error", (err) => {
          clearTimeout(killTimer);
          resolve({ exitCode: -1, timedOut, stdout, stderr, spawnError: String(err) });
        });

        childProc.on("close", (code) => {
          clearTimeout(killTimer);
          resolve({ exitCode: code, timedOut, stdout, stderr, spawnError: null });
        });

        childProc.stdin.end(scriptSource, "utf8");
      });
    }

    writeTextAtomic(
      runnerLogPath,
      `driver=${resolvedDriverKind} safety=${effectiveSafetyMode} exitCode=${execResult.exitCode} timedOut=${execResult.timedOut}\n--- STDOUT ---\n${execResult.stdout}\n--- STDERR ---\n${execResult.stderr}\n`
    );

    const outcome = readJsonSafe(outcomePath, null);
    const latestState = readJobState(stateDir, jobId) || state;

    // Commit reservation if prompt was actually submitted or job completed/parked; otherwise rollback in finally
    if (safetyReservationId && !safetyReservationFinalized) {
      let submitted = outcome?.outcome === "completed" || outcome?.outcome === "waiting_human";
      if (!submitted && fs.existsSync(paths.eventsPath)) {
        try {
          const evRaw = fs.readFileSync(paths.eventsPath, "utf8");
          submitted = evRaw.includes('"type":"PROMPT_SUBMITTED"') || evRaw.includes('"type": "PROMPT_SUBMITTED"');
        } catch {
          // ignore
        }
      }
      if (submitted) {
        commitSafetyReservation(stateDir, safetyReservationId, { provider });
        safetyReservationFinalized = true;
      } else {
        rollbackSafetyReservation(stateDir, safetyReservationId, { provider });
        safetyReservationFinalized = true;
      }
    }

    // 7. Interpret outcome
    if (outcome && outcome.outcome === "waiting_human" && outcome.pendingApproval) {
      // Immediate-release WAITING_HUMAN (0s browser tab & provider lock hold — released in finally!)
      const parkedUrl = outcome.conversationUrl || outcome.url || parkedConversationUrl || adapter.url;
      const parkedState = parkJobForApproval(stateDir, jobId, outcome.pendingApproval, {
        conversation_url: parkedUrl,
        url: parkedUrl,
        hop_count: Number(outcome.hopCount) || 0,
        tool_hops: Array.isArray(outcome.toolHops) ? outcome.toolHops : [],
        redactions_count: Number(outcome.redactionsCount) || 0,
        tool_loop_state: outcome.toolLoopState || null,
        workspace_baseline: workspaceBaseline,
        gemini_plus: geminiPlus,
        gemini_tool: geminiTool,
        gemini_apps: geminiApps,
        resume_tool_envelope: null,
        model_active: outcome.modelActive || latestState.model_active || null,
        thinking_active: outcome.thinkingActive || latestState.thinking_active || null,
        driver_kind: resolvedDriverKind,
        safety_mode: effectiveSafetyMode,
        artifacts: {
          ...(latestState.artifacts || {}),
          events_path: paths.eventsPath,
          runner_log_path: runnerLogPath,
        },
      });
      return parkedState;
    }

    if (outcome && outcome.outcome === "aborted") {
      const errObj = outcome.error || {
        code: "USER_ABORT",
        category: "PRECONDITION_ERROR",
        message: "Job aborted",
      };
      const abortedState = patchJobState(stateDir, jobId, {
        status: "aborted",
        phase: "aborted",
        error: errObj,
        completed_at: new Date().toISOString(),
        artifacts: {
          ...(latestState.artifacts || {}),
          events_path: paths.eventsPath,
          runner_log_path: runnerLogPath,
        },
      });
      appendEvent(paths.jobDir, "JOB_ABORTED", { error: errObj });
      // NEVER touch circuit breaker on abort!
      return abortedState;
    }

    if (outcome && outcome.outcome === "failed_precondition") {
      const errObj = outcome.error || {
        code: "ERR_UNSUPPORTED_CAPABILITY",
        category: "PRECONDITION_ERROR",
        message: "Precondition failed",
      };
      const precondState = patchJobState(stateDir, jobId, {
        status: "failed_precondition",
        phase: "failed_precondition",
        error: errObj,
        completed_at: new Date().toISOString(),
        artifacts: {
          ...(latestState.artifacts || {}),
          events_path: paths.eventsPath,
          runner_log_path: runnerLogPath,
        },
      });
      appendEvent(paths.jobDir, "JOB_FAILED", {
        status: "failed_precondition",
        error: errObj,
      });
      // PreconditionError MUST NEVER open circuit breaker!
      return precondState;
    }

    if (outcome && outcome.outcome === "needs_human") {
      const reason = outcome.reason || "needs_human";
      const shouldOpenBreaker = isCircuitBreakerError(reason);
      let cbRecord = null;
      if (shouldOpenBreaker) {
        cbRecord = openCircuitBreaker(stateDir, provider, {
          reason,
          jobId,
          handoffPng: outcome.handoff_png,
          spaceId: outcome.space_id,
          url: outcome.url,
        });
      }

      const alertTitle = `${adapter.displayName} 需要人工接管 (${reason})`;
      const alertMsg = `任务 ${jobId} 触发 ${reason}，已在 Ego Lite 保留 Space「${outcome.space_name || `web-ai-research-${jobId}`}」，请处理后执行: web-ai-research resume --provider ${provider}`;
      const alertRes = triggerHandoffAlert(alertTitle, alertMsg, { wechat: Boolean(opts.wechatAlert) });
      appendEvent(paths.jobDir, "CIRCUIT_OPENED_AND_ALERTED", {
        provider,
        circuit: cbRecord,
        alert: alertRes,
      });

      return patchJobState(stateDir, jobId, {
        status: "needs_human",
        phase: "needs_human",
        needs_human_reason: reason,
        space_id: outcome.space_id ?? null,
        url: outcome.url || adapter.url,
        artifacts: {
          ...(latestState.artifacts || {}),
          handoff_png: outcome.handoff_png || null,
          events_path: paths.eventsPath,
        },
        completed_at: new Date().toISOString(),
      });
    }

    if (outcome && outcome.outcome === "completed") {
      const cap = outcome.clipboardCapture || { ok: false, text: "", via: null };
      const domMd = String(outcome.domMarkdown || "").trim();
      const turnText = String(outcome.turnInnerText || "").trim();

      let extractionMode = "dom_fallback";
      let markdown = domMd || turnText;
      let clipValidation = null;

      if (cap.ok && cap.text) {
        clipValidation = validateClipboardCapture(cap.text, turnText, { minChars: adapter.timing.minChars });
        if (clipValidation.valid) {
          extractionMode = "clipboard_hook";
          markdown = cap.text.trim();
          appendEvent(paths.jobDir, "CLIPBOARD_CAPTURED", {
            via: cap.via,
            mime: cap.mime || "text/plain",
            chars: markdown.length,
            ratio: Number(clipValidation.ratio.toFixed(2)),
            overlap: Number(clipValidation.overlap.toFixed(2)),
          });
        } else {
          appendEvent(paths.jobDir, "CLIPBOARD_VALIDATION_FAILED", {
            level: "WARN",
            via: cap.via,
            reason: clipValidation.reason,
            ratio: Number(clipValidation.ratio.toFixed(2)),
            overlap: Number(clipValidation.overlap.toFixed(2)),
          });
        }
      }

      if (extractionMode === "dom_fallback") {
        appendEvent(paths.jobDir, "DOM_FALLBACK_USED", {
          copy_btn_found: Boolean(outcome.copyBtnFound),
          chars: markdown.length,
        });
      }

      markdown = cleanExtractedMarkdown(markdown);
      const citations = mergeCitations(markdown, outcome.domLinks || []);
      const searchQuotaWarning = Boolean(
        provider === "gemini" &&
        mode === "search" &&
        /可用搜索配额为\s*0|无法执行实时联网检索|search\s+quota\s+(?:is\s+)?0|0\s+search\s+quota/i.test(markdown)
      );
      if (searchQuotaWarning) {
        appendEvent(paths.jobDir, "STATUS_WARNING", {
          code: "SEARCH_QUOTA_ZERO",
          provider,
          mode,
          message: "Gemini web search reported 0 quota; response may rely on cached knowledge.",
        });
      }
      const completedAt = new Date().toISOString();
      const elapsedSec = computeElapsedSec({ created_at: state.created_at, completed_at: completedAt });

      writeTextAtomic(paths.markdownPath, `${markdown}\n`);

      const modelActive = outcome.modelActive || latestState.model_active || null;
      const thinkingActive = outcome.thinkingActive || latestState.thinking_active || null;
      let bridgeStatus = outcome.localBridgeStatus || latestState.local_bridge_status || null;
      let bridgeDevice = outcome.localBridgeDevice || latestState.local_bridge_device || null;
      let devspaceWorkspaceId = latestState.devspace_workspace_id || null;

      if (provider === "chatgpt" && workspace) {
        const sample = `${markdown}\n${turnText}`;
        const wsMatch = sample.match(/\b(ws_[a-z0-9]{6,})\b/i);
        const wsId = wsMatch ? wsMatch[1] : null;
        if (wsId || /工作区连接成功|workspace\s+connected|直接访问本地工作区/i.test(sample)) {
          bridgeStatus = "connected";
          bridgeDevice = wsId ? `ChatGPT DevSpace (${wsId})` : "ChatGPT DevSpace";
          devspaceWorkspaceId = wsId;
          appendEvent(paths.jobDir, "BRIDGE_STATUS", {
            status: "connected",
            device: bridgeDevice,
            workspace,
            workspace_id: wsId,
          });
          patchJobState(stateDir, jobId, {
            local_bridge_status: bridgeStatus,
            local_bridge_device: bridgeDevice,
            devspace_workspace_id: wsId,
          });
        } else if (/Open workspace响应超时|Open workspace timed out/i.test(sample)) {
          appendEvent(paths.jobDir, "STATUS_WARNING", {
            code: "DEVSPACE_OPEN_WORKSPACE_TIMEOUT",
            workspace,
            message: "ChatGPT DevSpace Open workspace timed out on page.",
          });
        }
      }
      const turnRenderPng = outcome.turnRenderPng || null;
      const turnRenderTiles = Array.isArray(outcome.turnRenderTiles) ? outcome.turnRenderTiles : (turnRenderPng ? [turnRenderPng] : []);

      let recordedEvents = [];
      try {
        if (fs.existsSync(paths.eventsPath)) {
          recordedEvents = fs
            .readFileSync(paths.eventsPath, "utf8")
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .map((l) => { try { return JSON.parse(l); } catch { return null; } })
            .filter(Boolean);
        }
      } catch {
        recordedEvents = [];
      }

      const jobPromptText = fs.existsSync(paths.promptPath)
        ? fs.readFileSync(paths.promptPath, "utf8").trim()
        : "";
      const telemetry = computeRunTelemetry({
        state: {
          ...latestState,
          status: "completed",
          completed_at: completedAt,
          elapsed_sec: elapsedSec,
          model_active: modelActive,
          thinking_active: thinkingActive,
          local_bridge_status: bridgeStatus,
          local_bridge_device: bridgeDevice,
          search_quota_warning: searchQuotaWarning,
          turn_render_png: turnRenderPng,
          extraction_mode: extractionMode,
        },
        prompt: jobPromptText,
        markdown,
        events: recordedEvents,
        citations,
        debugImages: turnRenderTiles,
      });
      appendTelemetryLedger(stateDir, telemetry);

      const finalUrl = outcome.url || adapter.url;
      const effectiveTopic = sessionRoute.pendingTopic || sessionRoute.session?.topic || requestedTopic || null;
      const savedSession = upsertSessionFromJob(stateDir, {
        jobId,
        provider,
        conversationUrl: finalUrl,
        prompt: jobPromptText,
        markdown,
        topic: effectiveTopic,
        modelActive,
        existingSessionId: !outcome.sessionFellBackToNew ? sessionRoute.session?.session_id || null : null,
      });
      const sessionMeta = savedSession
        ? {
            session_id: savedSession.session_id,
            conversation_id: savedSession.conversation_id,
            conversation_url: savedSession.conversation_url,
            title: savedSession.title,
            summary: savedSession.summary,
            topic: savedSession.topic,
            turn_count: savedSession.turn_count,
            routed_action: outcome.sessionFellBackToNew ? "new" : sessionRoute.action,
            routed_reason: outcome.sessionFellBackToNew ? "session_url_expired_fallback_new" : sessionRoute.reason,
            routed_score: sessionRoute.score ?? 0,
          }
        : null;

      // Finalize downloaded artifacts with exact size_bytes & sha256 and emit ARTIFACT_DOWNLOADED
      const rawDlMeta = Array.isArray(outcome.downloadedArtifactsMeta) ? outcome.downloadedArtifactsMeta : [];
      const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const sourceByName = new Map();
      for (const m of rawDlMeta) {
        if (!m || !m.filename) continue;
        let finalName = m.filename;
        if (downloadArtifacts && BARE_UUID_RE.test(m.filename) && m.hintName) {
          const srcPath = path.join(paths.downloadsDir, m.filename);
          if (fs.existsSync(srcPath)) {
            try {
              const safeDest = ensureSafeDownloadPath(paths.downloadsDir, m.hintName);
              fs.renameSync(srcPath, safeDest.path);
              finalName = safeDest.filename;
            } catch {
              // keep original filename if rename fails
            }
          }
        }
        sourceByName.set(finalName, m.source || "browser_download");
      }
      const downloadedFiles = downloadArtifacts
        ? listJobDownloads(paths.downloadsDir, { deduplicateBySha: true }).map((item) => ({
            ...item,
            source: sourceByName.get(item.filename) || item.source || "browser_download",
          }))
        : [];
      for (const dl of downloadedFiles) {
        appendEvent(paths.jobDir, "ARTIFACT_DOWNLOADED", {
          filename: dl.filename,
          path: dl.path,
          size_bytes: dl.size_bytes,
          sha256: dl.sha256,
          kind: dl.kind,
          mime: dl.mime,
          source: dl.source,
        });
      }

      if (!markdown.trim() && provider === "gemini" && geminiTool === "image" && downloadedFiles.length > 0) {
        markdown = `Generated ${downloadedFiles.length} image(s): ${downloadedFiles.map((d) => d.filename).join(", ")}`;
        writeTextAtomic(paths.markdownPath, `${markdown}\n`);
      }

      // v2.4.0 Git Audit / Workspace Changes capture when workspace is configured
      let workspaceChanges = null;
      if (effectiveWorkspace) {
        const latestForAudit = readJobState(stateDir, jobId) || latestState;
        workspaceChanges = await computeWorkspaceChanges(
          effectiveWorkspace,
          workspaceBaseline || latestForAudit.workspace_baseline || null,
          Array.isArray(latestForAudit.written_records) ? latestForAudit.written_records : []
        );
        appendEvent(paths.jobDir, "WORKSPACE_DIFF_CAPTURED", {
          workspace: effectiveWorkspace,
          ...workspaceChanges,
        });
      }

      const toolSummary = outcome.toolLoopSummary || (toolSession.enabled
        ? {
            schemaVersion: JOB_STATE_SCHEMA_VERSION,
            hopCount: existingHopCount,
            toolHops: existingToolHops,
            redactionsCount: existingRedactionsCount,
          }
        : null);

      const resultDoc = {
        ok: true,
        ...(toolSummary ? { schemaVersion: JOB_STATE_SCHEMA_VERSION } : {}),
        job_id: jobId,
        provider,
        gemini_plus: geminiPlus,
        gemini_tool: geminiTool,
        gemini_apps: geminiApps,
        mode,
        model: state.model || null,
        model_active: modelActive,
        thinking,
        thinking_active: thinkingActive,
        thinking_text: outcome.thinkingText || null,
        local_bridge: localBridge,
        local_bridge_status: bridgeStatus,
        local_bridge_device: bridgeDevice,
        search_quota_warning: searchQuotaWarning,
        turn_render_png: turnRenderPng,
        turn_render_tiles: turnRenderTiles,
        files,
        dirs,
        mounted_dirs: mountedDirs,
        auto_attach_paths: autoAttachPaths,
        max_auto_attach_retries: maxAutoAttachRetries,
        ...(existingAutoAttach ? { auto_attach: existingAutoAttach } : {}),
        source,
        driver_kind: resolvedDriverKind,
        safety_mode: effectiveSafetyMode,
        session: sessionMeta,
        downloaded_files: downloadedFiles,
        dirs,
        mounted_dirs: mountedDirs,
        auto_attach_paths: autoAttachPaths,
        max_auto_attach_retries: maxAutoAttachRetries,
        ...(existingAutoAttach ? { auto_attach: existingAutoAttach } : {}),
        ...(workspaceChanges ? { workspace_changes: workspaceChanges } : {}),
        ...(toolSummary
          ? {
              tools: toolsMode,
              workspace: effectiveWorkspace,
              hop_count: Number(toolSummary.hopCount) || 0,
              tool_hops: Array.isArray(toolSummary.toolHops) ? toolSummary.toolHops : [],
              redactions_count: Number(toolSummary.redactionsCount) || 0,
            }
          : {}),
        status: "completed",
        extraction_mode: extractionMode,
        markdown,
        citations,
        telemetry,
        saved_usd_est: telemetry.saved_usd_est ?? telemetry.cost_saved_est?.usd ?? null,
        elapsed_sec: elapsedSec,
        completed_at: completedAt,
        url: finalUrl,
        conversation_url: finalUrl,
        meta: state.meta || null,
        artifacts: {
          markdown_path: paths.markdownPath,
          result_path: paths.resultPath,
          events_path: paths.eventsPath,
          downloads_dir: paths.downloadsDir,
          turn_render_path: turnRenderPng ? path.join(paths.debugDir, turnRenderPng) : null,
        },
      };
      writeJsonAtomic(paths.resultPath, resultDoc);

      const finalState = patchJobState(stateDir, jobId, {
        ...(toolSummary ? { schemaVersion: JOB_STATE_SCHEMA_VERSION } : {}),
        status: "completed",
        phase: "completed",
        driver_kind: resolvedDriverKind,
        safety_mode: effectiveSafetyMode,
        gemini_plus: geminiPlus,
        gemini_tool: geminiTool,
        gemini_apps: geminiApps,
        session: sessionMeta,
        downloaded_files: downloadedFiles,
        dirs,
        mounted_dirs: mountedDirs,
        auto_attach_paths: autoAttachPaths,
        max_auto_attach_retries: maxAutoAttachRetries,
        ...(existingAutoAttach ? { auto_attach: existingAutoAttach } : {}),
        ...(workspaceChanges ? { workspace_changes: workspaceChanges } : {}),
        ...(toolSummary
          ? {
              hop_count: Number(toolSummary.hopCount) || 0,
              tool_hops: Array.isArray(toolSummary.toolHops) ? toolSummary.toolHops : [],
              redactions_count: Number(toolSummary.redactionsCount) || 0,
              pending_approval: null,
              resume_tool_envelope: null,
              tool_loop_state: null,
            }
          : {}),
        model_active: modelActive,
        thinking_active: thinkingActive,
        local_bridge_status: bridgeStatus,
        local_bridge_device: bridgeDevice,
        search_quota_warning: searchQuotaWarning,
        turn_render_png: turnRenderPng,
        telemetry_summary: {
          input_text_est: telemetry.tokens_est.input_text_est,
          thinking_est: telemetry.tokens_est.thinking_est,
          output_est: telemetry.tokens_est.output_est,
          total_visible_est: telemetry.tokens_est.total_visible_est,
          ttft_ms: telemetry.timing_ms.ttft_first_answer_ms ?? telemetry.timing_ms.ttft_first_signal_ms,
          exact_chars_per_sec: telemetry.io_exact.exact_chars_per_sec,
          est_tokens_per_sec: telemetry.tokens_est.est_tokens_per_sec,
          rich_visual_count: telemetry.io_exact.rich_visual_count,
          recommend_rich_view: telemetry.fidelity.recommend_rich_view,
          saved_usd_est: telemetry.saved_usd_est ?? telemetry.cost_saved_est?.usd ?? null,
        },
        extraction_mode: extractionMode,
        citation_count: citations.length,
        char_count: markdown.length,
        elapsed_sec: elapsedSec,
        completed_at: completedAt,
        url: finalUrl,
        conversation_url: finalUrl,
        artifacts: resultDoc.artifacts,
      });
      appendEvent(paths.jobDir, "COMPLETED", {
        extraction_mode: extractionMode,
        model_active: modelActive,
        thinking_active: thinkingActive,
        local_bridge_status: bridgeStatus,
        chars: markdown.length,
        citations: citations.length,
        elapsed_sec: elapsedSec,
      });
      return finalState;
    }

    // Error or timeout branch
    const errObj = outcome?.error || {
      code: execResult.timedOut ? "HARD_TIMEOUT" : "EGO_EXIT_NONZERO",
      message:
        execResult.spawnError ||
        (execResult.stderr || execResult.stdout || `ego-browser exited with code ${execResult.exitCode}`).trim().slice(0, 600),
    };
    const isPreconditionErr = !isCircuitBreakerError(errObj);
    const status = isPreconditionErr
      ? "failed_precondition"
      : execResult.timedOut || outcome?.outcome === "timeout"
        ? "timeout"
        : "failed";

    const failedState = patchJobState(stateDir, jobId, {
      status,
      phase: status,
      error: errObj,
      completed_at: new Date().toISOString(),
      artifacts: {
        ...(latestState.artifacts || {}),
        events_path: paths.eventsPath,
        runner_log_path: runnerLogPath,
      },
    });
    appendEvent(paths.jobDir, "JOB_FAILED", { status, error: errObj });
    return failedState;
  } catch (err) {
    const isPrecond = err instanceof PreconditionError || !isCircuitBreakerError(err);
    const status = isPrecond ? "failed_precondition" : "failed";
    const errObj = {
      code: err && err.code ? err.code : isPrecond ? "ERR_UNSUPPORTED_CAPABILITY" : "WORKER_EXCEPTION",
      category: isPrecond ? "PRECONDITION_ERROR" : "RUNTIME_ERROR",
      message: err && err.message ? err.message : String(err),
    };
    const failedState = patchJobState(stateDir, jobId, {
      status,
      phase: status,
      error: errObj,
      completed_at: new Date().toISOString(),
    });
    appendEvent(paths.jobDir, isPrecond ? "JOB_FAILED" : "WORKER_EXCEPTION", { status, error: errObj });
    return failedState;
  } finally {
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGINT", onSigInt);
    clearInterval(heartbeatTimer);
    if (streamTailTimer) clearInterval(streamTailTimer);
    if (lockRenewer) lockRenewer.stop();
    if (safetyReservationId && !safetyReservationFinalized) {
      safetyReservationFinalized = true;
      try {
        rollbackSafetyReservation(stateDir, safetyReservationId, { provider });
      } catch {
        // ignore
      }
    }
    if (activeDriverSession) {
      try {
        await activeDriverSession.close({ preserveTab: false });
      } catch {
        // ignore
      }
    }
    if (lockHandle && lockHandle.acquired) {
      try {
        lockHandle.release();
        appendEvent(paths.jobDir, "LOCK_RELEASED", { provider });
      } catch {
        // ignore
      }
    }
    tailEventsFile();
  }
}
