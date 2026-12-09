import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { getRealHome as resolvePortableHome, resolveStateDir as resolvePortableStateDir } from "./config/paths.mjs";

export const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "failed_worker_crashed",
  "failed_precondition",
  "needs_human",
  "blocked_by_circuit",
  "timeout",
  "cancelled",
  "aborted",
]);

export const ACTIVE_STATUSES = new Set([
  "queued",
  "running",
  "submitting",
  "awaiting_plan",
  "researching",
  "streaming",
  "stabilizing",
  "extracting",
  "waiting_human",
]);

export const VALID_PROVIDERS = new Set(["gemini", "chatgpt", "deepseek", "claude"]);

export function getRealHome() {
  return resolvePortableHome();
}

export function resolveStateDir(overrideDir) {
  return resolvePortableStateDir(overrideDir);
}

export function getStagingDir(stateDir) {
  return path.join(stateDir, "staging");
}

export function ensureStateDirs(stateDir) {
  const dirs = [
    stateDir,
    path.join(stateDir, "jobs"),
    path.join(stateDir, "locks"),
    path.join(stateDir, "idempotency"),
    path.join(stateDir, "tmp"),
    getStagingDir(stateDir),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return stateDir;
}

function resolveRealOrAbs(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function extractStagingUploadId(filePath, stagingRealDir) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const resolved = resolveRealOrAbs(filePath.trim());
  const rel = path.relative(stagingRealDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const seg = rel.split(path.sep).filter(Boolean)[0];
  return seg || null;
}

function getEntryLatestMtimeMs(entryPath, stat) {
  let latest = stat.mtimeMs;
  if (!stat.isDirectory()) return latest;
  try {
    const children = fs.readdirSync(entryPath);
    for (const child of children) {
      try {
        const cStat = fs.statSync(path.join(entryPath, child));
        if (cStat.mtimeMs > latest) latest = cStat.mtimeMs;
      } catch {
        // ignore transient child stat errors
      }
    }
  } catch {
    // ignore
  }
  return latest;
}

export function cleanupStaleStaging(stateDir, maxAgeMs = 2 * 3600 * 1000) {
  const stagingDir = getStagingDir(stateDir);
  if (!fs.existsSync(stagingDir)) {
    return {
      staging_dir: stagingDir,
      removed: [],
      skipped: [],
      removed_count: 0,
      kept_count: 0,
      errors: [],
    };
  }

  const stagingRealDir = resolveRealOrAbs(stagingDir);
  const activeUploadIds = new Set();

  // Collect any uploadId referenced by active jobs' upload_ids or files
  const jobsDir = path.join(stateDir, "jobs");
  if (fs.existsSync(jobsDir)) {
    try {
      const jobEntries = fs.readdirSync(jobsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      for (const dir of jobEntries) {
        const st = readJobState(stateDir, dir.name);
        if (!st || !ACTIVE_STATUSES.has(st.status)) continue;
        if (Array.isArray(st.upload_ids)) {
          for (const uid of st.upload_ids) {
            if (uid) activeUploadIds.add(String(uid));
          }
        }
        if (Array.isArray(st.files)) {
          for (const f of st.files) {
            if (f && typeof f === "object" && f.upload_id) {
              activeUploadIds.add(String(f.upload_id));
            }
            const fPath = typeof f === "string" ? f : f?.path;
            const uid = extractStagingUploadId(fPath, stagingRealDir);
            if (uid) activeUploadIds.add(uid);
          }
        }
      }
    } catch {
      // ignore transient job directory read errors
    }
  }

  const nowMs = Date.now();
  const thresholdMs = Math.max(0, Number(maxAgeMs) || 0);
  const removed = [];
  const skipped = [];
  const errors = [];

  let entries = [];
  try {
    entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  } catch (err) {
    errors.push({ entry: stagingDir, error: String(err) });
    return {
      staging_dir: stagingDir,
      removed,
      skipped,
      removed_count: 0,
      kept_count: 0,
      errors,
    };
  }

  for (const entry of entries) {
    const uploadId = entry.name;
    const entryPath = path.join(stagingDir, uploadId);
    if (activeUploadIds.has(uploadId)) {
      skipped.push(uploadId);
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(entryPath);
    } catch {
      continue;
    }
    const latestMtime = getEntryLatestMtimeMs(entryPath, stat);
    const ageMs = Math.max(0, nowMs - latestMtime);
    if (thresholdMs === 0 || ageMs >= thresholdMs) {
      try {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed.push(uploadId);
      } catch (err) {
        errors.push({ entry: uploadId, error: String(err) });
      }
    } else {
      skipped.push(uploadId);
    }
  }

  return {
    staging_dir: stagingDir,
    removed,
    skipped,
    removed_count: removed.length,
    kept_count: skipped.length,
    errors,
  };
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

export function generateJobId(provider = "job") {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(4).toString("hex");
  return `war_${provider}_${ts}_${rand}`;
}

export function writeJsonAtomic(filePath, data) {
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
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, "w", 0o644);
    fs.writeFileSync(fd, String(text), "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function getJobDir(stateDir, jobId) {
  return path.join(stateDir, "jobs", jobId);
}

export function getJobPaths(stateDir, jobId) {
  const jobDir = getJobDir(stateDir, jobId);
  return {
    jobDir,
    statePath: path.join(jobDir, "state.json"),
    resultPath: path.join(jobDir, "result.json"),
    markdownPath: path.join(jobDir, "result.md"),
    eventsPath: path.join(jobDir, "events.jsonl"),
    promptPath: path.join(jobDir, "prompt.txt"),
    debugDir: path.join(jobDir, "debug"),
    downloadsDir: path.join(jobDir, "downloads"),
    handoffPngPath: path.join(jobDir, "debug", "handoff.png"),
  };
}

export function appendEvent(jobDir, type, payload = {}) {
  fs.mkdirSync(jobDir, { recursive: true });
  const eventsPath = path.join(jobDir, "events.jsonl");
  const entry = {
    ts: new Date().toISOString(),
    type,
    ...payload,
  };
  fs.appendFileSync(eventsPath, `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

export function isPidAlive(pid) {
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

export function getProcessStartTime(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return null;
  try {
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(num)], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function isProcessSameInstance(pid, recordedStartTime) {
  if (!isPidAlive(pid)) return false;
  if (!recordedStartTime) return true;
  const current = getProcessStartTime(pid);
  if (!current) return false;
  return current === recordedStartTime;
}

// --- Circuit Breaker ---

export function getCircuitBreakerPath(stateDir, provider) {
  return path.join(stateDir, `circuit-breaker-${provider}.json`);
}

export function getCircuitBreaker(stateDir, provider) {
  const filePath = getCircuitBreakerPath(stateDir, provider);
  const data = readJsonSafe(filePath, null);
  if (!data || data.state !== "OPEN") {
    return {
      provider,
      state: "CLOSED",
      reason: null,
      job_id: null,
      opened_at: null,
      handoff_png: null,
      space_id: null,
      url: null,
    };
  }
  return data;
}

export function openCircuitBreaker(stateDir, provider, details = {}) {
  ensureStateDirs(stateDir);
  const filePath = getCircuitBreakerPath(stateDir, provider);
  const record = {
    provider,
    state: "OPEN",
    reason: details.reason || "needs_human",
    job_id: details.jobId || details.job_id || null,
    opened_at: new Date().toISOString(),
    handoff_png: details.handoffPng || details.handoff_png || null,
    space_id: details.spaceId ?? details.space_id ?? null,
    url: details.url || null,
  };
  writeJsonAtomic(filePath, record);
  return record;
}

export function resetCircuitBreaker(stateDir, provider) {
  ensureStateDirs(stateDir);
  const filePath = getCircuitBreakerPath(stateDir, provider);
  const prev = getCircuitBreaker(stateDir, provider);
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  return {
    provider,
    previous_state: prev.state,
    state: "CLOSED",
    resumed_at: new Date().toISOString(),
  };
}

// --- Per-Provider Single-Flight Lock (O_CREAT|O_EXCL + Dead-PID / Stale-Heartbeat Reaper) ---

export function getProviderLockPath(stateDir, provider) {
  return path.join(stateDir, "locks", `${provider}.lock`);
}

function normalizeLockSource(raw) {
  return raw === "workbench" ? "workbench" : "cli";
}

function isLockStale(lockData, lockPath, staleMs = 30_000) {
  if (!lockData || typeof lockData !== "object") {
    try {
      const stat = fs.statSync(lockPath);
      return Date.now() - stat.mtimeMs > 5_000;
    } catch {
      return true;
    }
  }
  const alive = isProcessSameInstance(lockData.pid, lockData.process_start_time);
  if (!alive) {
    return true;
  }
  // Safe stale-lock reaping: NEVER reap a lock whose owning process instance is still alive.
  // (Heartbeat staleness alone only triggers reaping when !isPidAlive / process gone.)
  const hb = Date.parse(lockData.heartbeat_at || lockData.acquired_at || "");
  if (Number.isFinite(hb) && Date.now() - hb > staleMs && !isPidAlive(lockData.pid)) {
    return true;
  }
  return false;
}

function reapStaleLock(lockPath, expectedJobId, expectedPid) {
  const current = readJsonSafe(lockPath, null);
  // Double-check ownership/identity before unlinking to minimize TOCTOU
  if (current && expectedPid && current.pid !== expectedPid && current.job_id !== expectedJobId) {
    return false;
  }
  const trashPath = `${lockPath}.reaped.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lockPath, trashPath);
    try {
      fs.unlinkSync(trashPath);
    } catch {
      // ignore
    }
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
}

export function tryAcquireProviderLockSync(stateDir, provider, jobId, opts = {}) {
  ensureStateDirs(stateDir);
  const staleMs = opts.staleMs ?? 30_000;
  const source = normalizeLockSource(opts.source);
  const lockPath = getProviderLockPath(stateDir, provider);
  const now = new Date().toISOString();
  const ownerPid = opts.pid ?? process.pid;
  const ownerStartTime = opts.processStartTime ?? getProcessStartTime(ownerPid);
  const payload = {
    provider,
    job_id: jobId,
    source,
    pid: ownerPid,
    process_start_time: ownerStartTime,
    acquired_at: now,
    heartbeat_at: now,
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd;
    try {
      // O_CREAT | O_EXCL | O_WRONLY
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o644);
      fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      return {
        acquired: true,
        lockPath,
        payload,
        reapedPrevious: attempt > 0,
        refreshHeartbeat() {
          const cur = readJsonSafe(lockPath, null);
          if (!cur || cur.job_id !== jobId) return false;
          cur.source = cur.source || source;
          cur.pid = ownerPid;
          cur.heartbeat_at = new Date().toISOString();
          writeJsonAtomic(lockPath, cur);
          return true;
        },
        release() {
          return releaseProviderLock(stateDir, provider, jobId);
        },
      };
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (!err || err.code !== "EEXIST") throw err;
      const existing = readJsonSafe(lockPath, null);
      if (isLockStale(existing, lockPath, staleMs)) {
        const reaped = reapStaleLock(lockPath, existing?.job_id, existing?.pid);
        if (reaped) continue;
      }
      return {
        acquired: false,
        lockPath,
        holder: existing,
      };
    }
  }
  return {
    acquired: false,
    lockPath,
    holder: readJsonSafe(lockPath, null),
  };
}

export async function acquireProviderLock(stateDir, provider, jobId, opts = {}) {
  const waitMs = opts.waitMs ?? 120_000;
  const pollMs = opts.pollMs ?? 500;
  const staleMs = opts.staleMs ?? 30_000;
  const source = normalizeLockSource(opts.source);
  const onWaiting = opts.onWaiting;
  const deadline = Date.now() + waitMs;

  while (true) {
    const res = tryAcquireProviderLockSync(stateDir, provider, jobId, {
      staleMs,
      source,
      pid: opts.pid,
      processStartTime: opts.processStartTime,
    });
    if (res.acquired) return res;
    if (Date.now() >= deadline) {
      return res;
    }
    if (typeof onWaiting === "function") {
      try {
        onWaiting(res.holder);
      } catch {
        // ignore callback errors
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function createLockHeartbeatRenewer(
  stateDir,
  provider,
  jobId,
  { source = "cli", intervalMs = 5000, pid = process.pid, processStartTime } = {}
) {
  const lockPath = getProviderLockPath(stateDir, provider);
  const resolvedSource = normalizeLockSource(source);
  const resolvedStartTime = processStartTime ?? getProcessStartTime(pid);
  const throttleMs = Math.max(0, Number(intervalMs) || 5000);
  let lastRenewMs = 0;
  let stopped = false;

  function renew(force = false) {
    if (stopped) return false;
    const nowMs = Date.now();
    if (!force && lastRenewMs > 0 && nowMs - lastRenewMs < throttleMs) {
      return false;
    }
    const cur = readJsonSafe(lockPath, null);
    if (!cur || cur.job_id !== jobId) {
      return false;
    }
    const nowIso = new Date(nowMs).toISOString();
    const updated = {
      ...cur,
      provider,
      job_id: jobId,
      source: resolvedSource,
      pid,
      process_start_time: cur.process_start_time ?? resolvedStartTime,
      heartbeat_at: nowIso,
    };
    writeJsonAtomic(lockPath, updated);
    lastRenewMs = nowMs;
    return true;
  }

  function stop() {
    stopped = true;
  }

  return { renew, stop };
}

export function releaseProviderLock(stateDir, provider, jobId) {
  const lockPath = getProviderLockPath(stateDir, provider);
  const existing = readJsonSafe(lockPath, null);
  if (!existing) {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
    return false;
  }
  if (jobId && existing.job_id !== jobId) {
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

export function inspectLocks(stateDir, staleMs = 30_000) {
  const locksDir = path.join(stateDir, "locks");
  if (!fs.existsSync(locksDir)) return [];
  const entries = fs.readdirSync(locksDir).filter((f) => f.endsWith(".lock"));
  return entries.map((file) => {
    const lockPath = path.join(locksDir, file);
    const data = readJsonSafe(lockPath, null);
    const alive = data ? isProcessSameInstance(data.pid, data.process_start_time) : false;
    const stale = isLockStale(data, lockPath, staleMs);
    return {
      file,
      path: lockPath,
      provider: data?.provider || file.replace(/\.lock$/, ""),
      job_id: data?.job_id || null,
      source: data?.source || "cli",
      pid: data?.pid || null,
      acquired_at: data?.acquired_at || null,
      heartbeat_at: data?.heartbeat_at || null,
      alive,
      stale,
    };
  });
}

export function cleanStaleLocks(stateDir, staleMs = 30_000) {
  const locks = inspectLocks(stateDir, staleMs);
  const removed = [];
  for (const lock of locks) {
    if (lock.stale) {
      const reaped = reapStaleLock(lock.path, lock.job_id, lock.pid);
      if (reaped) removed.push(lock.provider);
    }
  }
  return { removed, removed_count: removed.length };
}

export async function abortJobProcess(stateDir, jobId, opts = {}) {
  const state = readJobState(stateDir, jobId);
  if (!state) {
    return {
      ok: false,
      aborted: false,
      error: { code: "JOB_NOT_FOUND", message: `Job not found: ${jobId}` },
    };
  }

  if (TERMINAL_STATUSES.has(state.status)) {
    const lockReleased = state.provider ? releaseProviderLock(stateDir, state.provider, jobId) : false;
    return {
      ok: true,
      aborted: state.status === "aborted",
      already_terminal: true,
      job_id: jobId,
      status: state.status,
      signaled: false,
      lock_released: lockReleased,
      state,
    };
  }

  let signaled = false;
  const workerPid = Number(state.worker_pid);
  const waitMs = Math.max(0, Number(opts.waitMs ?? 1500));

  if (
    Number.isInteger(workerPid) &&
    workerPid > 0 &&
    workerPid !== process.pid &&
    isProcessSameInstance(workerPid, state.worker_start_time)
  ) {
    try {
      process.kill(workerPid, "SIGTERM");
      signaled = true;
    } catch {
      // process may have exited between check and kill
    }
    if (signaled && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        if (!isProcessSameInstance(workerPid, state.worker_start_time)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  const lockReleased = state.provider ? releaseProviderLock(stateDir, state.provider, jobId) : false;
  const latest = readJobState(stateDir, jobId) || state;
  const { jobDir } = getJobPaths(stateDir, jobId);

  let finalState = latest;
  if (latest.status !== "aborted") {
    const completedAt = new Date().toISOString();
    finalState = patchJobState(stateDir, jobId, {
      status: "aborted",
      phase: "aborted",
      error: {
        code: "USER_ABORT",
        message: opts.reason || "Job aborted by user",
        category: "PRECONDITION_ERROR",
      },
      completed_at: completedAt,
    });
    appendEvent(jobDir, "JOB_ABORTED", {
      reason: opts.reason || "user_abort",
      signaled,
      worker_pid: state.worker_pid || null,
      lock_released: lockReleased,
    });
  }

  // Strictly NEVER touch circuit breaker on abort!
  return {
    ok: true,
    aborted: true,
    job_id: jobId,
    status: "aborted",
    signaled,
    lock_released: lockReleased,
    state: finalState,
  };
}

// --- Job State & Lazy Zombie Worker Reaping ---

export function readJobState(stateDir, jobId) {
  const { statePath } = getJobPaths(stateDir, jobId);
  return readJsonSafe(statePath, null);
}

export function writeJobState(stateDir, jobId, state) {
  const { statePath } = getJobPaths(stateDir, jobId);
  writeJsonAtomic(statePath, state);
  return state;
}

export function patchJobState(stateDir, jobId, patch) {
  const prev = readJobState(stateDir, jobId) || {};
  const next = {
    ...prev,
    ...patch,
    updated_at: new Date().toISOString(),
  };
  writeJobState(stateDir, jobId, next);
  return next;
}

export function reapJobIfZombie(stateDir, jobId, opts = {}) {
  const staleMs = opts.staleMs ?? 60_000;
  const nowMs = opts.nowMs ?? Date.now();
  const state = readJobState(stateDir, jobId);
  if (!state) return null;
  // Parked WAITING_HUMAN jobs intentionally exit their worker with 0s lock hold
  // while waiting for human approval via CLI / :3858 / MCP; never reap them as crashed.
  if (TERMINAL_STATUSES.has(state.status) || state.status === "waiting_human") return state;

  let zombieReason = null;
  const createdMs = Date.parse(state.created_at || "");
  const hbMs = Date.parse(state.heartbeat_at || state.updated_at || state.created_at || "");

  if (state.worker_pid) {
    if (!isProcessSameInstance(state.worker_pid, state.worker_start_time)) {
      zombieReason = `Worker PID ${state.worker_pid} is no longer running`;
    }
  } else if (Number.isFinite(createdMs) && nowMs - createdMs > 15_000) {
    zombieReason = "Worker never registered PID after 15s";
  }

  if (!zombieReason && Number.isFinite(hbMs) && nowMs - hbMs > staleMs) {
    const staleSec = Math.round((nowMs - hbMs) / 1000);
    zombieReason = `Worker heartbeat stale for ${staleSec}s (threshold ${Math.round(staleMs / 1000)}s)`;
  }

  if (!zombieReason) return state;

  const completedAt = new Date(nowMs).toISOString();
  const next = {
    ...state,
    status: "failed_worker_crashed",
    phase: "failed_worker_crashed",
    error: {
      code: "WORKER_CRASHED",
      message: zombieReason,
    },
    completed_at: completedAt,
    updated_at: completedAt,
  };
  writeJobState(stateDir, jobId, next);
  const { jobDir } = getJobPaths(stateDir, jobId);
  appendEvent(jobDir, "WORKER_ZOMBIE_REAPED", { reason: zombieReason, worker_pid: state.worker_pid || null });
  if (state.provider) {
    releaseProviderLock(stateDir, state.provider, jobId);
  }
  return next;
}

// --- Idempotency Index ---

export function getIdempotencyPath(stateDir, key) {
  return path.join(stateDir, "idempotency", `${sha256Hex(key)}.json`);
}

export function lookupIdempotentJob(stateDir, key, opts = {}) {
  if (!key) return null;
  const filePath = getIdempotencyPath(stateDir, key);
  const rec = readJsonSafe(filePath, null);
  if (!rec || !rec.job_id) return null;

  const state = reapJobIfZombie(stateDir, rec.job_id, opts);
  if (!state) return null;

  // Reuse if active or completed; do not reuse crashed/failed/blocked jobs
  if (ACTIVE_STATUSES.has(state.status) || state.status === "completed") {
    return {
      reused: true,
      job_id: state.job_id,
      state,
    };
  }
  return null;
}

export function saveIdempotency(stateDir, key, jobId) {
  if (!key) return null;
  ensureStateDirs(stateDir);
  const filePath = getIdempotencyPath(stateDir, key);
  const rec = {
    key,
    key_hash: sha256Hex(key),
    job_id: jobId,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(filePath, rec);
  return rec;
}

export function listJobs(stateDir, limit = 20) {
  const jobsDir = path.join(stateDir, "jobs");
  if (!fs.existsSync(jobsDir)) return [];
  const entries = fs.readdirSync(jobsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const jobs = [];
  for (const dir of entries) {
    const state = reapJobIfZombie(stateDir, dir.name);
    if (state) jobs.push(state);
  }
  jobs.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
  return jobs.slice(0, Math.max(1, limit));
}

export function computeElapsedSec(state) {
  if (!state || !state.created_at) return 0;
  const start = Date.parse(state.created_at);
  if (!Number.isFinite(start)) return 0;
  const end = state.completed_at ? Date.parse(state.completed_at) : Date.now();
  return Math.max(0, Math.round(((Number.isFinite(end) ? end : Date.now()) - start) / 100) / 10);
}
