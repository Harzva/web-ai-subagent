/**
 * Zero-dependency Node 22+ Chrome DevTools Protocol (CDP) client.
 * Uses native global `fetch` and `WebSocket` only (zero npm dependencies).
 *
 * Isolation guarantee:
 * - Always creates a brand-new isolated tab via Browser-level `Target.createTarget`
 *   + `Target.attachToTarget({ targetId, flatten: true })` (with `PUT /json/new` fallback).
 * - NEVER calls `GET /json/new` (returns HTTP 405 on Chrome 111+).
 * - NEVER attaches to or mutates existing `/json/list` tabs.
 */

import {
  DEFAULT_CDP_URL,
  CDP_PROBE_TIMEOUT_MS,
  DRIVER_ERROR_CODES,
  isLoopbackUrl,
} from "./types.mjs";

const PRECONDITION_DRIVER_CODES = new Set([
  DRIVER_ERROR_CODES.INVALID_DRIVER,
  DRIVER_ERROR_CODES.INVALID_CDP_URL,
  DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
  DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED,
  DRIVER_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE,
]);

export class DriverError extends Error {
  constructor(code, message, details = {}, opts = {}) {
    super(message);
    this.name = "DriverError";
    this.code = code || DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE;
    const isPrecondition =
      opts.category === "PRECONDITION_ERROR" ||
      (opts.category !== "RUNTIME_ERROR" && PRECONDITION_DRIVER_CODES.has(this.code));
    this.category = isPrecondition ? "PRECONDITION_ERROR" : "RUNTIME_ERROR";
    this.exitCode = isPrecondition ? 2 : 1;
    this.details = details;
  }
}

export function normalizeCdpEndpoint(rawEndpoint) {
  const input = String(rawEndpoint || DEFAULT_CDP_URL).trim();
  if (!input) {
    throw new DriverError(
      DRIVER_ERROR_CODES.INVALID_CDP_URL,
      "CDP endpoint URL must be a non-empty string."
    );
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new DriverError(
      DRIVER_ERROR_CODES.INVALID_CDP_URL,
      `Invalid CDP URL "${input}". Expected http(s)://host:port or ws(s)://...`
    );
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:" && proto !== "ws:" && proto !== "wss:") {
    throw new DriverError(
      DRIVER_ERROR_CODES.INVALID_CDP_URL,
      `Unsupported CDP URL protocol "${parsed.protocol}". Expected http:, https:, ws:, or wss:.`
    );
  }
  const isWs = proto === "ws:" || proto === "wss:";
  const httpOrigin = isWs
    ? `${proto === "wss:" ? "https:" : "http:"}//${parsed.host}`
    : parsed.origin;
  return {
    raw: input,
    parsed,
    protocol: proto,
    isWs,
    httpOrigin,
    endpoint: isWs ? parsed.href : parsed.origin,
    isLoopback: isLoopbackUrl(parsed.href),
  };
}

export function detectHeadlessFromVersionMeta(meta = {}) {
  const browser = String(meta.Browser || meta.browserProduct || "");
  const ua = String(meta["User-Agent"] || meta.userAgent || "");
  if (/headlesschrome/i.test(browser)) {
    return { isHeadless: true, headlessReason: `Browser header matched HeadlessChrome (${browser})` };
  }
  if (/headlesschrome/i.test(ua)) {
    return { isHeadless: true, headlessReason: "User-Agent matched HeadlessChrome" };
  }
  return { isHeadless: false, headlessReason: null };
}

function rewriteWsHostIfNeeded(wsUrl, requestedOrigin) {
  if (!wsUrl) return wsUrl;
  try {
    const wsParsed = new URL(wsUrl);
    const reqParsed = new URL(requestedOrigin);
    if (wsParsed.host !== reqParsed.host && isLoopbackUrl(wsParsed.href) && isLoopbackUrl(reqParsed.href)) {
      wsParsed.host = reqParsed.host;
      if (reqParsed.protocol === "https:" && wsParsed.protocol === "ws:") {
        wsParsed.protocol = "wss:";
      }
      return wsParsed.href;
    }
    return wsParsed.href;
  } catch {
    return wsUrl;
  }
}

