/**
 * Ego Lite (`ego-browser`) driver wrapper.
 * Zero npm dependencies and zero hardcoded user paths:
 * dynamically resolves `ego-browser` from env, PATH, and platform defaults.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import {
  DRIVER_CAPABILITIES,
  DRIVER_ERROR_CODES,
  EGO_PROBE_TIMEOUT_MS,
} from "./types.mjs";
import { DriverError } from "./cdp-client.mjs";

function isExecutableFile(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(binName, env = process.env) {
  const pathEnv = String(env.PATH || env.Path || "");
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? ["", ".exe", ".cmd", ".bat"]
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve the `ego-browser` executable path dynamically without hardcoded personal paths.
 */
export function resolveEgoBin({ egoBin, env = process.env } = {}) {
  const explicit = [
    egoBin,
    env.WEB_AI_EGO_BIN,
    env.WEB_AI_RESEARCH_EGO_BIN,
  ].filter((v) => typeof v === "string" && v.trim());

  for (const candidate of explicit) {
    const expanded = candidate.trim().startsWith("~/")
      ? path.join(os.homedir(), candidate.trim().slice(2))
      : candidate.trim();
    if (isExecutableFile(expanded)) return path.resolve(expanded);
  }

  const fromPath = findInPath("ego-browser", env);
  if (fromPath) return fromPath;

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const platformCandidates =
    process.platform === "win32"
      ? [
          path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "ego-browser", "ego-browser.exe"),
          path.join(home, ".local", "bin", "ego-browser.exe"),
        ]
      : [
          path.join(home, ".local", "bin", "ego-browser"),
          "/opt/homebrew/bin/ego-browser",
          "/usr/local/bin/ego-browser",
        ];

  for (const candidate of platformCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return null;
}

function parseEgoVersionOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let version = null;
  let chromium = null;
  for (const line of lines) {
    const vMatch = line.match(/^ego-browser\s+([^\s]+)/i);
    if (vMatch) version = vMatch[1];
    const cMatch = line.match(/^chromium\s+([^\s]+)/i);
    if (cMatch) chromium = `Chromium/${cMatch[1]}`;
  }
  return { version, chromium };
}

/**
 * Fast probe (default <= 350ms) to check whether Ego Lite (`ego-browser`) is installed and responsive.
 */
export function probeEgoAvailable({
  egoBin = null,
  timeoutMs = EGO_PROBE_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const binPath = resolveEgoBin({ egoBin, env });
  if (!binPath) {
    return Promise.resolve({
      available: false,
      kind: "ego",
      displayName: "Ego Lite",
      binPath: null,
      version: null,
      browserProduct: null,
      isLoopback: true,
      isHeadless: false,
      error: "ego-browser binary not found in WEB_AI_EGO_BIN, PATH, or default install locations.",
    });
  }

  return new Promise((resolve) => {
    const child = execFile(
      binPath,
      ["--version"],
      {
        timeout: Math.max(100, Number(timeoutMs) || EGO_PROBE_TIMEOUT_MS),
        encoding: "utf8",
        env: { ...env, HOME: env.HOME || os.homedir() },
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            available: false,
            kind: "ego",
            displayName: "Ego Lite",
            binPath,
            version: null,
            browserProduct: null,
            isLoopback: true,
            isHeadless: false,
            error: (stderr || err.message || "ego-browser --version failed").trim(),
          });
          return;
        }
        const parsed = parseEgoVersionOutput(stdout);
        resolve({
          available: true,
          kind: "ego",
          displayName: "Ego Lite",
          binPath,
          version: parsed.version,
          browserProduct: parsed.chromium ? `Ego Lite (${parsed.chromium})` : "Ego Lite",
          isLoopback: true,
          isHeadless: false,
          error: null,
        });
      }
    );
    child.unref?.();
  });
}

/**
 * Execute a self-contained ESM script inside `ego-browser nodejs` via stdin.
 */
export function runViaEgoBrowser({
  scriptSource,
  egoBin = null,
  env = process.env,
  timeoutMs = 240_000,
  onStdout = null,
  onStderr = null,
  onSpawn = null,
} = {}) {
  const binPath = resolveEgoBin({ egoBin, env });
  if (!binPath) {
    return Promise.resolve({
      exitCode: 2,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      spawnError: "ego-browser executable not found.",
      pid: null,
    });
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const child = spawn(binPath, ["nodejs"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env,
        HOME: env.HOME || os.homedir(),
      },
    });

    if (typeof onSpawn === "function") {
      try {
        onSpawn(child);
      } catch {
        // ignore callback errors
      }
    }

    const hardTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 4000);
    }, Math.max(5000, Number(timeoutMs) || 240_000));

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      if (typeof onStdout === "function") onStdout(text);
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (typeof onStderr === "function") onStderr(text);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: 1,
        signal: null,
        timedOut,
        stdout,
        stderr,
        spawnError: err?.message || String(err),
        pid: child.pid ?? null,
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: typeof code === "number" ? code : 1,
        signal: signal || null,
        timedOut,
        stdout,
        stderr,
        spawnError: null,
        pid: child.pid ?? null,
      });
    });

    try {
      child.stdin.write(String(scriptSource || ""), "utf8");
      child.stdin.end();
    } catch {
      // process may already have exited
    }
  });
}

/**
 * Generate an in-process Ego Lite DriverSession/DriverPage adapter snippet for `ego-browser nodejs`.
 * Preserves Ego Lite's native taskSpace, handOff, waitForFileChooser, and CDP session capabilities.
 */
