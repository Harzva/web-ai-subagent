import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SAFETY_MODES,
  VALID_SAFETY_MODES,
  TURBO_LEASE_TTL_MS,
  SAFETY_ERROR_CODES,
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
} from "./types.mjs";

const MAX_TURBO_LEASE_TTL_MS = 4 * 60 * 60 * 1000; // 4h hard cap even if custom ttlMs passed

function makePreconditionError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

function writeJsonAtomicLocal(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, "w", 0o644);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function readJsonSafeLocal(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function getSafetyStatePath(stateDir) {
  return path.join(stateDir, "safety-state.json");
}

export function getPolicyForMode(mode) {
  return mode === SAFETY_MODES.TURBO ? DEFAULT_TURBO_POLICY : DEFAULT_SAFE_POLICY;
}

/**
 * Read persisted safety-state.json and enforce automatic TTL expiry back to SAFE.
 */
export function getEffectiveSafetyState(stateDir, { nowMs = Date.now() } = {}) {
  const filePath = getSafetyStatePath(stateDir);
  const stored = readJsonSafeLocal(filePath, null);

  if (!stored || stored.mode !== SAFETY_MODES.TURBO) {
    return {
      mode: SAFETY_MODES.SAFE,
      policy: DEFAULT_SAFE_POLICY,
      turbo_lease_expires_at: null,
      turbo_remaining_ms: 0,
      updated_at: stored?.updated_at || null,
      source: stored?.source || "default",
      auto_reverted: false,
    };
  }

  const expiresMs =
    Number.isFinite(Number(stored.turbo_lease_expires_ms))
      ? Number(stored.turbo_lease_expires_ms)
      : Date.parse(stored.turbo_lease_expires_at || "");

  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    const revertedAt = new Date(nowMs).toISOString();
    const reverted = {
      mode: SAFETY_MODES.SAFE,
      accept_risk: false,
      turbo_lease_expires_at: null,
      turbo_lease_expires_ms: null,
      previous_mode: SAFETY_MODES.TURBO,
      auto_reverted_at: revertedAt,
      source: "auto_expiry",
      updated_at: revertedAt,
    };
    try {
      writeJsonAtomicLocal(filePath, reverted);
    } catch {
      // ignore write failure on read-only paths; effective mode is still SAFE
    }
    return {
      mode: SAFETY_MODES.SAFE,
      policy: DEFAULT_SAFE_POLICY,
      turbo_lease_expires_at: null,
      turbo_remaining_ms: 0,
      updated_at: revertedAt,
      source: "auto_expiry",
      auto_reverted: true,
    };
  }

  return {
    mode: SAFETY_MODES.TURBO,
    policy: DEFAULT_TURBO_POLICY,
    turbo_lease_expires_at: new Date(expiresMs).toISOString(),
    turbo_remaining_ms: Math.max(0, expiresMs - nowMs),
    updated_at: stored.updated_at || null,
    source: stored.source || "cli",
    auto_reverted: false,
  };
}

/**
 * Persist safety mode atomically.
 * Switching to TURBO requires explicit acceptRisk: true and sets a 30-minute auto-expiry lease.
 */
export function setSafetyMode(
  stateDir,
  {
    mode,
    acceptRisk = false,
    accept_risk = false,
    ttlMs = TURBO_LEASE_TTL_MS,
    source = "cli",
    nowMs = Date.now(),
  } = {}
) {
  const normalized = String(mode || "").trim().toLowerCase();
  if (!VALID_SAFETY_MODES.has(normalized)) {
    throw makePreconditionError(
      SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
      `Invalid safety mode "${mode || ""}". Expected "safe" or "turbo".`
    );
  }

  const ack = Boolean(acceptRisk || accept_risk);
  if (normalized === SAFETY_MODES.TURBO && !ack) {
    throw makePreconditionError(
      SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED,
      TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
      { required_flag: "--accept-risk", required_field: "accept_risk" }
    );
  }

  const filePath = getSafetyStatePath(stateDir);
  const nowIso = new Date(nowMs).toISOString();

  if (normalized === SAFETY_MODES.TURBO) {
    const rawTtl = Number(ttlMs);
    const effectiveTtl =
      Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(rawTtl, MAX_TURBO_LEASE_TTL_MS)
        : TURBO_LEASE_TTL_MS;
    const expiresMs = nowMs + effectiveTtl;
    const record = {
      mode: SAFETY_MODES.TURBO,
      accept_risk: true,
      turbo_lease_expires_at: new Date(expiresMs).toISOString(),
      turbo_lease_expires_ms: expiresMs,
      ttl_ms: effectiveTtl,
      source: source === "workbench" ? "workbench" : "cli",
      updated_at: nowIso,
    };
    writeJsonAtomicLocal(filePath, record);
    return getEffectiveSafetyState(stateDir, { nowMs });
  }

  const record = {
    mode: SAFETY_MODES.SAFE,
    accept_risk: false,
    turbo_lease_expires_at: null,
    turbo_lease_expires_ms: null,
    source: source === "workbench" ? "workbench" : "cli",
    updated_at: nowIso,
  };
  writeJsonAtomicLocal(filePath, record);
  return getEffectiveSafetyState(stateDir, { nowMs });
}