async function fetchJsonWithTimeout(url, opts = {}) {
  const timeoutMs = Math.max(200, Number(opts.timeoutMs) || CDP_PROBE_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: opts.method || "GET",
      headers: opts.headers || {},
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverCdpEndpoint(rawEndpoint, { timeoutMs = CDP_PROBE_TIMEOUT_MS } = {}) {
  const norm = normalizeCdpEndpoint(rawEndpoint);

  if (norm.isWs) {
    let versionMeta = null;
    try {
      versionMeta = await fetchJsonWithTimeout(`${norm.httpOrigin}/json/version`, {
        timeoutMs: Math.min(timeoutMs, 1000),
      });
    } catch {
      // Optional metadata enrichment when user supplies direct ws(s):// URL
    }
    const browserProduct = versionMeta?.Browser || null;
    const userAgent = versionMeta?.["User-Agent"] || null;
    const headless = detectHeadlessFromVersionMeta(versionMeta || {});
    return {
      endpoint: norm.endpoint,
      httpOrigin: norm.httpOrigin,
      webSocketDebuggerUrl: norm.parsed.href,
      browserProduct,
      userAgent,
      protocolVersion: versionMeta?.["Protocol-Version"] || null,
      isLoopback: norm.isLoopback,
      isHeadless: headless.isHeadless,
      headlessReason: headless.headlessReason,
    };
  }

  let versionMeta;
  try {
    versionMeta = await fetchJsonWithTimeout(`${norm.httpOrigin}/json/version`, { timeoutMs });
  } catch (err) {
    throw new DriverError(
      DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
      `Failed to query CDP endpoint ${norm.httpOrigin}/json/version: ${err?.message || String(err)}`,
      { endpoint: norm.httpOrigin, cause: String(err?.message || err) },
      { category: "RUNTIME_ERROR" }
    );
  }

  const wsUrl = rewriteWsHostIfNeeded(versionMeta?.webSocketDebuggerUrl, norm.httpOrigin);
  if (!wsUrl) {
    throw new DriverError(
      DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
      `CDP endpoint ${norm.httpOrigin}/json/version did not return webSocketDebuggerUrl.`,
      { endpoint: norm.httpOrigin, versionMeta },
      { category: "RUNTIME_ERROR" }
    );
  }

  const headless = detectHeadlessFromVersionMeta(versionMeta);
  return {
    endpoint: norm.httpOrigin,
    httpOrigin: norm.httpOrigin,
    webSocketDebuggerUrl: wsUrl,
    browserProduct: versionMeta.Browser || null,
    userAgent: versionMeta["User-Agent"] || null,
    protocolVersion: versionMeta["Protocol-Version"] || null,
    isLoopback: norm.isLoopback,
    isHeadless: headless.isHeadless,
    headlessReason: headless.headlessReason,
  };
}

function openWebSocket(wsUrl, timeoutMs = 8000) {
  if (typeof globalThis.WebSocket !== "function") {
    throw new DriverError(
      DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
      "Native global WebSocket is unavailable. Node.js >= 22 is required.",
      { nodeVersion: process.version },
      { category: "RUNTIME_ERROR" }
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    try {
      ws = new globalThis.WebSocket(wsUrl);
    } catch (err) {
      reject(
        new DriverError(
          DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
          `Failed to construct WebSocket for ${wsUrl}: ${err?.message || String(err)}`,
          { wsUrl },
          { category: "RUNTIME_ERROR" }
        )
      );
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(
        new DriverError(
          DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
          `Timed out connecting to CDP WebSocket after ${timeoutMs}ms: ${wsUrl}`,
          { wsUrl, timeoutMs },
          { category: "RUNTIME_ERROR" }
        )
      );
    }, Math.max(300, timeoutMs));

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };

    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };
    const onError = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      const reason = ev?.message || ev?.error?.message || "WebSocket connection error";
      reject(
        new DriverError(
          DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
          `CDP WebSocket error (${wsUrl}): ${reason}`,
          { wsUrl, reason },
          { category: "RUNTIME_ERROR" }
        )
      );
    };
    const onClose = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DriverError(
          DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
          `CDP WebSocket closed before opening (code=${ev?.code ?? "unknown"}): ${wsUrl}`,
          { wsUrl, code: ev?.code },
          { category: "RUNTIME_ERROR" }
        )
      );
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

