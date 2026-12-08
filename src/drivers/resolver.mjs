/**
 * Pluggable browser driver probe and resolver.
 * Default strategy (`auto`):
 *   1. Probe Ego Lite (`ego-browser`) with a 350ms fast probe.
 *   2. If Ego Lite is unavailable and `autoCdpEnabled` (not WEB_AI_AUTO_CDP=0),
 *      probe Chrome/Edge CDP (`cdpUrl || http://127.0.0.1:9222`).
 *   3. If neither is available, throw DRIVER_UNAVAILABLE with actionable setup instructions.
 */

import {
  DEFAULT_CDP_URL,
  DRIVER_CAPABILITIES,
  DRIVER_ERROR_CODES,
  DRIVER_KINDS,
  VALID_DRIVER_KINDS,
  EGO_PROBE_TIMEOUT_MS,
  CDP_PROBE_TIMEOUT_MS,
  normalizeDriverOptions,
} from "./types.mjs";
import {
  DriverError,
  normalizeCdpEndpoint,
  probeCdpEndpoint,
} from "./cdp-client.mjs";
import { createCdpSession } from "./cdp-driver.mjs";
import {
  createEgoSession,
  probeEgoAvailable,
  resolveEgoBin,
  runViaEgoBrowser,
  generateEgoDriverCode,
} from "./ego-driver.mjs";

function buildDriverUnavailableMessage({ requested, cdpUrl, autoCdpEnabled, egoProbe, cdpProbe }) {
  const effectiveCdp = cdpUrl || DEFAULT_CDP_URL;
  const lines = [];
  if (requested === DRIVER_KINDS.EGO) {
    lines.push(`Requested browser driver "ego" (Ego Lite) is unavailable: ${egoProbe?.error || "ego-browser not found"}.`);
  } else if (requested === DRIVER_KINDS.CDP) {
    lines.push(`Requested browser driver "cdp" is unavailable at ${effectiveCdp}: ${cdpProbe?.error || "connection failed"}.`);
  } else {
    lines.push("No available browser driver found (tried Ego Lite" + (autoCdpEnabled ? ` and Chrome/Edge CDP at ${effectiveCdp}` : "; auto-CDP disabled via WEB_AI_AUTO_CDP=0") + ").");
  }
  lines.push("");
  lines.push("How to enable a browser driver:");
  lines.push("  Option 1 (Default — Ego Lite): Install/start Ego Lite and ensure `ego-browser` is in PATH (or set WEB_AI_EGO_BIN).");
  lines.push("  Option 2 (Chrome / Edge CDP): Launch a visible Chrome/Edge instance with remote debugging enabled:");
  lines.push('    macOS: /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.cache/web-ai-subagent-chrome"');
  lines.push('    Linux: google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.cache/web-ai-subagent-chrome"');
  lines.push("    Then pass `--driver cdp --cdp-url " + effectiveCdp + "` (or let `--driver auto` detect it).");
  return lines.join("\n");
}

/**
 * Probe Ego Lite and Chrome/Edge CDP availability for doctor / UI / auto-selection.
 */
export async function probeAvailableDrivers({
  driver,
  cdpUrl,
  autoCdpEnabled,
  egoBin = null,
  env = process.env,
} = {}) {
  const norm = normalizeDriverOptions({ driver, cdpUrl }, env);
  const effectiveAutoCdp =
    autoCdpEnabled !== undefined ? Boolean(autoCdpEnabled) : norm.autoCdpEnabled;
  const effectiveCdpUrl = norm.cdpUrl || DEFAULT_CDP_URL;

  const shouldProbeCdp =
    norm.driver === DRIVER_KINDS.CDP || effectiveAutoCdp;

  const [ego, cdp] = await Promise.all([
    probeEgoAvailable({ egoBin, timeoutMs: EGO_PROBE_TIMEOUT_MS, env }),
    shouldProbeCdp
      ? probeCdpEndpoint(effectiveCdpUrl, { timeoutMs: CDP_PROBE_TIMEOUT_MS })
      : Promise.resolve({
          available: false,
          kind: "cdp",
          displayName: "Chrome/Edge CDP",
          endpoint: effectiveCdpUrl,
          isLoopback: true,
          isHeadless: false,
          skipped: true,
          error: "Auto-CDP probing disabled (WEB_AI_AUTO_CDP=0).",
        }),
  ]);

  let recommended = null;
  if (norm.driver === DRIVER_KINDS.EGO) {
    recommended = ego.available ? DRIVER_KINDS.EGO : null;
  } else if (norm.driver === DRIVER_KINDS.CDP) {
    recommended = cdp.available ? DRIVER_KINDS.CDP : null;
  } else {
    if (ego.available) recommended = DRIVER_KINDS.EGO;
    else if (effectiveAutoCdp && cdp.available) recommended = DRIVER_KINDS.CDP;
  }

  return {
    requested: norm.driver,
    recommended,
    auto_cdp_enabled: effectiveAutoCdp,
    cdp_url: effectiveCdpUrl,
    ego,
    cdp,
    capabilities: DRIVER_CAPABILITIES,
  };
}

