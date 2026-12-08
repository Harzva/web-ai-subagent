/**
 * v2.3.0 Human Approval Gate (`WAITING_HUMAN`) with Immediate Release, Atomic CAS (`409 Conflict`),
 * and `base_file_hashes` TOCTOU verification.
 * Zero runtime dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  getJobPaths,
  readJobState,
  writeJsonAtomic,
  patchJobState,
  appendEvent,
} from "../lock-store.mjs";
import {
  assertValidWorkspaceRoot,
  ToolSandboxError,
} from "./sandbox.mjs";
import { redactSecrets } from "./redactor.mjs";
import { canonicalJson, hashCanonicalArgs } from "./schema.mjs";
import {
  generateHopNonce,
  formatToolResultEnvelope,
} from "./protocol.mjs";
import { createToolRegistry } from "./registry.mjs";

export const JOB_STATE_SCHEMA_VERSION = 2;
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const VALID_APPROVAL_DECISIONS = new Set(["approve", "deny", "abort"]);
export const NEW_FILE_SENTINEL = "__NEW_FILE__";

const APPROVAL_LOCK_STALE_MS = 10_000;
const PATH_ARG_KEYS = [
  "path",
  "file",
  "file_path",
  "workspace_path",
  "target",
  "target_path",
  "dest",
  "destination",
  "source",
  "src",
  "paths",
  "files",
];

function makePreconditionError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  if (Number.isInteger(details.httpStatus)) {
    err.httpStatus = details.httpStatus;
  }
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

function sleepSyncMs(ms) {
  const shared = new SharedArrayBuffer(4);
  const view = new Int32Array(shared);
  Atomics.wait(view, 0, 0, Math.max(1, ms));
}

function readJsonLocal(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function getApprovalLockPath(stateDir, jobId) {
  const safeId = String(jobId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(stateDir, "locks", `approval-${safeId}.lock`);
}

function withApprovalLock(stateDir, jobId, fn) {
  const lockPath = getApprovalLockPath(stateDir, jobId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + 5000;
  let acquired = false;

  while (Date.now() < deadline) {
    let fd;
    try {
      fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o644
      );
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, job_id: jobId, ts: Date.now() }), "utf8");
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

      const cur = readJsonLocal(lockPath);
      let isStale = false;
      if (!cur) {
        try {
          const st = fs.statSync(lockPath);
          isStale = Date.now() - st.mtimeMs > 3000;
        } catch {
          isStale = true;
        }
      } else if (
        !isPidAliveLocal(cur.pid) ||
        (Number.isFinite(cur.ts) && Date.now() - cur.ts > APPROVAL_LOCK_STALE_MS)
      ) {
        isStale = true;
      }

      if (isStale) {
        try { fs.unlinkSync(lockPath); } catch {}
        continue;
      }
      sleepSyncMs(15);
    }
  }

  if (!acquired) {
    throw makePreconditionError(
      "APPROVAL_CONFLICT",
      `Timed out acquiring approval CAS lock for job "${jobId}".`,
      { httpStatus: 409, job_id: jobId }
    );
  }

  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function normalizeApprovalDecision(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "approve" || val === "yes" || val === "y" || val === "allow") return "approve";
  if (val === "deny" || val === "no" || val === "n" || val === "reject") return "deny";
  if (val === "abort" || val === "cancel" || val === "stop" || val === "kill") return "abort";
  throw makePreconditionError(
    "INVALID_APPROVAL_DECISION",
    `Invalid approval decision "${raw}". Expected "approve" (--yes), "deny" (--no), or "abort" (--abort).`,
    { httpStatus: 400 }
  );
}

export function extractCandidateFilePaths(args = {}) {
  if (!args || typeof args !== "object") return [];
  const out = [];
  const seen = new Set();
  for (const key of PATH_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      const trimmed = val.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          const trimmed = item.trim();
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
          }
        }
      }
    }
  }
  return out;
}

function isInsideRoot(realRoot, targetReal) {
  const rel = path.relative(realRoot, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveCandidateForHash(realRoot, rawPath) {
  const target = String(rawPath || "").trim();
  if (!target) return null;
  if (target.includes("\0")) {
    throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", "Candidate path contains NUL byte.");
  }
  const candidate = path.resolve(realRoot, target);

  if (fs.existsSync(candidate)) {
    const realPath = fs.realpathSync(candidate);
    if (!isInsideRoot(realRoot, realPath)) {
      throw new ToolSandboxError(
        "PATH_SANDBOX_BLOCKED",
        `Candidate path escapes workspace boundary: ${target}`,
        { target }
      );
    }
    const rel = path.relative(realRoot, realPath) || ".";
    return { exists: true, realPath, relPath: rel };
  }

  // Non-existent target (e.g. pending file creation): verify nearest existing ancestor is inside realRoot
  let ancestor = path.dirname(candidate);
  while (ancestor && !fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let ancestorReal;
  try {
    ancestorReal = fs.realpathSync(ancestor);
  } catch {
    throw new ToolSandboxError("PATH_SANDBOX_BLOCKED", `Cannot resolve parent directory for ${target}`);
  }
  if (!isInsideRoot(realRoot, ancestorReal)) {
    throw new ToolSandboxError(
      "PATH_SANDBOX_BLOCKED",
      `Candidate parent directory escapes workspace boundary: ${target}`,
      { target }
    );
  }
  const rel = path.relative(realRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ToolSandboxError(
      "PATH_SANDBOX_BLOCKED",
      `Candidate path escapes workspace boundary: ${target}`,
      { target }
    );
  }
  return { exists: false, realPath: candidate, relPath: rel || "." };
}

function hashRegularFileSha256(realPath, maxBytes = 16 * 1024 * 1024) {
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(realPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return `nonfile:${st.mode}:${st.size}`;
    }
    if (st.size > maxBytes) {
      return `oversized:${st.size}:${Math.floor(st.mtimeMs)}`;
    }
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(16384);
    let total = 0;
    while (total < maxBytes) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      total += n;
    }
    return hash.digest("hex");
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Compute deterministic SHA-256 digests for existing target files (and `null` for non-existent paths)
 * inside `wsRoot` to detect TOCTOU file swaps while parked in `WAITING_HUMAN`.
 */
