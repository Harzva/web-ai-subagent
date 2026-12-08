/**
 * Frozen Phase-0 contract for pluggable browser drivers (Ego Lite default + zero-dep Node 22 CDP).
 * Shared across src/drivers/*, src/ego-runner.mjs, src/run-spec.mjs, bin/cli.mjs, and src/web-server.mjs.
 */

export const DRIVER_KINDS = Object.freeze({
  AUTO: "auto",
  EGO: "ego",
  CDP: "cdp",
});

export const VALID_DRIVER_KINDS = new Set([
  DRIVER_KINDS.AUTO,
  DRIVER_KINDS.EGO,
  DRIVER_KINDS.CDP,
]);

export const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
export const EGO_PROBE_TIMEOUT_MS = 350;
export const CDP_PROBE_TIMEOUT_MS = 1200;

export const DRIVER_ERROR_CODES = Object.freeze({
  INVALID_DRIVER: "INVALID_DRIVER",
  INVALID_CDP_URL: "INVALID_CDP_URL",
  DRIVER_UNAVAILABLE: "DRIVER_UNAVAILABLE",
  CDP_CONNECT_FAILED: "CDP_CONNECT_FAILED",
  CDP_TARGET_CREATE_FAILED: "CDP_TARGET_CREATE_FAILED",
  CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED: "CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED",
  HEADLESS_FORBIDDEN_IN_SAFE_MODE: "HEADLESS_FORBIDDEN_IN_SAFE_MODE",
  HANDOFF_MANUAL_REQUIRED: "HANDOFF_MANUAL_REQUIRED",
});

export const DRIVER_CAPABILITIES = Object.freeze({
  ego: Object.freeze({
    kind: "ego",
    displayName: "Ego Lite",
    supportsTaskSpace: true,
    supportsNativeHandOff: true,
    supportsBackgroundExecution: true,
    supportsLocalFileUpload: true,
    supportsRemoteFileUpload: false,
  }),
  cdp: Object.freeze({
    kind: "cdp",
    displayName: "Chrome/Edge CDP",
    supportsTaskSpace: false,
    supportsNativeHandOff: false,
    supportsBackgroundExecution: true,
    supportsLocalFileUpload: true,
    supportsRemoteFileUpload: false,
  }),
});

/**
 * Check whether an HTTP/WS URL points to local loopback (127.0.0.1, localhost, ::1).
 */
export function isLoopbackUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Normalize and validate driver selection options from CLI/API/env.
 */
export function normalizeDriverOptions(input = {}, env = process.env) {
  const rawDriver = String(
    input.driver ?? input.browserDriver ?? env.WEB_AI_DRIVER ?? DRIVER_KINDS.AUTO
  )
    .trim()
    .toLowerCase();

  const driver = rawDriver || DRIVER_KINDS.AUTO;
  const rawCdpUrl = String(
    input.cdpUrl ?? input.cdp_url ?? env.WEB_AI_CDP_URL ?? ""
  ).trim();
  const autoCdpDisabled =
    String(env.WEB_AI_AUTO_CDP ?? "1").trim() === "0" ||
    String(env.WEB_AI_AUTO_CDP ?? "").trim().toLowerCase() === "false";
  const allowHeadless = Boolean(input.headless || input.allowHeadless);

  return {
    driver,
    cdpUrl: rawCdpUrl || null,
    autoCdpEnabled: !autoCdpDisabled,
    allowHeadless,
  };
}

/**
 * @typedef {Object} DriverRuntimeInfo
 * @property {"ego"|"cdp"} kind
 * @property {string} displayName
 * @property {string} [browserProduct]
 * @property {string} [endpoint]
 * @property {boolean} isLoopback
 * @property {boolean} isHeadless
 * @property {string} [headlessReason]
 */

/**
 * @typedef {Object} DriverPage
 * @property {() => Promise<string>} url
 * @property {(targetUrl: string, opts?: { timeoutMs?: number }) => Promise<void>} goto
 * @property {(scriptSource: string) => Promise<void>} installInitHook
 * @property {<T = any>(fnOrExpr: string | Function, ...args: any[]) => Promise<T>} evaluate
 * @property {(selector: string, files: string[]) => Promise<{ method: string, count: number }>} setInputFiles
 * @property {(selector: string, opts?: { timeoutMs?: number }) => Promise<void>} focus
 * @property {(x: number, y: number) => Promise<void>} trustedClick
 * @property {(key: string, opts?: { modifiers?: number, code?: string, windowsVirtualKeyCode?: number }) => Promise<void>} trustedKey
 * @property {(text: string) => Promise<void>} insertText
 * @property {(opts?: { path?: string, fullPage?: boolean, clip?: { x: number, y: number, width: number, height: number, scale?: number } }) => Promise<Buffer>} screenshot
 * @property {(method: string, params?: Record<string, any>) => Promise<any>} cdp
 */

/**
 * @typedef {Object} DriverSession
 * @property {"ego"|"cdp"} kind
 * @property {DriverRuntimeInfo} info
 * @property {DriverPage} page
 * @property {(reason: string, opts?: { url?: string }) => Promise<{ handedOff: boolean, preserveTab: boolean, message: string }>} handOff
 * @property {(opts?: { preserveTab?: boolean }) => Promise<void>} close
 */
