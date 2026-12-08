/**
 * Zero-dependency Chrome/Edge CDP Driver implementing DriverSession & DriverPage
 * from src/drivers/types.mjs.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CDP_URL,
  DRIVER_CAPABILITIES,
  DRIVER_ERROR_CODES,
} from "./types.mjs";
import { connectCdpTarget, DriverError } from "./cdp-client.mjs";

const KEY_DEFINITIONS = Object.freeze({
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, text: "" },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, text: "" },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46, text: "" },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, text: "" },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, text: "" },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, text: "" },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, text: "" },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, text: "" },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36, text: "" },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35, text: "" },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
});

const MODIFIER_BITS = Object.freeze({
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
});

function resolveKeySpec(rawKey, opts = {}) {
  let modifiers = Number(opts.modifiers) || 0;
  let keyPart = String(rawKey || "");

  if (keyPart.includes("+") && keyPart.length > 1) {
    const parts = keyPart.split("+").map((p) => p.trim()).filter(Boolean);
    keyPart = parts.pop() || "";
    for (const mod of parts) {
      const bit = MODIFIER_BITS[mod.toLowerCase()];
      if (bit) modifiers |= bit;
    }
  }

  const preset = KEY_DEFINITIONS[keyPart];
  if (preset) {
    return {
      key: preset.key,
      code: opts.code || preset.code,
      windowsVirtualKeyCode: opts.windowsVirtualKeyCode ?? preset.windowsVirtualKeyCode,
      modifiers,
      text: modifiers & (2 | 4) ? "" : preset.text,
    };
  }

  if (keyPart.length === 1) {
    const upper = keyPart.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    const code = opts.code || (isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : "");
    return {
      key: keyPart,
      code,
      windowsVirtualKeyCode: opts.windowsVirtualKeyCode ?? charCode,
      modifiers,
      text: modifiers & (2 | 4) ? "" : keyPart,
    };
  }

  return {
    key: keyPart,
    code: opts.code || keyPart,
    windowsVirtualKeyCode: opts.windowsVirtualKeyCode ?? 0,
    modifiers,
    text: "",
  };
}

function formatEvaluateError(exceptionDetails) {
  const desc =
    exceptionDetails?.exception?.description ||
    exceptionDetails?.exception?.value ||
    exceptionDetails?.text ||
    "Runtime.evaluate threw an exception";
  return new Error(String(desc));
}

function serializeEvalExpression(fnOrExpr, args) {
  if (typeof fnOrExpr === "function") {
    const serializedArgs = args
      .map((arg) => (arg === undefined ? "undefined" : JSON.stringify(arg)))
      .join(", ");
    return `(${fnOrExpr.toString()})(${serializedArgs})`;
  }
  const expr = String(fnOrExpr);
  if (args.length === 0) return expr;
  const serializedArgs = args
    .map((arg) => (arg === undefined ? "undefined" : JSON.stringify(arg)))
    .join(", ");
  return `(${expr})(${serializedArgs})`;
}

/**
 * Build a DriverPage backed by an attached CdpClient.
 */