export function computeFileHashes(wsRoot, candidatePaths = []) {
  if (!wsRoot || !Array.isArray(candidatePaths) || candidatePaths.length === 0) {
    return {};
  }
  const realRoot = assertValidWorkspaceRoot(wsRoot);
  const hashes = {};
  for (const rawPath of candidatePaths) {
    const resolved = resolveCandidateForHash(realRoot, rawPath);
    if (!resolved) continue;
    if (!resolved.exists) {
      hashes[resolved.relPath] = null;
    } else {
      hashes[resolved.relPath] = hashRegularFileSha256(resolved.realPath);
    }
  }
  return hashes;
}

/**
 * Re-compute hashes for all entries in `baseFileHashes` and detect any workspace mutation.
 * Supports BOTH `null` and `"__NEW_FILE__"` sentinels for newly created files:
 * if the file was created while parked in `WAITING_HUMAN`, fails with a mismatch.
 */
export function verifyBaseFileHashes(wsRoot, baseFileHashes = {}) {
  if (!baseFileHashes || typeof baseFileHashes !== "object") {
    return { ok: true, mismatches: [] };
  }
  const entries = Object.entries(baseFileHashes);
  if (entries.length === 0) {
    return { ok: true, mismatches: [] };
  }
  const realRoot = assertValidWorkspaceRoot(wsRoot);
  const mismatches = [];
  for (const [relPath, expectedHash] of entries) {
    const expectsAbsent = expectedHash === null || expectedHash === NEW_FILE_SENTINEL;
    let actualHash = null;
    try {
      const resolved = resolveCandidateForHash(realRoot, relPath);
      if (resolved && resolved.exists) {
        actualHash = hashRegularFileSha256(resolved.realPath);
      } else {
        actualHash = null;
      }
    } catch (err) {
      mismatches.push({
        path: relPath,
        expected: expectedHash,
        actual: null,
        error: err?.code || String(err),
      });
      continue;
    }
    if (expectsAbsent) {
      if (actualHash !== null) {
        mismatches.push({
          path: relPath,
          expected: expectedHash,
          actual: actualHash,
          reason: "new_file_created_while_parked",
        });
      }
    } else if (actualHash !== expectedHash) {
      mismatches.push({
        path: relPath,
        expected: expectedHash,
        actual: actualHash,
      });
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

export function buildApprovalPreview({ tool, args = {}, toolSpec = null } = {}) {
  const risk = toolSpec?.risk || "exec";
  const rawSummary = `${tool} [risk=${risk}] ${canonicalJson(args || {})}`;
  const scrubbed = redactSecrets(rawSummary).text;
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 497)}...` : scrubbed;
}

export function buildPendingApprovalRecord({
  call,
  toolSpec = null,
  wsRoot = null,
  ttlMs = DEFAULT_APPROVAL_TTL_MS,
  nowMs = Date.now(),
  hopIndex = 0,
  candidatePaths = null,
  preview = null,
  baseFileHashes = null,
  affectedFiles = null,
  diffStats = null,
} = {}) {
  const toolName = String(call?.tool || "").trim();
  const callId = String(call?.call_id || "").trim();
  const canonicalArgs = JSON.parse(canonicalJson(call?.args || {}));
  const argsHash = hashCanonicalArgs(toolName, canonicalArgs);
  const pathsToHash = Array.isArray(candidatePaths)
    ? candidatePaths
    : extractCandidateFilePaths(canonicalArgs);
  const resolvedBaseHashes =
    baseFileHashes && typeof baseFileHashes === "object"
      ? { ...baseFileHashes }
      : wsRoot && pathsToHash.length > 0
        ? computeFileHashes(wsRoot, pathsToHash)
        : {};
  const safeTtlMs = Math.max(10_000, Number(ttlMs) || DEFAULT_APPROVAL_TTL_MS);

  const effectivePreview =
    typeof preview === "string" && preview.trim()
      ? redactSecrets(preview).text.slice(0, 16384)
      : buildApprovalPreview({ tool: toolName, args: canonicalArgs, toolSpec });
  const resolvedAffected =
    Array.isArray(affectedFiles) && affectedFiles.length > 0
      ? affectedFiles.map(String)
      : Object.keys(resolvedBaseHashes);

  return {
    call_id: callId,
    tool: toolName,
    risk: toolSpec?.risk || "exec",
    canonical_args: canonicalArgs,
    args_hash: argsHash,
    base_file_hashes: resolvedBaseHashes,
    affected_files: resolvedAffected,
    diff_stats: diffStats && typeof diffStats === "object" ? { ...diffStats } : null,
    preview: effectivePreview,
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + safeTtlMs).toISOString(),
    status: "pending",
    hop_index: hopIndex,
  };
}

/**
 * Persist `WAITING_HUMAN` job state (`schemaVersion: 2`) and emit `TOOL_APPROVAL_REQUIRED`.
 * Caller MUST immediately release the browser tab and provider lock (`0s` hold).
 */
export function parkJobForApproval(stateDir, jobId, pendingApproval, extra = {}) {
  const paths = getJobPaths(stateDir, jobId);
  const patch = {
    schemaVersion: JOB_STATE_SCHEMA_VERSION,
    status: "waiting_human",
    phase: "waiting_human",
    needs_human_reason: "tool_approval_required",
    pending_approval: pendingApproval,
    heartbeat_at: new Date().toISOString(),
    ...extra,
  };
  const nextState = patchJobState(stateDir, jobId, patch);
  appendEvent(paths.jobDir, "TOOL_APPROVAL_REQUIRED", {
    job_id: jobId,
    call_id: pendingApproval.call_id,
    tool: pendingApproval.tool,
    risk: pendingApproval.risk,
    args_hash: pendingApproval.args_hash,
    affected_files: Array.isArray(pendingApproval.affected_files) ? pendingApproval.affected_files : [],
    diff_stats: pendingApproval.diff_stats || null,
    preview: pendingApproval.preview,
    expires_at: pendingApproval.expires_at,
    hop_index: pendingApproval.hop_index ?? 0,
    conversation_url: nextState?.conversation_url || extra.conversation_url || null,
  });
  return nextState;
}

export function getJobPendingApproval(stateDir, jobId) {
  const state = readJobState(stateDir, jobId);
  if (!state) return null;
  return state.pending_approval || null;
}

/**
 * Atomic 3-way approval resolution (`approve` | `deny` | `abort`) with per-job lockfile CAS (`409 Conflict`
 * on double-submit/expiry) and `base_file_hashes` + `args_hash` + workspace sandbox TOCTOU verification.
 *
 * - `approve` (--yes): CAS `waiting_human -> running (executing)`, re-verify sandbox + `args_hash` +
 *   `base_file_hashes`, execute tool via `registry`, format untrusted envelope, persist resume state,
 *   and invoke `resumeRunner` if provided (Conversation Resume).
 * - `deny` (--no): CAS transition, format `<untrusted_data_...>` envelope with `status: "denied_by_human"`,
 *   persist resume state, and invoke `resumeRunner` if provided.
 * - `abort` (--abort): CAS transition to `aborted` (`ABORTED_BY_HUMAN`) with ZERO further cloud sends
 *   and ZERO circuit-breaker increment.
 */
export async function resolveJobApproval(
  stateDir,
  jobId,
  callId,
  {
    decision,
    actor = "human",
    nowMs = Date.now(),
    registry = null,
    resumeRunner = null,
  } = {}
) {
  const normDecision = normalizeApprovalDecision(decision);
  const normCallId = String(callId || "").trim();
  const paths = getJobPaths(stateDir, jobId);
  const isoNow = new Date(nowMs).toISOString();

  // Phase 1: Atomic CAS under exclusive per-job approval lock
  const cas = withApprovalLock(stateDir, jobId, () => {
    const state = readJobState(stateDir, jobId);
    if (!state) {
      throw makePreconditionError(
        "APPROVAL_NOT_FOUND",
        `Job not found: "${jobId}".`,
        { httpStatus: 404, job_id: jobId, call_id: normCallId }
      );
    }

    const pending = state.pending_approval || null;
    const history = Array.isArray(state.approval_history) ? state.approval_history : [];

    if (!pending || pending.call_id !== normCallId) {
      if (history.some((entry) => entry && entry.call_id === normCallId)) {
        throw makePreconditionError(
          "APPROVAL_CONFLICT",
          `Approval call "${normCallId}" on job "${jobId}" was already resolved.`,
          { httpStatus: 409, job_id: jobId, call_id: normCallId, already_resolved: true }
        );
      }
      throw makePreconditionError(
        "APPROVAL_NOT_FOUND",
        `Pending approval "${normCallId}" not found on job "${jobId}".`,
        { httpStatus: 404, job_id: jobId, call_id: normCallId }
      );
    }

    if (state.status !== "waiting_human" || pending.status !== "pending") {
      throw makePreconditionError(
        "APPROVAL_CONFLICT",
        `Approval call "${normCallId}" on job "${jobId}" cannot be resolved (job status="${state.status}", approval status="${pending.status}").`,
        {
          httpStatus: 409,
          job_id: jobId,
          call_id: normCallId,
          status: state.status,
          pending_status: pending.status,
        }
      );
    }

    const expiresAtMs = pending.expires_at ? Date.parse(pending.expires_at) : NaN;
    if (normDecision !== "abort" && Number.isFinite(expiresAtMs) && nowMs > expiresAtMs) {
      const expiredEntry = {
        ...pending,
        status: "expired",
        resolved_by: actor,
        resolved_at: isoNow,
      };
      const expiredState = {
        ...state,
        schemaVersion: JOB_STATE_SCHEMA_VERSION,
        status: "aborted",
        phase: "approval_expired",
        needs_human_reason: null,
        pending_approval: null,
        approval_history: [...history, expiredEntry],
        error: {
          code: "ABORTED_APPROVAL_TIMEOUT",
          category: "PRECONDITION_ERROR",
          message: `Approval request "${normCallId}" expired at ${pending.expires_at}.`,
        },
        completed_at: isoNow,
        updated_at: isoNow,
      };
      writeJsonAtomic(paths.statePath, expiredState);
      throw makePreconditionError(
        "APPROVAL_CONFLICT",
        `Approval request "${normCallId}" has expired.`,
        { httpStatus: 409, job_id: jobId, call_id: normCallId, expired: true }
      );
    }

    if (normDecision === "abort") {
      const resolvedEntry = {
        ...pending,
        status: "aborted",
        decision: "abort",
        resolved_by: actor,
        resolved_at: isoNow,
      };
      const abortedState = {
        ...state,
        schemaVersion: JOB_STATE_SCHEMA_VERSION,
        status: "aborted",
        phase: "aborted",
        reason: "ABORTED_BY_HUMAN",
        needs_human_reason: null,
        pending_approval: null,
        approval_history: [...history, resolvedEntry],
        error: {
          code: "ABORTED_BY_HUMAN",
          category: "PRECONDITION_ERROR",
          message: `Job aborted by ${actor} at tool approval gate for "${pending.tool}" (${normCallId}).`,
        },
        completed_at: isoNow,
        updated_at: isoNow,
      };
      writeJsonAtomic(paths.statePath, abortedState);
      return { state: abortedState, pending, history };
    }

    // approve or deny: atomically claim transition out of waiting_human -> executing/resuming
    const claimedPending = {
      ...pending,
      status: normDecision === "approve" ? "executing" : "denied",
      decision: normDecision,
      resolved_by: actor,
      resolved_at: isoNow,
    };
    const claimedState = {
      ...state,
      schemaVersion: JOB_STATE_SCHEMA_VERSION,
      status: "running",
      phase: normDecision === "approve" ? "executing_approved_tool" : "resuming_after_deny",
      needs_human_reason: null,
      pending_approval: claimedPending,
      heartbeat_at: isoNow,
      updated_at: isoNow,
    };
    writeJsonAtomic(paths.statePath, claimedState);
    return { state: claimedState, pending, history };
  });

  const { state: claimedState, pending, history } = cas;

  // Decision 3: ABORT — zero further cloud messages, zero circuit-breaker increment
  if (normDecision === "abort") {
    appendEvent(paths.jobDir, "TOOL_APPROVAL_RESOLVED", {
      job_id: jobId,
      call_id: normCallId,
      tool: pending.tool,
      decision: "abort",
      actor,
      reason: "ABORTED_BY_HUMAN",
    });
    appendEvent(paths.jobDir, "JOB_ABORTED", {
      reason: "ABORTED_BY_HUMAN",
      call_id: normCallId,
      tool: pending.tool,
      actor,
    });
    return {
      ok: true,
      job_id: jobId,
      call_id: normCallId,
      tool: pending.tool,
      decision: "abort",
      status: "aborted",
      reason: "ABORTED_BY_HUMAN",
      resumed: false,
      state: claimedState,
    };
  }

  const loopState = claimedState.tool_loop_state && typeof claimedState.tool_loop_state === "object"
    ? { ...claimedState.tool_loop_state }
    : {};
  const maxToolHops = Math.max(1, Math.min(10, Number(claimedState.max_tool_hops || loopState.max_tool_hops) || 4));
  const currentHopCount = Number(claimedState.hop_count) || 0;
  const nextHopCount = currentHopCount + 1;
  const isFinalHop = nextHopCount >= maxToolHops;
  const prevNonce = loopState.active_nonce || null;
  const nextNonce = isFinalHop ? null : generateHopNonce();
  const existingHops = Array.isArray(claimedState.tool_hops) ? [...claimedState.tool_hops] : [];
  const seenCallIds = Array.from(new Set([...(Array.isArray(loopState.seen_call_ids) ? loopState.seen_call_ids : []), normCallId]));
  const seenArgHashes = {
    ...(loopState.seen_arg_hashes && typeof loopState.seen_arg_hashes === "object" ? loopState.seen_arg_hashes : {}),
  };
  seenArgHashes[pending.args_hash] = (Number(seenArgHashes[pending.args_hash]) || 0) + 1;

  // Decision 2: DENY — inject denied_by_human envelope and resume conversation
  if (normDecision === "deny") {
    const envelope = formatToolResultEnvelope({
      callId: normCallId,
      tool: pending.tool,
      status: "denied_by_human",
      content: `The human operator denied execution of tool "${pending.tool}". Do not retry this tool call; proceed gracefully and provide your final answer with the information available.`,
      nextHopNonce: nextNonce,
      activeNonce: prevNonce,
      isFinalHop,
    });

    const hopEntry = {
      hop: nextHopCount,
      call_id: normCallId,
      tool: pending.tool,
      risk: pending.risk,
      args_hash: pending.args_hash,
      status: "denied_by_human",
      approval_decision: "deny",
      actor,
      ts: isoNow,
    };
    const resolvedEntry = {
      ...pending,
      status: "denied",
      decision: "deny",
      resolved_by: actor,
      resolved_at: isoNow,
    };
    const nextState = patchJobState(stateDir, jobId, {
      schemaVersion: JOB_STATE_SCHEMA_VERSION,
      status: "running",
      phase: "queued_resume_after_deny",
      pending_approval: null,
      approval_history: [...history, resolvedEntry],
      hop_count: nextHopCount,
      tool_hops: [...existingHops, hopEntry],
      resume_tool_envelope: envelope.prompt,
      tool_loop_state: {
        ...loopState,
        max_tool_hops: maxToolHops,
        active_nonce: nextNonce,
        final_hop_only: isFinalHop,
        seen_call_ids: seenCallIds,
        seen_arg_hashes: seenArgHashes,
        protocol_error_streak: 0,
      },
    });

    appendEvent(paths.jobDir, "TOOL_APPROVAL_RESOLVED", {
      job_id: jobId,
      call_id: normCallId,
      tool: pending.tool,
      decision: "deny",
      actor,
    });
    appendEvent(paths.jobDir, "TOOL_RESULT", {
      hop: nextHopCount,
      call_id: normCallId,
      tool: pending.tool,
      status: "denied_by_human",
      truncated: false,
      redactions_count: 0,
    });

    let resumeResult = null;
    if (typeof resumeRunner === "function") {
      resumeResult = await resumeRunner({
        stateDir,
        jobId,
        state: nextState,
        envelope,
        decision: "deny",
      });
    }

    return {
      ok: true,
      job_id: jobId,
      call_id: normCallId,
      tool: pending.tool,
      decision: "deny",
      status: resumeResult?.status || nextState.status,
      envelope,
      resumed: typeof resumeRunner === "function",
      resume_result: resumeResult,
      state: resumeResult || nextState,
    };
  }

  // Decision 1: APPROVE — re-verify args_hash, workspace sandbox, and base_file_hashes (TOCTOU)
  const recomputedArgsHash = hashCanonicalArgs(pending.tool, pending.canonical_args || {});
  if (recomputedArgsHash !== pending.args_hash) {
    const errMsg = `TOCTOU args_hash mismatch for "${pending.tool}" (${normCallId}): approval payload was mutated.`;
    const rejectedEntry = {
      ...pending,
      status: "rejected_toctou",
      decision: "approve",
      resolved_by: actor,
      resolved_at: isoNow,
      reason: "args_hash_mismatch",
    };
    patchJobState(stateDir, jobId, {
      schemaVersion: JOB_STATE_SCHEMA_VERSION,
      status: "failed_precondition",
      phase: "toctou_hash_mismatch",
      pending_approval: null,
      approval_history: [...history, rejectedEntry],
      error: {
        code: "TOCTOU_HASH_MISMATCH",
        category: "PRECONDITION_ERROR",
        message: errMsg,
      },
      completed_at: isoNow,
    });
    appendEvent(paths.jobDir, "TOOL_APPROVAL_RESOLVED", {
      job_id: jobId,
      call_id: normCallId,
      tool: pending.tool,
      decision: "approve",
      outcome: "toctou_hash_mismatch",
      actor,
    });
    throw makePreconditionError("TOCTOU_HASH_MISMATCH", errMsg, {
      httpStatus: 409,
      job_id: jobId,
      call_id: normCallId,
      reason: "args_hash_mismatch",
    });
  }

  const wsRoot = claimedState.workspace || null;
  if (wsRoot) {
    try {
      assertValidWorkspaceRoot(wsRoot);
    } catch (err) {
      const errMsg = `Workspace sandbox verification failed prior to approved execution: ${err?.message || String(err)}`;
      patchJobState(stateDir, jobId, {
        schemaVersion: JOB_STATE_SCHEMA_VERSION,
        status: "failed_precondition",
        phase: "toctou_hash_mismatch",
        pending_approval: null,
        approval_history: [
          ...history,
          { ...pending, status: "rejected_sandbox", decision: "approve", resolved_by: actor, resolved_at: isoNow },
        ],
        error: {
          code: "TOCTOU_HASH_MISMATCH",
          category: "PRECONDITION_ERROR",
          message: errMsg,
        },
        completed_at: isoNow,
      });
      throw makePreconditionError("TOCTOU_HASH_MISMATCH", errMsg, { httpStatus: 409 });
    }

    const toctouCheck = verifyBaseFileHashes(wsRoot, pending.base_file_hashes || {});
    if (!toctouCheck.ok) {
      const changed = toctouCheck.mismatches.map((m) => m.path).join(", ");
      const errMsg = `TOCTOU file hash mismatch detected for approved tool "${pending.tool}" (${normCallId}): workspace file(s) changed since approval request (${changed}). Execution aborted.`;
      const rejectedEntry = {
        ...pending,
        status: "rejected_toctou",
        decision: "approve",
        resolved_by: actor,
        resolved_at: isoNow,
        mismatches: toctouCheck.mismatches,
      };
      patchJobState(stateDir, jobId, {
        schemaVersion: JOB_STATE_SCHEMA_VERSION,
        status: "failed_precondition",
        phase: "toctou_hash_mismatch",
        pending_approval: null,
        approval_history: [...history, rejectedEntry],
        error: {
          code: "TOCTOU_HASH_MISMATCH",
          category: "PRECONDITION_ERROR",
          message: errMsg,
          details: { mismatches: toctouCheck.mismatches },
        },
        completed_at: isoNow,
      });
      appendEvent(paths.jobDir, "TOOL_APPROVAL_RESOLVED", {
        job_id: jobId,
        call_id: normCallId,
        tool: pending.tool,
        decision: "approve",
        outcome: "toctou_hash_mismatch",
        mismatches: toctouCheck.mismatches,
        actor,
      });
      throw makePreconditionError("TOCTOU_HASH_MISMATCH", errMsg, {
        httpStatus: 409,
        job_id: jobId,
        call_id: normCallId,
        mismatches: toctouCheck.mismatches,
      });
    }
  }

  // Execute approved tool via registry (never skipped; stdout/stderr redacted by registry)
  const effectiveRegistry =
    registry ||
    createToolRegistry({
      toolsMode: claimedState.tools || "all",
      workspace: wsRoot,
      skillDirs: Array.isArray(claimedState.skill_dirs) ? claimedState.skill_dirs : [],
      allowSkills: Array.isArray(claimedState.allow_skills) ? claimedState.allow_skills : [],
      toolConfigPath: claimedState.tool_config || null,
    });

  const startedExecMs = Date.now();
  const execRes = await effectiveRegistry.executeToolCall(
    {
      call_id: normCallId,
      tool: pending.tool,
      args: pending.canonical_args || {},
    },
    {
      approved: true,
      actor,
      activeNonce: prevNonce,
      nextHopNonce: nextNonce,
    }
  );
  const durationMs = Math.max(0, Date.now() - startedExecMs);

  const envelope = formatToolResultEnvelope({
    callId: normCallId,
    tool: pending.tool,
    status: execRes.ok ? "ok" : "error",
    content: execRes.text || "",
    nextHopNonce: nextNonce,
    activeNonce: prevNonce,
    isFinalHop,
    truncated: Boolean(execRes.truncated),
    redactionsCount: Number(execRes.redactionsCount) || 0,
  });

  const hopRedactions = Math.max(Number(execRes.redactionsCount) || 0, Number(envelope.redactionsCount) || 0);
  const totalRedactions = (Number(claimedState.redactions_count) || 0) + hopRedactions;

  const hopEntry = {
    hop: nextHopCount,
    call_id: normCallId,
    tool: pending.tool,
    risk: pending.risk,
    args_hash: pending.args_hash,
    status: execRes.ok ? "ok" : "error",
    code: execRes.code || null,
    approval_decision: "approve",
    actor,
    duration_ms: durationMs,
    truncated: Boolean(envelope.truncated),
    redactions_count: hopRedactions,
    ts: new Date().toISOString(),
  };

  const resolvedEntry = {
    ...pending,
    status: "approved",
    decision: "approve",
    resolved_by: actor,
    resolved_at: isoNow,
    execution_ok: Boolean(execRes.ok),
    duration_ms: durationMs,
  };

  // Track written file metadata & refresh workspace_changes (Git Audit) when executing a write tool
  const existingWrittenRecords = Array.isArray(claimedState.written_records)
    ? [...claimedState.written_records]
    : [];
  let updatedWrittenRecords = existingWrittenRecords;
  let workspaceChanges = claimedState.workspace_changes || null;

  if (execRes.ok && (pending.risk === "write" || pending.tool === "fs_write" || pending.tool === "fs_patch")) {
    const wr = execRes.write_record && typeof execRes.write_record === "object" ? execRes.write_record : null;
    const targetPath =
      wr?.path ||
      execRes.path ||
      execRes.meta?.path ||
      (Array.isArray(pending.affected_files) && pending.affected_files[0]) ||
      pending.canonical_args?.path ||
      null;
    const expectedBase = targetPath && pending.base_file_hashes ? pending.base_file_hashes[targetPath] : undefined;
    const isNewFile =
      typeof wr?.is_new_file === "boolean"
        ? wr.is_new_file
        : typeof execRes.is_new_file === "boolean"
          ? execRes.is_new_file
          : typeof execRes.meta?.is_new_file === "boolean"
            ? execRes.meta.is_new_file
            : Boolean(pending.diff_stats?.isNewFile || expectedBase === NEW_FILE_SENTINEL || expectedBase === null);
    if (targetPath) {
      updatedWrittenRecords = [
        ...existingWrittenRecords,
        {
          path: targetPath,
          tool: pending.tool,
          call_id: normCallId,
          is_new_file: isNewFile,
          bytes_written: wr?.bytes_written ?? execRes.bytes_written ?? execRes.meta?.bytes_written ?? null,
          sha256: wr?.sha256 ?? execRes.sha256 ?? execRes.meta?.sha256 ?? null,
          diff_summary: wr?.diff_summary ?? execRes.diff_summary ?? execRes.meta?.diff_summary ?? null,
          ts: new Date().toISOString(),
        },
      ];
    }
    if (wsRoot) {
      try {
        const gitAudit = await import("./git-audit.mjs");
        if (typeof gitAudit.computeWorkspaceChanges === "function") {
          workspaceChanges = await gitAudit.computeWorkspaceChanges(
            wsRoot,
            claimedState.workspace_baseline || null,
            updatedWrittenRecords
          );
        }
      } catch {
        // Fallback when git-audit.mjs is not yet present or fails
        const created = [];
        const modified = [];
        for (const rec of updatedWrittenRecords) {
          if (rec.is_new_file) {
            if (!created.includes(rec.path)) created.push(rec.path);
          } else if (!modified.includes(rec.path)) {
            modified.push(rec.path);
          }
        }
        workspaceChanges = {
          git_available: false,
          head_before: null,
          created,
          modified,
          diff_stat: null,
          write_count: updatedWrittenRecords.length,
        };
      }
    }
  }

  const nextState = patchJobState(stateDir, jobId, {
    schemaVersion: JOB_STATE_SCHEMA_VERSION,
    status: "running",
    phase: "queued_resume_after_approval",
    pending_approval: null,
    approval_history: [...history, resolvedEntry],
    hop_count: nextHopCount,
    tool_hops: [...existingHops, hopEntry],
    redactions_count: totalRedactions,
    written_records: updatedWrittenRecords,
    ...(workspaceChanges ? { workspace_changes: workspaceChanges } : {}),
    resume_tool_envelope: envelope.prompt,
    tool_loop_state: {
      ...loopState,
      max_tool_hops: maxToolHops,
      active_nonce: nextNonce,
      final_hop_only: isFinalHop,
      seen_call_ids: seenCallIds,
      seen_arg_hashes: seenArgHashes,
      protocol_error_streak: 0,
    },
  });

  if (workspaceChanges) {
    appendEvent(paths.jobDir, "WORKSPACE_DIFF_CAPTURED", {
      job_id: jobId,
      call_id: normCallId,
      ...workspaceChanges,
    });
  }

  appendEvent(paths.jobDir, "TOOL_APPROVAL_RESOLVED", {
    job_id: jobId,
    call_id: normCallId,
    tool: pending.tool,
    decision: "approve",
    execution_ok: Boolean(execRes.ok),
    duration_ms: durationMs,
    actor,
  });
  appendEvent(paths.jobDir, "TOOL_RESULT", {
    hop: nextHopCount,
    call_id: normCallId,
    tool: pending.tool,
    status: execRes.ok ? "ok" : "error",
    duration_ms: durationMs,
    truncated: Boolean(envelope.truncated),
    redactions_count: hopRedactions,
  });

  let resumeResult = null;
  if (typeof resumeRunner === "function") {
    resumeResult = await resumeRunner({
      stateDir,
      jobId,
      state: nextState,
      envelope,
      decision: "approve",
      toolResult: execRes,
    });
  }

  return {
    ok: true,
    job_id: jobId,
    call_id: normCallId,
    tool: pending.tool,
    decision: "approve",
    status: resumeResult?.status || nextState.status,
    tool_result: execRes,
    envelope,
    resumed: typeof resumeRunner === "function",
    resume_result: resumeResult,
    state: resumeResult || nextState,
  };
}