export function generateEgoDriverCode({ taskName = "web-ai-subagent" } = {}) {
  const safeTaskName = JSON.stringify(String(taskName || "web-ai-subagent"));
  return `async function createInProcessEgoDriverSession(opts = {}) {
  const name = opts.taskName || ${safeTaskName};
  const task = await ego.taskSpace({ name });
  const page = await task.newPage();
  const cdpSession = await page.context().newCDPSession(page);
  let preserved = false;

  const driverPage = {
    url: async () => page.url(),
    goto: async (targetUrl, gotoOpts = {}) => {
      await page.goto(targetUrl, {
        waitUntil: gotoOpts.waitUntil || "domcontentloaded",
        timeout: gotoOpts.timeoutMs || 30000,
      });
    },
    installInitHook: async (scriptSource) => {
      await cdpSession.send("Page.addScriptToEvaluateOnNewDocument", { source: scriptSource });
      await page.evaluate((src) => {
        try { (0, eval)(src); } catch {}
      }, scriptSource).catch(() => {});
    },
    evaluate: async (fnOrExpr, ...args) => {
      if (typeof fnOrExpr === "function") {
        if (args.length <= 1) return page.evaluate(fnOrExpr, args[0]);
        return page.evaluate(({ fnSrc, a }) => {
          const fn = (0, eval)("(" + fnSrc + ")");
          return fn(...a);
        }, { fnSrc: fnOrExpr.toString(), a: args });
      }
      return page.evaluate((expr) => (0, eval)(expr), String(fnOrExpr));
    },
    setInputFiles: async (selector, files, fileOpts = {}) => {
      const idx = Number.isInteger(fileOpts.index) && fileOpts.index >= 0 ? fileOpts.index : 0;
      const loc = page.locator(selector).nth(idx);
      await loc.setInputFiles(files);
      return { method: "locator.setInputFiles", count: files.length };
    },
    interceptFileChooser: async (triggerClickFn, files, chooserOpts = {}) => {
      const chooserPromise = page.waitForFileChooser({ timeout: chooserOpts.timeoutMs || 10000 });
      if (typeof triggerClickFn === "function") await triggerClickFn();
      const chooser = await chooserPromise;
      await chooser.setFiles(files);
      return { method: "page.waitForFileChooser", count: files.length };
    },
    focus: async (selector, focusOpts = {}) => {
      await page.locator(selector).first().focus({ timeout: focusOpts.timeoutMs || 5000 });
    },
    trustedClick: async (x, y) => {
      await page.mouse.click(Number(x), Number(y));
    },
    trustedKey: async (key) => {
      await page.keyboard.press(String(key));
    },
    insertText: async (text) => {
      await page.keyboard.insertText(String(text ?? ""));
    },
    screenshot: async (ssOpts = {}) => page.screenshot(ssOpts),
    waitForTimeout: async (ms) => page.waitForTimeout(ms),
    cdp: async (method, params = {}) => cdpSession.send(method, params),
    rawPage: page,
    rawTask: task,
  };

  return {
    kind: "ego",
    info: {
      kind: "ego",
      displayName: "Ego Lite",
      browserProduct: "Ego Lite",
      endpoint: "ego-browser",
      isLoopback: true,
      isHeadless: false,
    },
    page: driverPage,
    task,
    handOff: async (reason) => {
      preserved = true;
      await task.handOff();
      return {
        handedOff: true,
        preserveTab: true,
        spaceId: task.spaceId ?? null,
        spaceName: task.name ?? name,
        message: "Handed off to user in Ego Lite taskSpace (" + (reason || "manual_action") + ").",
      };
    },
    close: async (closeOpts = {}) => {
      const keep = closeOpts.preserveTab !== undefined ? Boolean(closeOpts.preserveTab) : preserved;
      if (!keep) {
        await task.finish({ keep: [] }).catch(() => {});
      }
    },
  };
}`;
}

/**
 * Create an Ego Lite DriverSession descriptor.
 * Because Ego Lite executes automation inside its embedded `ego-browser nodejs` runtime,
 * callers use `session.runScript(...)` / `session.generateDriverCode(...)` (or the proven runner bridge).
 */
export async function createEgoSession({
  egoBin = null,
  taskName = "web-ai-subagent",
  timeoutMs = EGO_PROBE_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const probe = await probeEgoAvailable({ egoBin, timeoutMs, env });
  if (!probe.available) {
    throw new DriverError(
      DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
      `Ego Lite driver unavailable: ${probe.error || "ego-browser not found"}. Install Ego Lite or pass --driver cdp --cdp-url http://127.0.0.1:9222.`,
      { probe }
    );
  }

  return {
    kind: "ego",
    executionModel: "ego-nodejs-subprocess",
    binPath: probe.binPath,
    info: {
      kind: "ego",
      displayName: "Ego Lite",
      browserProduct: probe.browserProduct || "Ego Lite",
      endpoint: probe.binPath,
      isLoopback: true,
      isHeadless: false,
    },
    capabilities: DRIVER_CAPABILITIES.ego,
    page: null,
    runScript: (opts = {}) =>
      runViaEgoBrowser({
        egoBin: probe.binPath,
        env,
        ...opts,
      }),
    generateDriverCode: (opts = {}) =>
      generateEgoDriverCode({
        taskName,
        ...opts,
      }),
    handOff: async (reason) => ({
      handedOff: true,
      preserveTab: true,
      message: `Ego Lite native handOff (${reason || "manual_action"}) is managed by the active Ego taskSpace.`,
    }),
    close: async () => {},
  };
}