export function createCdpPage(client, runtimeInfo) {
  async function cdp(method, params = {}, opts = {}) {
    return client.send(method, params, opts);
  }

  async function evaluate(fnOrExpr, ...args) {
    const expression = serializeEvalExpression(fnOrExpr, args);
    const res = await cdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw formatEvaluateError(res.exceptionDetails);
    }
    return res?.result?.value;
  }

  async function url() {
    const current = await evaluate("window.location.href");
    return String(current || "");
  }

  async function goto(targetUrl, { timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    const navWaitMs = Math.min(4000, Math.max(1000, timeoutMs));

    let unsubDom = null;
    let unsubLoad = null;
    let raceTimer = null;
    const navSignalPromise = new Promise((resolve) => {
      const done = () => {
        if (raceTimer) clearTimeout(raceTimer);
        if (unsubDom) unsubDom();
        if (unsubLoad) unsubLoad();
        resolve();
      };
      unsubDom = client.on("Page.domContentEventFired", (ev) => {
        if (ev.sessionId === client.sessionId) done();
      });
      unsubLoad = client.on("Page.loadEventFired", (ev) => {
        if (ev.sessionId === client.sessionId) done();
      });
      raceTimer = setTimeout(done, navWaitMs);
      raceTimer.unref?.();
    });

    const nav = await cdp("Page.navigate", { url: String(targetUrl) }, { timeoutMs });
    if (nav?.errorText) {
      if (raceTimer) clearTimeout(raceTimer);
      if (unsubDom) unsubDom();
      if (unsubLoad) unsubLoad();
      throw new Error(`CDP Page.navigate failed for ${targetUrl}: ${nav.errorText}`);
    }

    await navSignalPromise;

    while (Date.now() < deadline) {
      try {
        const ready = await evaluate("document.readyState");
        if (ready === "interactive" || ready === "complete") {
          return;
        }
      } catch {
        // Execution context may still be swapping during navigation
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  /**
   * Dual-inject init script:
   * 1. Page.addScriptToEvaluateOnNewDocument (persists across navigations/reloads)
   * 2. Idempotent Runtime.evaluate in the current frame (active immediately without reload)
   */
  async function installInitHook(scriptSource) {
    const source = String(scriptSource || "");
    if (!source) return;
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source });
    try {
      const res = await cdp("Runtime.evaluate", {
        expression: source,
        awaitPromise: false,
        returnByValue: false,
      });
      if (res?.exceptionDetails) {
        throw formatEvaluateError(res.exceptionDetails);
      }
    } catch {
      // Current document may still be about:blank or transitioning; new-document hook is installed
    }
  }

  async function interceptFileChooser(triggerClickFn, files, { timeoutMs = 10000 } = {}) {
    const fileList = Array.isArray(files) ? files.map((f) => path.resolve(String(f))) : [];
    if (!runtimeInfo.isLoopback && fileList.length > 0) {
      throw new DriverError(
        DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED,
        `Refusing file upload over non-loopback CDP endpoint (${runtimeInfo.endpoint}). Local file paths are unavailable to remote browsers.`,
        { endpoint: runtimeInfo.endpoint, count: fileList.length }
      );
    }

    await cdp("Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      const chooserPromise = client.waitForEvent("Page.fileChooserOpened", {
        sessionId: client.sessionId,
        timeoutMs,
      });
      if (typeof triggerClickFn === "function") {
        await triggerClickFn();
      }
      const ev = await chooserPromise;
      const backendNodeId = ev?.params?.backendNodeId;
      if (typeof backendNodeId !== "number") {
        throw new Error("Page.fileChooserOpened did not provide backendNodeId");
      }
      await cdp("DOM.setFileInputFiles", {
        backendNodeId,
        files: fileList,
      });
      return { method: "Page.fileChooserOpened", count: fileList.length };
    } finally {
      await cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
    }
  }

  async function setInputFiles(selector, files, opts = {}) {
    const fileList = Array.isArray(files) ? files.map((f) => path.resolve(String(f))) : [];
    if (!runtimeInfo.isLoopback && fileList.length > 0) {
      throw new DriverError(
        DRIVER_ERROR_CODES.CDP_REMOTE_FILE_UPLOAD_UNSUPPORTED,
        `Refusing file upload over non-loopback CDP endpoint (${runtimeInfo.endpoint}). Local file paths are unavailable to remote browsers.`,
        { endpoint: runtimeInfo.endpoint, count: fileList.length }
      );
    }

    const index = Number.isInteger(opts.index) && opts.index >= 0 ? opts.index : 0;
    const selectorJson = JSON.stringify(String(selector || 'input[type="file"]'));
    let directError = null;

    try {
      const evalRes = await cdp("Runtime.evaluate", {
        expression: `(() => {
          const list = document.querySelectorAll(${selectorJson});
          return list[${index}] || null;
        })()`,
        returnByValue: false,
      });
      const objectId = evalRes?.result?.objectId;
      if (objectId) {
        try {
          await cdp("DOM.setFileInputFiles", {
            objectId,
            files: fileList,
          });
          return { method: "DOM.setFileInputFiles", count: fileList.length };
        } finally {
          await cdp("Runtime.releaseObject", { objectId }).catch(() => {});
        }
      }
      directError = new Error(`No element matched selector ${selector} at index ${index}`);
    } catch (err) {
      directError = err;
    }

    if (typeof opts.triggerClickFn === "function") {
      return interceptFileChooser(opts.triggerClickFn, fileList, {
        timeoutMs: opts.timeoutMs || 10000,
      });
    }

    throw directError || new Error(`Failed to set input files for selector ${selector}`);
  }

  async function focus(selector, { timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + Math.max(200, timeoutMs);
    const selectorJson = JSON.stringify(String(selector));
    while (Date.now() < deadline) {
      const evalRes = await cdp("Runtime.evaluate", {
        expression: `(() => {
          const el = document.querySelector(${selectorJson});
          if (!el) return null;
          try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
          return el;
        })()`,
        returnByValue: false,
      });
      const objectId = evalRes?.result?.objectId;
      if (objectId) {
        try {
          await cdp("DOM.focus", { objectId }).catch(() => {});
          await cdp("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: "function() { if (typeof this.focus === 'function') this.focus(); }",
          }).catch(() => {});
          return;
        } finally {
          await cdp("Runtime.releaseObject", { objectId }).catch(() => {});
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting to focus selector: ${selector}`);
  }

  async function trustedClick(x, y, { button = "left", clickCount = 1 } = {}) {
    const cx = Number(x);
    const cy = Number(y);
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: cx,
      y: cy,
      buttons: 0,
    });
    await cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: cx,
      y: cy,
      button,
      buttons: button === "right" ? 2 : 1,
      clickCount,
    });
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: cx,
      y: cy,
      button,
      buttons: 0,
      clickCount,
    });
  }

  async function trustedKey(key, opts = {}) {
    const spec = resolveKeySpec(key, opts);
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
      modifiers: spec.modifiers,
    };

    if (spec.text) {
      await cdp("Input.dispatchKeyEvent", {
        ...base,
        type: "keyDown",
        text: spec.text,
        unmodifiedText: spec.text,
      });
    } else {
      await cdp("Input.dispatchKeyEvent", {
        ...base,
        type: "rawKeyDown",
      });
    }

    await cdp("Input.dispatchKeyEvent", {
      ...base,
      type: "keyUp",
    });
  }

  async function insertText(text) {
    await cdp("Input.insertText", { text: String(text ?? "") });
  }

  async function screenshot(opts = {}) {
    const params = {
      format: "png",
    };
    if (opts.fullPage) {
      params.captureBeyondViewport = true;
    }
    if (opts.clip && typeof opts.clip === "object") {
      params.clip = {
        x: Number(opts.clip.x) || 0,
        y: Number(opts.clip.y) || 0,
        width: Math.max(1, Number(opts.clip.width) || 1),
        height: Math.max(1, Number(opts.clip.height) || 1),
        scale: Number(opts.clip.scale) || 1,
      };
    }
    const res = await cdp("Page.captureScreenshot", params);
    const buf = Buffer.from(res?.data || "", "base64");
    if (opts.path) {
      const outPath = path.resolve(String(opts.path));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
    }
    return buf;
  }

  async function waitForTimeout(ms) {
    await new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
  }

  return {
    url,
    goto,
    installInitHook,
    evaluate,
    setInputFiles,
    interceptFileChooser,
    focus,
    trustedClick,
    trustedKey,
    insertText,
    screenshot,
    waitForTimeout,
    cdp,
  };
}

/**
 * Create an isolated Chrome/Edge CDP DriverSession.
 *
 * Headless detection uses ONLY:
 * 1. /json/version Browser / User-Agent containing HeadlessChrome
 * 2. window.outerWidth === 0
 * (NEVER uses navigator.webdriver, which false-positives on headed Chrome.)
 */
export async function createCdpSession({
  cdpUrl = DEFAULT_CDP_URL,
  endpoint = null,
  safetyMode = "safe",
  allowHeadless = false,
  enforceHeadlessGuard = true,
  timeoutMs = 15000,
} = {}) {
  const targetEndpoint = cdpUrl || endpoint || DEFAULT_CDP_URL;
  const client = await connectCdpTarget({ cdpUrl: targetEndpoint, timeoutMs });

  try {
    await client.send("Page.enable", {}, { timeoutMs });
    await client.send("Runtime.enable", {}, { timeoutMs });
    await client.send("DOM.enable", {}, { timeoutMs });
    await client.send("Network.enable", {}, { timeoutMs: 5000 }).catch(() => {});

    let isHeadless = Boolean(client.isHeadless);
    let headlessReason = client.headlessReason || null;

    if (!isHeadless) {
      try {
        const winProbe = await client.send("Runtime.evaluate", {
          expression: "({ outerWidth: window.outerWidth, outerHeight: window.outerHeight })",
          returnByValue: true,
        });
        const outerWidth = winProbe?.result?.value?.outerWidth;
        if (outerWidth === 0) {
          isHeadless = true;
          headlessReason = "window.outerWidth === 0";
        }
      } catch {
        // Non-fatal if blank page window dimensions are temporarily unavailable
      }
    }

    const info = {
      kind: "cdp",
      displayName: "Chrome/Edge CDP",
      browserProduct: client.browserProduct || null,
      endpoint: client.endpoint,
      isLoopback: client.isLoopback,
      isHeadless,
      ...(headlessReason ? { headlessReason } : {}),
    };

    if (enforceHeadlessGuard && isHeadless && (safetyMode === "safe" || !allowHeadless)) {
      await client.close({ preserveTab: false }).catch(() => {});
      throw new DriverError(
        DRIVER_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE,
        safetyMode === "safe"
          ? `Headless Chrome/Edge (${headlessReason || "detected"}) is forbidden in Safe mode. Launch a visible headed browser or unlock Turbo mode with --headless.`
          : `Headless Chrome/Edge (${headlessReason || "detected"}) requires explicit --headless opt-in.`,
        { info, safetyMode, allowHeadless }
      );
    }

    const page = createCdpPage(client, info);
    let preserveOnClose = false;

    async function handOff(reason, opts = {}) {
      preserveOnClose = true;
      await client.activateTarget();
      const targetUrl = opts.url || (await page.url().catch(() => ""));
      return {
        handedOff: true,
        preserveTab: true,
        message: `Manual action required (${reason || "verification"}) in Chrome/Edge CDP tab${targetUrl ? ` (${targetUrl})` : ""}. The isolated tab has been brought to front and preserved; complete the check manually and resume.`,
      };
    }

    async function close(opts = {}) {
      const preserveTab =
        opts.preserveTab !== undefined ? Boolean(opts.preserveTab) : preserveOnClose;
      await client.close({ preserveTab });
    }

    return {
      kind: "cdp",
      info,
      capabilities: DRIVER_CAPABILITIES.cdp,
      page,
      client,
      handOff,
      close,
    };
  } catch (err) {
    await client.close({ preserveTab: false }).catch(() => {});
    throw err;
  }
}
