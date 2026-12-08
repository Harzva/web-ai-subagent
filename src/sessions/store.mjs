import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SESSION_STORE_SCHEMA_VERSION,
  extractConversationId,
  normalizeConversationUrl,
  buildSessionSummary,
} from "./types.mjs";

const STORE_LOCK_STALE_MS = 10_000;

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

function sleepSyncMs(ms) {
  const shared = new SharedArrayBuffer(4);
  const view = new Int32Array(shared);
  Atomics.wait(view, 0, 0, Math.max(1, ms));
}

export function getSessionsStorePath(stateDir) {
  return path.join(stateDir, "sessions.json");
}

function getSessionsLockPath(stateDir) {
  return path.join(stateDir, "locks", "sessions.lock");
}

function withSessionsLock(stateDir, fn) {
  const lockPath = getSessionsLockPath(stateDir);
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
      const cur = readJsonSafeLocal(lockPath, null);
      let isStale = false;
      if (!cur) {
        try {
          isStale = Date.now() - fs.statSync(lockPath).mtimeMs > 3000;
        } catch {
          isStale = true;
        }
      } else if (!isPidAliveLocal(cur.pid) || (Number.isFinite(cur.ts) && Date.now() - cur.ts > STORE_LOCK_STALE_MS)) {
        isStale = true;
      }
      if (isStale) {
        try { fs.unlinkSync(lockPath); } catch {}
        continue;
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function loadStore(stateDir) {
  const raw = readJsonSafeLocal(getSessionsStorePath(stateDir), null);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.sessions)) {
    return {
      schema_version: SESSION_STORE_SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      sessions: [],
    };
  }
  return {
    schema_version: SESSION_STORE_SCHEMA_VERSION,
    updated_at: raw.updated_at || new Date().toISOString(),
    sessions: raw.sessions.filter((s) => s && typeof s === "object" && s.session_id),
  };
}

function saveStore(stateDir, store) {
  store.schema_version = SESSION_STORE_SCHEMA_VERSION;
  store.updated_at = new Date().toISOString();
  writeJsonAtomicLocal(getSessionsStorePath(stateDir), store);
}

function sortSessionsNewestFirst(sessions) {
  return [...sessions].sort(
    (a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0)
  );
}

/**
 * List sessions from <stateDir>/sessions.json with optional provider & topic filters.
 */
export function listSessions(stateDir, { provider = null, topic = null, limit = 50 } = {}) {
  const store = loadStore(stateDir);
  let list = store.sessions;
  if (provider) {
    const normProvider = String(provider).trim().toLowerCase();
    list = list.filter((s) => s.provider === normProvider);
  }
  if (topic) {
    const normTopic = String(topic).trim().toLowerCase();
    list = list.filter((s) => String(s.topic || "").trim().toLowerCase() === normTopic);
  }
  const sorted = sortSessionsNewestFirst(list);
  const max = Math.max(1, Number(limit) || 50);
  return sorted.slice(0, max);
}

/**
 * Resolve a session by session_id, conversation_id, conversation_url, or job_id.
 */
export function getSession(stateDir, ref) {
  const key = String(ref || "").trim();
  if (!key) return null;
  const normUrl = normalizeConversationUrl(key);
  const store = loadStore(stateDir);

  for (const s of store.sessions) {
    if (s.session_id === key) return s;
    if (s.conversation_id && s.conversation_id === key) return s;
    if (s.conversation_url && normalizeConversationUrl(s.conversation_url) === normUrl && normUrl) return s;
    if (s.last_job_id && s.last_job_id === key) return s;
    if (Array.isArray(s.job_ids) && s.job_ids.includes(key)) return s;
  }
  return null;
}

/**
 * Return the most recently updated session for a provider, or null.
 */
export function getLatestSession(stateDir, provider) {
  const list = listSessions(stateDir, { provider, limit: 1 });
  return list[0] || null;
}

/**
 * Return the most recently updated session matching exact (provider, topic), or null.
 */
export function findSessionByTopic(stateDir, provider, topic) {
  if (!topic || !String(topic).trim()) return null;
  const list = listSessions(stateDir, { provider, topic, limit: 1 });
  return list[0] || null;
}

/**
 * Create or update a session record from a completed job.
 * Returns the saved session record, or null if no conversation ID could be extracted.
 */