/**
 * Resolve and initialize a live DriverSession (either Ego Lite or Chrome/Edge CDP).
 */
export async function resolveDriverSession({
  driver,
  cdpUrl,
  autoCdpEnabled,
  allowHeadless = false,
  safetyMode = "safe",
  provider = "gemini",
  taskName = null,
  egoBin = null,
  timeoutMs = 15000,
  logger = null,
  env = process.env,
} = {}) {
  const norm = normalizeDriverOptions({ driver, cdpUrl, allowHeadless }, env);
  const requested = norm.driver;
  const effectiveAutoCdp =
    autoCdpEnabled !== undefined ? Boolean(autoCdpEnabled) : norm.autoCdpEnabled;
  const effectiveCdpUrl = norm.cdpUrl || DEFAULT_CDP_URL;
  const effectiveAllowHeadless = Boolean(allowHeadless || norm.allowHeadless);
  const effectiveTaskName = taskName || `web-ai-subagent-${provider}`;

  if (!VALID_DRIVER_KINDS.has(requested)) {
    throw new DriverError(
      DRIVER_ERROR_CODES.INVALID_DRIVER,
      `Invalid browser driver "${requested}". Expected "auto", "ego", or "cdp".`,
      { driver: requested }
    );
  }

  if (norm.cdpUrl) {
    // Validate syntax upfront even before probing
    normalizeCdpEndpoint(norm.cdpUrl);
  }

  if (requested === DRIVER_KINDS.EGO) {
    const egoProbe = await probeEgoAvailable({ egoBin, timeoutMs: EGO_PROBE_TIMEOUT_MS, env });
    if (!egoProbe.available) {
      throw new DriverError(
        DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
        buildDriverUnavailableMessage({
          requested,
          cdpUrl: effectiveCdpUrl,
          autoCdpEnabled: effectiveAutoCdp,
          egoProbe,
          cdpProbe: null,
        }),
        { requested, ego: egoProbe }
      );
    }
    logger?.("driver_resolved", { kind: "ego", requested, binPath: egoProbe.binPath });
    return createEgoSession({
      egoBin: egoProbe.binPath,
      taskName: effectiveTaskName,
      env,
    });
  }

  if (requested === DRIVER_KINDS.CDP) {
    const cdpProbe = await probeCdpEndpoint(effectiveCdpUrl, { timeoutMs: CDP_PROBE_TIMEOUT_MS });
    if (!cdpProbe.available) {
      throw new DriverError(
        DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
        buildDriverUnavailableMessage({
          requested,
          cdpUrl: effectiveCdpUrl,
          autoCdpEnabled: effectiveAutoCdp,
          egoProbe: null,
          cdpProbe,
        }),
        { requested, cdp: cdpProbe }
      );
    }
    logger?.("driver_resolved", { kind: "cdp", requested, endpoint: cdpProbe.endpoint });
    return createCdpSession({
      cdpUrl: effectiveCdpUrl,
      safetyMode,
      allowHeadless: effectiveAllowHeadless,
      timeoutMs,
    });
  }

  // requested === "auto": Ego Lite first (350ms fast probe), then optional CDP fallback
  const egoProbe = await probeEgoAvailable({ egoBin, timeoutMs: EGO_PROBE_TIMEOUT_MS, env });
  if (egoProbe.available) {
    logger?.("driver_resolved", { kind: "ego", requested, binPath: egoProbe.binPath });
    return createEgoSession({
      egoBin: egoProbe.binPath,
      taskName: effectiveTaskName,
      env,
    });
  }

  let cdpProbe = null;
  if (effectiveAutoCdp) {
    cdpProbe = await probeCdpEndpoint(effectiveCdpUrl, { timeoutMs: CDP_PROBE_TIMEOUT_MS });
    if (cdpProbe.available) {
      logger?.("driver_resolved", { kind: "cdp", requested, endpoint: cdpProbe.endpoint });
      return createCdpSession({
        cdpUrl: effectiveCdpUrl,
        safetyMode,
        allowHeadless: effectiveAllowHeadless,
        timeoutMs,
      });
    }
  }

  throw new DriverError(
    DRIVER_ERROR_CODES.DRIVER_UNAVAILABLE,
    buildDriverUnavailableMessage({
      requested,
      cdpUrl: effectiveCdpUrl,
      autoCdpEnabled: effectiveAutoCdp,
      egoProbe,
      cdpProbe,
    }),
    { requested, autoCdpEnabled: effectiveAutoCdp, ego: egoProbe, cdp: cdpProbe }
  );
}

export {
  DriverError,
  DRIVER_KINDS,
  DRIVER_ERROR_CODES,
  DRIVER_CAPABILITIES,
  DEFAULT_CDP_URL,
  resolveEgoBin,
  probeEgoAvailable,
  runViaEgoBrowser,
  generateEgoDriverCode,
  createEgoSession,
  probeCdpEndpoint,
  createCdpSession,
};