export async function probeCdpEndpoint(rawEndpoint = DEFAULT_CDP_URL, { timeoutMs = CDP_PROBE_TIMEOUT_MS } = {}) {
  let norm;
  try {
    norm = normalizeCdpEndpoint(rawEndpoint);
  } catch (err) {
    return {
      available: false,
      kind: "cdp",
      displayName: "Chrome/Edge CDP",
      endpoint: String(rawEndpoint || ""),
      isLoopback: false,
      isHeadless: false,
      error: err?.message || String(err),
      errorCode: err?.code || DRIVER_ERROR_CODES.INVALID_CDP_URL,
    };
  }

  try {
    const info = await discoverCdpEndpoint(norm.raw, { timeoutMs });
    if (norm.isWs) {
      // Verify live WebSocket reachability for direct ws(s):// endpoints
      const ws = await openWebSocket(info.webSocketDebuggerUrl, timeoutMs);
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    return {
      available: true,
      kind: "cdp",
      displayName: "Chrome/Edge CDP",
      endpoint: info.endpoint,
      webSocketDebuggerUrl: info.webSocketDebuggerUrl,
      browserProduct: info.browserProduct,
      userAgent: info.userAgent,
      isLoopback: info.isLoopback,
      isHeadless: info.isHeadless,
      headlessReason: info.headlessReason,
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      kind: "cdp",
      displayName: "Chrome/Edge CDP",
      endpoint: norm.endpoint,
      isLoopback: norm.isLoopback,
      isHeadless: false,
      error: err?.message || String(err),
      errorCode: err?.code || DRIVER_ERROR_CODES.CDP_CONNECT_FAILED,
    };
  }
}

export class CdpClient {
  constructor(ws, meta = {}) {
    this.ws = ws;
    this.endpoint = meta.endpoint || null;
    this.httpOrigin = meta.httpOrigin || null;
    this.webSocketDebuggerUrl = meta.webSocketDebuggerUrl || null;
    this.browserProduct = meta.browserProduct || null;
    this.userAgent = meta.userAgent || null;
    this.isLoopback = Boolean(meta.isLoopback);
    this.isHeadless = Boolean(meta.isHeadless);
    this.headlessReason = meta.headlessReason || null;

    this.targetId = meta.targetId || null;
    this.sessionId = meta.sessionId || null;
    this.ownsTarget = Boolean(meta.ownsTarget);

    this._nextId = 1;
    this._pending = new Map();
    this._listeners = new Map();
    this._closed = false;

    this._onMessage = (ev) => this._handleMessage(ev);
    this._onClose = (ev) => this._handleDisconnect(`WebSocket closed (code=${ev?.code ?? "unknown"})`);
    this._onError = (ev) => this._handleDisconnect(`WebSocket error (${ev?.message || "unknown"})`);

    this.ws.addEventListener("message", this._onMessage);
    this.ws.addEventListener("close", this._onClose);
    this.ws.addEventListener("error", this._onError);
  }

  get isClosed() {
    return this._closed;
  }

  _handleMessage(ev) {
    let text;
    if (typeof ev?.data === "string") {
      text = ev.data;
    } else if (ev?.data instanceof ArrayBuffer) {
      text = Buffer.from(ev.data).toString("utf8");
    } else if (ArrayBuffer.isView(ev?.data)) {
      text = Buffer.from(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).toString("utf8");
    } else {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(
          `CDP ${entry.method} failed (${msg.error.code ?? "err"}): ${msg.error.message || "Unknown error"}`
        );
        err.cdpCode = msg.error.code;
        err.cdpData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const eventPayload = {
        method: msg.method,
        params: msg.params || {},
        sessionId: msg.sessionId || null,
      };
      this._emit(msg.method, eventPayload);
      this._emit("*", eventPayload);
    }
  }

  _emit(key, payload) {
    const set = this._listeners.get(key);
    if (!set || set.size === 0) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch {
        // isolate listener errors
      }
    }
  }

  _handleDisconnect(reason) {
    if (this._closed) return;
    this._closed = true;
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`CDP connection lost while awaiting ${entry.method}: ${reason}`));
      this._pending.delete(id);
    }
    this._emit("close", { reason });
  }

  on(eventName, handler) {
    if (!this._listeners.has(eventName)) {
      this._listeners.set(eventName, new Set());
    }
    this._listeners.get(eventName).add(handler);
    return () => {
      const set = this._listeners.get(eventName);
      if (set) {
        set.delete(handler);
        if (set.size === 0) this._listeners.delete(eventName);
      }
    };
  }

  waitForEvent(eventName, { sessionId = undefined, timeoutMs = 15000, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      if (this._closed) {
        reject(new Error(`Cannot wait for ${eventName}: CDP client is closed.`));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        unsubEvent();
        unsubClose();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${eventName}`));
      }, Math.max(50, timeoutMs));
      timer.unref?.();

      const unsubEvent = this.on(eventName, (ev) => {
        if (settled) return;
        if (sessionId !== undefined && ev.sessionId !== sessionId) return;
        if (predicate && !predicate(ev.params, ev)) return;
        settled = true;
        clearTimeout(timer);
        unsubEvent();
        unsubClose();
        resolve(ev);
      });

      const unsubClose = this.on("close", ({ reason }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubEvent();
        unsubClose();
        reject(new Error(`CDP client closed while waiting for ${eventName}: ${reason}`));
      });
    });
  }

  send(method, params = {}, opts = {}) {
    if (this._closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP WebSocket is not open (cannot send ${method}).`));
    }
    const id = this._nextId++;
    const timeoutMs = Math.max(500, Number(opts.timeoutMs) || 30000);
    const payload = { id, method, params: params || {} };
    const effectiveSessionId =
      opts.sessionId !== undefined ? opts.sessionId : opts.browserLevel ? null : this.sessionId;
    if (effectiveSessionId) {
      payload.sessionId = effectiveSessionId;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async activateTarget() {
    if (this.targetId && this.sessionId) {
      await this.send("Target.activateTarget", { targetId: this.targetId }, { browserLevel: true, timeoutMs: 5000 }).catch(() => {});
    }
    await this.send("Page.bringToFront", {}, { timeoutMs: 5000 }).catch(() => {});
  }

  async close({ preserveTab = false } = {}) {
    if (this._closed) return;
    if (!preserveTab && this.ownsTarget && this.targetId) {
      try {
        if (this.sessionId) {
          await this.send(
            "Target.closeTarget",
            { targetId: this.targetId },
            { browserLevel: true, timeoutMs: 4000 }
          );
        } else {
          await this.send("Page.close", {}, { timeoutMs: 4000 });
        }
      } catch {
        // Best-effort cleanup if target already closed
      }
    }

    this._closed = true;
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`CDP client closed before ${entry.method} completed.`));
      this._pending.delete(id);
    }
    this._emit("close", { reason: "closed" });
    this._listeners.clear();
    try {
      this.ws.removeEventListener("message", this._onMessage);
      this.ws.removeEventListener("close", this._onClose);
      this.ws.removeEventListener("error", this._onError);
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Connect to a CDP browser endpoint and allocate a brand-new isolated tab.
 * Never calls GET /json/new and never touches pre-existing /json/list tabs.
 */
export async function connectCdpTarget({ cdpUrl = DEFAULT_CDP_URL, timeoutMs = 12000 } = {}) {
  const discovered = await discoverCdpEndpoint(cdpUrl, { timeoutMs });
  const browserWs = await openWebSocket(discovered.webSocketDebuggerUrl, timeoutMs);
  const client = new CdpClient(browserWs, {
    ...discovered,
    ownsTarget: false,
  });

  // Primary path: Browser-level Target.createTarget + flattened Target.attachToTarget
  try {
    const created = await client.send(
      "Target.createTarget",
      { url: "about:blank" },
      { browserLevel: true, timeoutMs }
    );
    const targetId = created?.targetId;
    if (!targetId) {
      throw new Error("Target.createTarget returned no targetId");
    }
    const attached = await client.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { browserLevel: true, timeoutMs }
    );
    const sessionId = attached?.sessionId;
    if (!sessionId) {
      await client
        .send("Target.closeTarget", { targetId }, { browserLevel: true, timeoutMs: 3000 })
        .catch(() => {});
      throw new Error("Target.attachToTarget returned no sessionId");
    }
    client.targetId = targetId;
    client.sessionId = sessionId;
    client.ownsTarget = true;
    return client;
  } catch (createErr) {
    // Fallback path: PUT /json/new (NEVER GET /json/new, which returns 405 on Chrome 111+)
    if (discovered.httpOrigin) {
      try {
        const createdTab = await fetchJsonWithTimeout(
          `${discovered.httpOrigin}/json/new?about:blank`,
          { method: "PUT", timeoutMs }
        );
        const targetId = createdTab?.id;
        if (targetId) {
          // Try attaching on the existing browser WS first
          try {
            const attached = await client.send(
              "Target.attachToTarget",
              { targetId, flatten: true },
              { browserLevel: true, timeoutMs }
            );
            if (attached?.sessionId) {
              client.targetId = targetId;
              client.sessionId = attached.sessionId;
              client.ownsTarget = true;
              return client;
            }
          } catch {
            // Fall through to direct page-level WS for the newly created tab
          }

          const tabWsUrl = rewriteWsHostIfNeeded(
            createdTab.webSocketDebuggerUrl,
            discovered.httpOrigin
          );
          if (tabWsUrl) {
            await client.close({ preserveTab: true }).catch(() => {});
            const tabWs = await openWebSocket(tabWsUrl, timeoutMs);
            return new CdpClient(tabWs, {
              ...discovered,
              webSocketDebuggerUrl: tabWsUrl,
              targetId,
              sessionId: null,
              ownsTarget: true,
            });
          }
        }
      } catch (putErr) {
        await client.close({ preserveTab: true }).catch(() => {});
        throw new DriverError(
          DRIVER_ERROR_CODES.CDP_TARGET_CREATE_FAILED,
          `Failed to create isolated CDP tab via Target.createTarget (${createErr?.message}) and PUT /json/new (${putErr?.message}).`,
          {
            endpoint: discovered.endpoint,
            createTargetError: createErr?.message || String(createErr),
            putJsonNewError: putErr?.message || String(putErr),
          },
          { category: "RUNTIME_ERROR" }
        );
      }
    }

    await client.close({ preserveTab: true }).catch(() => {});
    throw new DriverError(
      DRIVER_ERROR_CODES.CDP_TARGET_CREATE_FAILED,
      `Failed to create isolated CDP tab on ${discovered.endpoint}: ${createErr?.message || String(createErr)}`,
      { endpoint: discovered.endpoint, cause: createErr?.message || String(createErr) },
      { category: "RUNTIME_ERROR" }
    );
  }
}