export function upsertSessionFromJob(stateDir, jobInfo = {}) {
  const provider = String(jobInfo.provider || "").trim().toLowerCase();
  const jobId = String(jobInfo.jobId || jobInfo.job_id || "").trim();
  const rawUrl = String(jobInfo.conversationUrl || jobInfo.conversation_url || jobInfo.url || "").trim();
  const existingSessionId = jobInfo.existingSessionId || jobInfo.session_id || null;
  const topic =
    typeof jobInfo.topic === "string" && jobInfo.topic.trim() ? jobInfo.topic.trim() : null;

  const extractedId = extractConversationId(provider, rawUrl);
  const conversationId = extractedId || jobInfo.conversationId || jobInfo.conversation_id || null;
  const conversationUrl = extractedId ? normalizeConversationUrl(rawUrl) : (rawUrl ? normalizeConversationUrl(rawUrl) : null);

  if (!conversationId && !existingSessionId) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const { title, summary, keywords } = buildSessionSummary(jobInfo.prompt || "", jobInfo.markdown || "");

  return withSessionsLock(stateDir, () => {
    const store = loadStore(stateDir);
    let idx = -1;

    if (existingSessionId) {
      idx = store.sessions.findIndex((s) => s.session_id === existingSessionId);
    }
    if (idx === -1 && conversationId) {
      idx = store.sessions.findIndex(
        (s) => s.provider === provider && s.conversation_id === conversationId
      );
    }
    if (idx === -1 && conversationUrl) {
      idx = store.sessions.findIndex(
        (s) => s.provider === provider && normalizeConversationUrl(s.conversation_url) === conversationUrl
      );
    }

    if (idx !== -1) {
      const prev = store.sessions[idx];
      const jobIds = Array.isArray(prev.job_ids) ? [...prev.job_ids] : [];
      if (jobId && !jobIds.includes(jobId)) {
        jobIds.push(jobId);
      }
      const mergedKeywords = Array.from(
        new Set([...(Array.isArray(prev.keywords) ? prev.keywords : []), ...keywords])
      ).slice(0, 24);

      const updated = {
        ...prev,
        provider,
        conversation_id: conversationId || prev.conversation_id,
        conversation_url: conversationUrl || prev.conversation_url,
        topic: topic || prev.topic || null,
        title: prev.title || title,
        summary: summary || prev.summary,
        keywords: mergedKeywords,
        turn_count: Number(prev.turn_count || 1) + (jobId && prev.last_job_id === jobId ? 0 : 1),
        last_job_id: jobId || prev.last_job_id || null,
        job_ids: jobIds.slice(-50),
        model_active: jobInfo.modelActive || jobInfo.model_active || prev.model_active || null,
        updated_at: nowIso,
      };
      store.sessions[idx] = updated;
      saveStore(stateDir, store);
      return updated;
    }

    const sessionId = `ses_${provider}_${crypto.randomBytes(4).toString("hex")}`;
    const created = {
      session_id: sessionId,
      provider,
      conversation_id: conversationId,
      conversation_url: conversationUrl,
      topic,
      title,
      summary,
      keywords,
      turn_count: 1,
      last_job_id: jobId || null,
      job_ids: jobId ? [jobId] : [],
      model_active: jobInfo.modelActive || jobInfo.model_active || null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.sessions.push(created);
    saveStore(stateDir, store);
    return created;
  });
}

/**
 * Delete a session from the local sessions.json registry only (never deletes remote web chat).
 */
export function deleteSession(stateDir, ref) {
  const key = String(ref || "").trim();
  if (!key) return { ok: false, deleted: false, session: null };
  const normUrl = normalizeConversationUrl(key);

  return withSessionsLock(stateDir, () => {
    const store = loadStore(stateDir);
    const idx = store.sessions.findIndex(
      (s) =>
        s.session_id === key ||
        (s.conversation_id && s.conversation_id === key) ||
        (s.conversation_url && normUrl && normalizeConversationUrl(s.conversation_url) === normUrl) ||
        s.last_job_id === key
    );
    if (idx === -1) {
      return { ok: false, deleted: false, session: null };
    }
    const [removed] = store.sessions.splice(idx, 1);
    saveStore(stateDir, store);
    return { ok: true, deleted: true, session: removed };
  });
}
