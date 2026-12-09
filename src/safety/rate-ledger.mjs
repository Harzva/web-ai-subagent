import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SAFETY_MODES,
  SAFETY_LEDGER_SCHEMA_VERSION,
  SAFETY_ERROR_CODES,
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
} from "./types.mjs";

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const PENDING_STALE_MS = 15 * 60 * 1000;
const LEDGER_LOCK_STALE_MS = 10_000;
const KNOWN_PROVIDERS = ["gemini", "chatgpt", "deepseek", "claude"];

function makePreconditionError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

function isPidAliveLocal(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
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

export function getRateLedgerPath(stateDir) {
  return path.join(stateDir, "rate-ledger.json");
}

function getLedgerLockPath(stateDir) {
  return path.join(stateDir, "locks", "rate-ledger.lock");
}

function sleepSyncMs(ms) {
  const shared = new SharedArrayBuffer(4);
  const view = new Int32Array(shared);
  Atomics.wait(view, 0, 0, Math.max(1, ms));
}

function withLedgerLock(stateDir, fn) {
  const lockPath = getLedgerLockPath(stateDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + 5000;
  let acquired = false;

  while (Date.now() < deadline) {
    let fd;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o644);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      acquired = true;
      break;
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      if (!err || err.code !== "EEXIST") throw err;

      // Reap stale ledger lock if owner PID is dead or older than 10s
      const cur = readJsonSafeLocal(lockPath, null);
      let isStale = false;
      if (!cur) {
        try {
          const st = fs.statSync(lockPath);
          isStale = Date.now() - st.mtimeMs > 3000;
        } catch {
          isStale = true;
        }
      } else if (!isPidAliveLocal(cur.pid) || (Number.isFinite(cur.ts) && Date.now() - cur.ts > LEDGER_LOCK_STALE_MS)) {
        isStale = true;
      }

      if (isStale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // another process may have removed it
        }
        continue;
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

function ensureProviderBucket(ledger, provider) {
  if (!ledger.providers || typeof ledger.providers !== "object") {
    ledger.providers = {};
  }
  if (!ledger.providers[provider] || typeof ledger.providers[provider] !== "object") {
    ledger.providers[provider] = {
      timestamps: [],
      last_cooldown_ms: null,
      pending: {},
    };
  }
  const bucket = ledger.providers[provider];
  if (!Array.isArray(bucket.timestamps)) bucket.timestamps = [];
  if (!bucket.pending || typeof bucket.pending !== "object") bucket.pending = {};
  return bucket;
}

function pruneProviderBucket(bucket, nowMs) {
  const cutoff24h = nowMs - ONE_DAY_MS;
  bucket.timestamps = bucket.timestamps
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t > cutoff24h && t <= nowMs + 60_000)
    .sort((a, b) => a - b);

  const nextPending = {};
  for (const [resId, entry] of Object.entries(bucket.pending || {})) {
    if (!entry || typeof entry !== "object") continue;
    const ts = Number(entry.ts);
    if (!Number.isFinite(ts)) continue;
    if (nowMs - ts > PENDING_STALE_MS) continue;
    if (entry.pid && !isPidAliveLocal(entry.pid)) continue;
    nextPending[resId] = entry;
  }
  bucket.pending = nextPending;
}

function loadAndPruneLedger(stateDir, nowMs) {
  const filePath = getRateLedgerPath(stateDir);
  const raw = readJsonSafeLocal(filePath, null);
  const ledger =
    raw && typeof raw === "object"
      ? {
          schema_version: SAFETY_LEDGER_SCHEMA_VERSION,
          updated_at: raw.updated_at || new Date(nowMs).toISOString(),
          providers: raw.providers && typeof raw.providers === "object" ? raw.providers : {},
        }
      : {
          schema_version: SAFETY_LEDGER_SCHEMA_VERSION,
          updated_at: new Date(nowMs).toISOString(),
          providers: {},
        };

  for (const p of Object.keys(ledger.providers)) {
    pruneProviderBucket(ensureProviderBucket(ledger, p), nowMs);
  }
  return ledger;
}

function sampleJitterCooldownMs(policy) {
  const minMs = Number(policy.cooldownMinMs) || 0;
  const maxMs = Number(policy.cooldownMaxMs) || minMs;
  if (minMs <= 0 && maxMs <= 0) return 0;
  if (maxMs <= minMs) return minMs;
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

function computeProviderMetrics(bucket, policy, nowMs) {
  const pendingEntries = Object.values(bucket.pending || {});
  const allTimestamps = [
    ...(bucket.timestamps || []),
    ...pendingEntries.map((e) => Number(e.ts)).filter(Number.isFinite),
  ].sort((a, b) => a - b);

  const cutoff1h = nowMs - ONE_HOUR_MS;
  const cutoff24h = nowMs - ONE_DAY_MS;

  const ts1h = allTimestamps.filter((t) => t > cutoff1h);
  const ts24h = allTimestamps.filter((t) => t > cutoff24h);

  const used1h = ts1h.length;
  const used24h = ts24h.length;
  const limit1h = policy.maxPerHour;
  const limit24h = policy.maxPerDay;

  const lastTs = allTimestamps.length > 0 ? allTimestamps[allTimestamps.length - 1] : null;
  let cooldownRemainingMs = 0;
  let requiredCooldownMs = 0;

  if (lastTs !== null && policy.cooldownMinMs > 0) {
    const storedCooldown = Number(bucket.last_cooldown_ms);
    requiredCooldownMs =
      Number.isFinite(storedCooldown) &&
      storedCooldown >= policy.cooldownMinMs &&
      storedCooldown <= policy.cooldownMaxMs
        ? storedCooldown
        : policy.cooldownMinMs;
    const elapsed = nowMs - lastTs;
    if (elapsed < requiredCooldownMs) {
      cooldownRemainingMs = Math.max(0, requiredCooldownMs - elapsed);
    }
  }

  return {
    used_1h: used1h,
    limit_1h: limit1h,
    remaining_1h: Math.max(0, limit1h - used1h),
    used_24h: used24h,
    limit_24h: limit24h,
    remaining_24h: Math.max(0, limit24h - used24h),
    pending_count: pendingEntries.length,
    cooldown_remaining_ms: cooldownRemainingMs,
    cooldown_required_ms: requiredCooldownMs,
    last_submission_at: lastTs ? new Date(lastTs).toISOString() : null,
    reset_1h_in_ms: ts1h.length > 0 ? Math.max(0, ts1h[0] + ONE_HOUR_MS - nowMs) : 0,
    reset_24h_in_ms: ts24h.length > 0 ? Math.max(0, ts24h[0] + ONE_DAY_MS - nowMs) : 0,
  };
}

/**
 * Atomically check cooldown + 1h/24h sliding-window limits and reserve a submission slot
 * in the unified cross-mode ledger.
 */
export function reserveSubmissionSlot(
  stateDir,
  provider,
  { mode = SAFETY_MODES.SAFE, jobId = null, nowMs = Date.now(), pid = process.pid } = {}
) {
  const normProvider = String(provider || "").trim().toLowerCase();
  const policy = mode === SAFETY_MODES.TURBO ? DEFAULT_TURBO_POLICY : DEFAULT_SAFE_POLICY;

  return withLedgerLock(stateDir, () => {
    const ledger = loadAndPruneLedger(stateDir, nowMs);
    const bucket = ensureProviderBucket(ledger, normProvider);
    const metrics = computeProviderMetrics(bucket, policy, nowMs);

    if (metrics.used_1h >= metrics.limit_1h) {
      throw makePreconditionError(
        SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        `Provider "${normProvider}" hourly submission quota exceeded in ${policy.mode} mode (${metrics.used_1h}/${metrics.limit_1h} in last 1h).`,
        {
          provider: normProvider,
          mode: policy.mode,
          window: "1h",
          used: metrics.used_1h,
          limit: metrics.limit_1h,
          reset_in_ms: metrics.reset_1h_in_ms,
        }
      );
    }

    if (metrics.used_24h >= metrics.limit_24h) {
      throw makePreconditionError(
        SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        `Provider "${normProvider}" 24-hour submission quota exceeded in ${policy.mode} mode (${metrics.used_24h}/${metrics.limit_24h} in last 24h).`,
        {
          provider: normProvider,
          mode: policy.mode,
          window: "24h",
          used: metrics.used_24h,
          limit: metrics.limit_24h,
          reset_in_ms: metrics.reset_24h_in_ms,
        }
      );
    }

    if (metrics.cooldown_remaining_ms > 0) {
      const waitSec = Math.ceil(metrics.cooldown_remaining_ms / 1000);
      throw makePreconditionError(
        SAFETY_ERROR_CODES.COOLDOWN_ACTIVE,
        `Provider "${normProvider}" cooldown active in safe mode: wait ${waitSec}s (or switch to turbo mode with --safety turbo --accept-risk).`,
        {
          provider: normProvider,
          mode: policy.mode,
          remaining_ms: metrics.cooldown_remaining_ms,
          cooldown_ms: metrics.cooldown_required_ms,
        }
      );
    }

    const reservationId = `res_${normProvider}_${crypto.randomBytes(6).toString("hex")}`;
    bucket.pending[reservationId] = {
      ts: nowMs,
      pid,
      jobId: jobId || null,
      mode: policy.mode,
    };
    // Assign jittered safe cooldown (30-45s) for subsequent safe-mode checks
    bucket.last_cooldown_ms = sampleJitterCooldownMs(DEFAULT_SAFE_POLICY);
    ledger.updated_at = new Date(nowMs).toISOString();
    writeJsonAtomicLocal(getRateLedgerPath(stateDir), ledger);

    return {
      reservationId,
      provider: normProvider,
      mode: policy.mode,
      ts: nowMs,
      usage: computeProviderMetrics(bucket, policy, nowMs),
    };
  });
}

/**
 * Promote a pending reservation into a committed submission timestamp in the unified ledger.
 */
export function commitSafetyReservation(
  stateDir,
  reservationId,
  { provider = null, nowMs = Date.now() } = {}
) {
  if (!reservationId) return { committed: false, reservationId: null, provider };
  return withLedgerLock(stateDir, () => {
    const ledger = loadAndPruneLedger(stateDir, nowMs);
    const providersToCheck = provider
      ? [String(provider).trim().toLowerCase()]
      : Object.keys(ledger.providers);

    for (const p of providersToCheck) {
      const bucket = ensureProviderBucket(ledger, p);
      if (Object.prototype.hasOwnProperty.call(bucket.pending, reservationId)) {
        const entry = bucket.pending[reservationId];
        delete bucket.pending[reservationId];
        bucket.timestamps.push(Number.isFinite(Number(entry?.ts)) ? Number(entry.ts) : nowMs);
        bucket.last_cooldown_ms = sampleJitterCooldownMs(DEFAULT_SAFE_POLICY);
        pruneProviderBucket(bucket, nowMs);
        ledger.updated_at = new Date(nowMs).toISOString();
        writeJsonAtomicLocal(getRateLedgerPath(stateDir), ledger);
        return { committed: true, reservationId, provider: p };
      }
    }
    return { committed: false, reservationId, provider };
  });
}

/**
 * Remove a pending reservation on pre-submit abort/failure without consuming quota.
 */
export function rollbackSafetyReservation(
  stateDir,
  reservationId,
  { provider = null, nowMs = Date.now() } = {}
) {
  if (!reservationId) return { rolledBack: false, reservationId: null, provider };
  return withLedgerLock(stateDir, () => {
    const ledger = loadAndPruneLedger(stateDir, nowMs);
    const providersToCheck = provider
      ? [String(provider).trim().toLowerCase()]
      : Object.keys(ledger.providers);

    for (const p of providersToCheck) {
      const bucket = ensureProviderBucket(ledger, p);
      if (Object.prototype.hasOwnProperty.call(bucket.pending, reservationId)) {
        delete bucket.pending[reservationId];
        pruneProviderBucket(bucket, nowMs);
        ledger.updated_at = new Date(nowMs).toISOString();
        writeJsonAtomicLocal(getRateLedgerPath(stateDir), ledger);
        return { rolledBack: true, reservationId, provider: p };
      }
    }
    return { rolledBack: false, reservationId, provider };
  });
}

/**
 * Read-only usage snapshot evaluated against the active safety mode's limits.
 */
export function getRateUsageSnapshot(stateDir, mode = SAFETY_MODES.SAFE, { nowMs = Date.now() } = {}) {
  const policy = mode === SAFETY_MODES.TURBO ? DEFAULT_TURBO_POLICY : DEFAULT_SAFE_POLICY;
  const ledger = loadAndPruneLedger(stateDir, nowMs);
  const providers = {};
  const allNames = new Set([...KNOWN_PROVIDERS, ...Object.keys(ledger.providers || {})]);
  for (const name of allNames) {
    const bucket = ensureProviderBucket(ledger, name);
    providers[name] = computeProviderMetrics(bucket, policy, nowMs);
  }
  return {
    schema_version: SAFETY_LEDGER_SCHEMA_VERSION,
    mode: policy.mode,
    limits: {
      max_per_hour: policy.maxPerHour,
      max_per_day: policy.maxPerDay,
      cooldown_min_ms: policy.cooldownMinMs,
      cooldown_max_ms: policy.cooldownMaxMs,
    },
    providers,
  };
}
