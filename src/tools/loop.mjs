/**
 * Host-Authoritative Multi-Hop Tool-Call Loop FSM (`web-ai-tool-call/v1`)
 * for v2.3.0 Bidirectional Local Skill & Tool-Call Bridge.
 * Zero runtime dependencies.
 *
 * Responsibilities:
 * - Elapsed-aware intra-hop pacing (`safe`: max(3s, jitter(15-25s) - elapsed); `turbo`: 1-2s settle)
 * - Per-hop guardrail debit via unified `rate-ledger.mjs` (1 message per hop) + remaining-quota check
 * - Strict DOM stale-turn barrier `(prevAssistantTurnCount, prevLastTurnDigest)`
 * - Single-call-per-turn parsing, schema validation, 2-strike protocol-error breaker,
 *   SHA-256 duplicate-call loop breaker, and `--max-tool-hops` ceiling (default 4, hard cap 10)
 * - Hard `WAITING_HUMAN` gate for ANY `tool.risk !== "read"` (NEVER bypassed in `turbo`)
 * - Warm-tab crash/detach detection for 1x automatic Conversation Resume fallback
 */

import crypto from "node:crypto";
import {
  SAFETY_MODES,
  SAFETY_ERROR_CODES,
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
  reserveSubmissionSlot,
  commitSafetyReservation,
  rollbackSafetyReservation,
  getRateUsageSnapshot,
} from "../safety/index.mjs";
import {
  validateToolArgs,
  canonicalJson,
  hashCanonicalArgs,
} from "./schema.mjs";
import {
  generateHopNonce,
  buildToolManifestPrompt,
  parseToolCallFromMarkdown,
  formatToolResultEnvelope,
} from "./protocol.mjs";
import { createToolRegistry } from "./registry.mjs";
import {
  JOB_STATE_SCHEMA_VERSION,
  buildPendingApprovalRecord,
  parkJobForApproval,
} from "./approvals.mjs";

export const DEFAULT_MAX_TOOL_HOPS = 4;
export const MAX_TOOL_HOPS_CEILING = 10;
export const SAFE_INTRA_HOP_MIN_MS = 15_000;
export const SAFE_INTRA_HOP_MAX_MS = 25_000;
export const SAFE_INTRA_HOP_FLOOR_MS = 3_000;
export const TURBO_INTRA_HOP_MIN_MS = 1_000;
export const TURBO_INTRA_HOP_MAX_MS = 2_000;

function makePreconditionError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

/**
 * Elapsed-aware send-to-send intra-hop delay:
 * - `safe`: `max(3000, jitter(15_000..25_000) - elapsedSinceLastSendMs)`
 *   (preserves 30-45s cooldown across distinct jobs in `rate-ledger.mjs`)
 * - `turbo`: `1000..2000ms` DOM settle delay
 */
export function computeIntraHopDelayMs({
  safetyMode = SAFETY_MODES.SAFE,
  elapsedSinceLastSendMs = 0,
  rng = Math.random,
} = {}) {
  const r = Math.min(1, Math.max(0, Number(rng()) || 0));
  if (safetyMode === SAFETY_MODES.TURBO) {
    return Math.round(TURBO_INTRA_HOP_MIN_MS + r * (TURBO_INTRA_HOP_MAX_MS - TURBO_INTRA_HOP_MIN_MS));
  }
  const targetMs = Math.round(
    SAFE_INTRA_HOP_MIN_MS + r * (SAFE_INTRA_HOP_MAX_MS - SAFE_INTRA_HOP_MIN_MS)
  );
  const elapsed = Math.max(0, Number(elapsedSinceLastSendMs) || 0);
  return Math.max(SAFE_INTRA_HOP_FLOOR_MS, targetMs - elapsed);
}

/**
 * Read remaining 1h/24h quota for a provider under the active safety mode.
 */
export function getRemainingProviderQuota(
  stateDir,
  provider,
  safetyMode = SAFETY_MODES.SAFE,
  { nowMs = Date.now() } = {}
) {
  if (!stateDir) {
    const policy = safetyMode === SAFETY_MODES.TURBO ? DEFAULT_TURBO_POLICY : DEFAULT_SAFE_POLICY;
    return {
      remaining_1h: policy.maxPerHour,
      remaining_24h: policy.maxPerDay,
      remaining_min: Math.min(policy.maxPerHour, policy.maxPerDay),
      used_1h: 0,
      used_24h: 0,
      limit_1h: policy.maxPerHour,
      limit_24h: policy.maxPerDay,
    };
  }
  const snap = getRateUsageSnapshot(stateDir, safetyMode, { nowMs });
  const metrics = snap.providers?.[String(provider || "").toLowerCase()] || null;
  if (!metrics) {
    return {
      remaining_1h: snap.limits.max_per_hour,
      remaining_24h: snap.limits.max_per_day,
      remaining_min: Math.min(snap.limits.max_per_hour, snap.limits.max_per_day),
      used_1h: 0,
      used_24h: 0,
      limit_1h: snap.limits.max_per_hour,
      limit_24h: snap.limits.max_per_day,
    };
  }
  return {
    remaining_1h: metrics.remaining_1h,
    remaining_24h: metrics.remaining_24h,
    remaining_min: Math.min(metrics.remaining_1h, metrics.remaining_24h),
    used_1h: metrics.used_1h,
    used_24h: metrics.used_24h,
    limit_1h: metrics.limit_1h,
    limit_24h: metrics.limit_24h,
  };
}

/**
 * Reserve 1 message slot in the unified cross-mode `rate-ledger.mjs` for an intra-hop follow-up.
 * Enforces the active `safetyMode` 1h/24h quota limits while relying on `computeIntraHopDelayMs()`
 * for intra-hop pacing (preserving 30-45s cross-job cooldown in `rate-ledger.mjs`).
 */
export function reserveIntraHopSlot(
  stateDir,
  provider,
  { safetyMode = SAFETY_MODES.SAFE, jobId = null, nowMs = Date.now() } = {}
) {
  const normProvider = String(provider || "").trim().toLowerCase();
  const quota = getRemainingProviderQuota(stateDir, normProvider, safetyMode, { nowMs });
  if (quota.remaining_1h <= 0) {
    throw makePreconditionError(
      SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
      `Provider "${normProvider}" hourly quota exhausted during tool loop (${quota.used_1h}/${quota.limit_1h} in ${safetyMode} mode).`,
      { provider: normProvider, mode: safetyMode, window: "1h", ...quota }
    );
  }
  if (quota.remaining_24h <= 0) {
    throw makePreconditionError(
      SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
      `Provider "${normProvider}" 24-hour quota exhausted during tool loop (${quota.used_24h}/${quota.limit_24h} in ${safetyMode} mode).`,
      { provider: normProvider, mode: safetyMode, window: "24h", ...quota }
    );
  }

  // Reserve atomically under rate-ledger.lock using turbo's 0ms cross-job cooldown check
  // (safe-mode 1h/24h limits were already enforced above, and intra-hop pacing runs before send).
  const reservation = reserveSubmissionSlot(stateDir, normProvider, {
    mode: SAFETY_MODES.TURBO,
    jobId,
    nowMs,
  });

  const remainingAfter = Math.max(0, quota.remaining_min - 1);
  return {
    reservationId: reservation.reservationId,
    provider: normProvider,
    mode: safetyMode,
    remainingBefore: quota.remaining_min,
    remainingAfter,
    commit: () => commitSafetyReservation(stateDir, reservation.reservationId, { provider: normProvider }),
    rollback: () => rollbackSafetyReservation(stateDir, reservation.reservationId, { provider: normProvider }),
  };
}

/**
 * Compute deterministic digest for a DOM turn snapshot to power the strict stale-turn barrier.
 */
export function computeTurnDigest(text) {
  const normalized = String(text ?? "").trim();
  if (!normalized) return "";
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 24);
}

/**
 * Strict DOM stale-turn barrier `(prevAssistantTurnCount, prevLastTurnDigest)`.
 * Prevents parsing hop k's stale DOM text as hop k+1's response on warm tabs.
 */
export function hasTurnBarrierCleared(prevAnchor = {}, currentSnap = {}) {
  const prevCount = Math.max(0, Number(prevAnchor.turnCount) || 0);
  const curCount = Math.max(0, Number(currentSnap.turnCount) || 0);
  if (curCount <= prevCount) {
    return false;
  }
  const curDigest =
    typeof currentSnap.lastTurnDigest === "string" && currentSnap.lastTurnDigest
      ? currentSnap.lastTurnDigest
      : computeTurnDigest(currentSnap.lastTurnText ?? currentSnap.textSample ?? "");
  if (!curDigest) return false;
  const prevDigest = String(prevAnchor.lastTurnDigest || "");
  if (prevDigest && curDigest === prevDigest && !currentSnap.confirmedNewElement) {
    return false;
  }
  return true;
}

/**
 * Detect whether an error indicates a crashed/detached live browser tab eligible
 * for 1x automatic fallback to Conversation Resume.
 */
export function isTabDetachOrCrashError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  if (
    code === "BROWSER_CRASH" ||
    code === "TARGET_CLOSED" ||
    code === "TAB_DETACHED" ||
    code === "COMPOSER_NOT_FOUND"
  ) {
    return true;
  }
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes("target closed") ||
    msg.includes("session closed") ||
    msg.includes("detached") ||
    msg.includes("execution context was destroyed") ||
    msg.includes("page crashed") ||
    msg.includes("websocket is not open") ||
    msg.includes("cannot find context with specified id") ||
    msg.includes("inspected target navigated or closed") ||
    msg.includes("epipe")
  );
}

/**
 * Create or restore serializable multi-hop loop state.
 */
export function createToolLoopState({
  maxToolHops = DEFAULT_MAX_TOOL_HOPS,
  initialNonce = null,
  hopCount = 0,
  finalHopOnly = false,
  protocolErrorStreak = 0,
  seenCallIds = [],
  seenArgHashes = {},
  toolHops = [],
  redactionsCount = 0,
} = {}) {
  const safeMax = Math.max(
    1,
    Math.min(MAX_TOOL_HOPS_CEILING, Math.floor(Number(maxToolHops) || DEFAULT_MAX_TOOL_HOPS))
  );
  const safeHopCount = Math.max(0, Math.floor(Number(hopCount) || 0));
  const safeFinal = Boolean(finalHopOnly || safeHopCount >= safeMax);
  return {
    maxToolHops: safeMax,
    hopCount: safeHopCount,
    activeNonce: safeFinal ? null : initialNonce || generateHopNonce(),
    finalHopOnly: safeFinal,
    protocolErrorStreak: Math.max(0, Math.floor(Number(protocolErrorStreak) || 0)),
    seenCallIds: Array.isArray(seenCallIds) ? Array.from(new Set(seenCallIds.map(String))) : [],
    seenArgHashes:
      seenArgHashes && typeof seenArgHashes === "object" ? { ...seenArgHashes } : {},
    toolHops: Array.isArray(toolHops) ? [...toolHops] : [],
    redactionsCount: Math.max(0, Number(redactionsCount) || 0),
  };
}

export function serializeToolLoopState(loopState) {
  return {
    max_tool_hops: loopState.maxToolHops,
    active_nonce: loopState.activeNonce,
    final_hop_only: Boolean(loopState.finalHopOnly),
    protocol_error_streak: Number(loopState.protocolErrorStreak) || 0,
    seen_call_ids: Array.isArray(loopState.seenCallIds) ? [...loopState.seenCallIds] : [],
    seen_arg_hashes:
      loopState.seenArgHashes && typeof loopState.seenArgHashes === "object"
        ? { ...loopState.seenArgHashes }
        : {},
  };
}

function buildProtocolRepairPrompt({ code, message, nextNonce, isFinalHop = false }) {
  const lines = [
    `[TOOL PROTOCOL ERROR: ${code}]`,
    `Your previous response violated the web-ai-tool-call/v1 protocol: ${message}`,
    "",
  ];
  if (isFinalHop || !nextNonce) {
    lines.push(
      "[FINAL HOP DIRECTIVE] Tool calling is now closed. Please provide your final answer directly in plain Markdown with NO tool call block."
    );
  } else {
    lines.push(
      `If you want to call a tool, respond ONLY with ONE valid \`\`\`web-ai-tool-call JSON block using the fresh hop_nonce "${nextNonce}" and a fresh call_id.`,
      "Otherwise, provide your final answer directly in normal plain Markdown with no tool call block."
    );
  }
  return lines.join("\n");
}

/**
 * Evaluate one model turn inside the host-authoritative multi-hop tool loop.
 *
 * Possible return actions:
 * - `{ action: "final", markdown, loopState }`
 * - `{ action: "repair_hop", prompt, code, message, nextNonce, loopState }`
 * - `{ action: "continue_hop", prompt, envelope, hopRecord, nextNonce, isFinalHop, duplicateBlocked?, loopState }`
 * - `{ action: "require_approval", pendingApproval, loopState }`  (MUST park in WAITING_HUMAN + 0s lock release!)
 * - `{ action: "loop_detected", code: "ERR_TOOL_LOOP_DETECTED", message, loopState }`
 * - `{ action: "abort_protocol_error", code, message, loopState }`
 * - `{ action: "quota_exhausted", code: "QUOTA_EXCEEDED", message, loopState }`
 */
export async function evaluateHopOutput({
  markdown,
  loopState,
  registry,
  stateDir = null,
  provider = "gemini",
  safetyMode = SAFETY_MODES.SAFE,
  wsRoot = null,
  nowMs = Date.now(),
  onEvent = null,
} = {}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const parsed = parseToolCallFromMarkdown(markdown, {
    expectedNonce: loopState.activeNonce,
    seenCallIds: loopState.seenCallIds,
  });

  // 1. Clean plain-Markdown final answer
  if (parsed.kind === "final") {
    loopState.protocolErrorStreak = 0;
    return {
      action: "final",
      markdown: String(markdown ?? ""),
      loopState,
    };
  }

  // 2. Fail-closed protocol violation (max 1 consecutive repair hop; 2nd -> abort)
  if (parsed.kind === "protocol_error") {
    loopState.protocolErrorStreak += 1;
    emit("TOOL_PROTOCOL_ERROR", {
      hop: loopState.hopCount + 1,
      code: parsed.code,
      message: parsed.message,
      streak: loopState.protocolErrorStreak,
    });

    if (loopState.finalHopOnly || loopState.protocolErrorStreak >= 2) {
      return {
        action: "abort_protocol_error",
        code: parsed.code || "TOOL_PROTOCOL_ERROR",
        message: `Protocol error persisted (${parsed.code}): ${parsed.message}`,
        loopState,
      };
    }

    const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs });
    if (quota.remaining_min <= 0) {
      return {
        action: "quota_exhausted",
        code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        message: `Provider "${provider}" quota exhausted before protocol repair hop.`,
        loopState,
      };
    }

    const isFinalAfterRepair = quota.remaining_min <= 1 || loopState.hopCount >= loopState.maxToolHops;
    const nextNonce = isFinalAfterRepair ? null : generateHopNonce();
    loopState.activeNonce = nextNonce;
    loopState.finalHopOnly = isFinalAfterRepair;

    const repairPrompt = buildProtocolRepairPrompt({
      code: parsed.code,
      message: parsed.message,
      nextNonce,
      isFinalHop: isFinalAfterRepair,
    });

    return {
      action: "repair_hop",
      prompt: repairPrompt,
      code: parsed.code,
      message: parsed.message,
      nextNonce,
      isFinalHop: isFinalAfterRepair,
      loopState,
    };
  }

  // 3. Valid single tool_call parsed
  loopState.protocolErrorStreak = 0;
  const call = parsed.call;
  const prevNonce = loopState.activeNonce;

  // Reject tool call if tool calling was already closed on final hop
  if (loopState.finalHopOnly || loopState.hopCount >= loopState.maxToolHops) {
    loopState.protocolErrorStreak += 1;
    emit("TOOL_PROTOCOL_ERROR", {
      hop: loopState.hopCount + 1,
      code: "TOOL_HOPS_EXCEEDED",
      message: `Tool call "${call.tool}" emitted after max_tool_hops (${loopState.maxToolHops}) closed.`,
      streak: loopState.protocolErrorStreak,
    });
    return {
      action: "abort_protocol_error",
      code: "TOOL_HOPS_EXCEEDED",
      message: `Model emitted a tool call ("${call.tool}") after tool calling was closed at hop ${loopState.hopCount}/${loopState.maxToolHops}.`,
      loopState,
    };
  }

  if (!loopState.seenCallIds.includes(call.call_id)) {
    loopState.seenCallIds.push(call.call_id);
  }

  const toolSpec = registry?.getTool ? registry.getTool(call.tool) : null;

  // Unknown or non-allowlisted tool -> return structured error envelope (never executes!)
  if (!toolSpec) {
    const nextHopCount = loopState.hopCount + 1;
    const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs });
    if (quota.remaining_min <= 0) {
      return {
        action: "quota_exhausted",
        code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        message: `Provider "${provider}" quota exhausted during tool loop.`,
        loopState,
      };
    }
    const isFinalHop = nextHopCount >= loopState.maxToolHops || quota.remaining_min <= 1;
    const nextNonce = isFinalHop ? null : generateHopNonce();
    const envelope = formatToolResultEnvelope({
      callId: call.call_id,
      tool: call.tool,
      status: "error",
      content: `UNKNOWN_OR_DISALLOWED_TOOL: Tool "${call.tool}" is not enabled for this run. Use only tools listed in the manifest or provide your final answer.`,
      nextHopNonce: nextNonce,
      activeNonce: prevNonce,
      isFinalHop,
    });
    const hopRecord = {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: call.tool,
      risk: null,
      status: "error",
      code: "UNKNOWN_OR_DISALLOWED_TOOL",
      ts: new Date(nowMs).toISOString(),
    };
    loopState.hopCount = nextHopCount;
    loopState.activeNonce = nextNonce;
    loopState.finalHopOnly = isFinalHop;
    loopState.toolHops.push(hopRecord);

    emit("TOOL_CALL", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: call.tool,
      risk: null,
      allowed: false,
    });
    emit("TOOL_RESULT", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: call.tool,
      status: "error",
      code: "UNKNOWN_OR_DISALLOWED_TOOL",
      is_final_hop: isFinalHop,
    });

    return {
      action: "continue_hop",
      prompt: envelope.prompt,
      envelope,
      hopRecord,
      nextNonce,
      isFinalHop,
      loopState,
    };
  }

  // Validate tool arguments against schema BEFORE hashing/approval/execution
  const validated = validateToolArgs(toolSpec.schema, call.args || {});
  if (!validated.ok) {
    const nextHopCount = loopState.hopCount + 1;
    const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs });
    if (quota.remaining_min <= 0) {
      return {
        action: "quota_exhausted",
        code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        message: `Provider "${provider}" quota exhausted during tool loop.`,
        loopState,
      };
    }
    const isFinalHop = nextHopCount >= loopState.maxToolHops || quota.remaining_min <= 1;
    const nextNonce = isFinalHop ? null : generateHopNonce();
    const errText = `INVALID_TOOL_ARGS: ${validated.errors.join("; ")}`;
    const envelope = formatToolResultEnvelope({
      callId: call.call_id,
      tool: toolSpec.name,
      status: "error",
      content: errText,
      nextHopNonce: nextNonce,
      activeNonce: prevNonce,
      isFinalHop,
    });
    const hopRecord = {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      risk: toolSpec.risk,
      status: "error",
      code: "INVALID_TOOL_ARGS",
      ts: new Date(nowMs).toISOString(),
    };
    loopState.hopCount = nextHopCount;
    loopState.activeNonce = nextNonce;
    loopState.finalHopOnly = isFinalHop;
    loopState.toolHops.push(hopRecord);

    emit("TOOL_CALL", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      risk: toolSpec.risk,
      valid_args: false,
    });
    emit("TOOL_RESULT", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      status: "error",
      code: "INVALID_TOOL_ARGS",
      is_final_hop: isFinalHop,
    });

    return {
      action: "continue_hop",
      prompt: envelope.prompt,
      envelope,
      hopRecord,
      nextNonce,
      isFinalHop,
      loopState,
    };
  }

  const canonicalArgs = JSON.parse(canonicalJson(validated.value));
  const argsHash = hashCanonicalArgs(toolSpec.name, canonicalArgs);

  // SHA-256 duplicate-call loop breaker:
  // 1st repeat (count === 1) -> DUPLICATE_CALL_BLOCKED
  // 2nd repeat (count >= 2)  -> ERR_TOOL_LOOP_DETECTED
  const priorCount = Number(loopState.seenArgHashes[argsHash]) || 0;
  if (priorCount >= 2) {
    emit("TOOL_PROTOCOL_ERROR", {
      hop: loopState.hopCount + 1,
      code: "ERR_TOOL_LOOP_DETECTED",
      tool: toolSpec.name,
      call_id: call.call_id,
      args_hash: argsHash,
      repeat_count: priorCount + 1,
      message: `Duplicate tool call loop detected for "${toolSpec.name}".`,
    });
    return {
      action: "loop_detected",
      code: "ERR_TOOL_LOOP_DETECTED",
      message: `Duplicate tool call loop detected for "${toolSpec.name}" (args_hash=${argsHash.slice(0, 12)} repeated ${priorCount + 1} times).`,
      loopState,
    };
  }
  if (priorCount === 1) {
    loopState.seenArgHashes[argsHash] = 2;
    const nextHopCount = loopState.hopCount + 1;
    const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs });
    if (quota.remaining_min <= 0) {
      return {
        action: "quota_exhausted",
        code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
        message: `Provider "${provider}" quota exhausted during tool loop.`,
        loopState,
      };
    }
    const isFinalHop = nextHopCount >= loopState.maxToolHops || quota.remaining_min <= 1;
    const nextNonce = isFinalHop ? null : generateHopNonce();
    const envelope = formatToolResultEnvelope({
      callId: call.call_id,
      tool: toolSpec.name,
      status: "DUPLICATE_CALL_BLOCKED",
      content: `DUPLICATE_CALL_BLOCKED: You already executed "${toolSpec.name}" with identical arguments. Reuse the result already provided in this conversation, call a different tool, or synthesize your final answer.`,
      nextHopNonce: nextNonce,
      activeNonce: prevNonce,
      isFinalHop,
    });
    const hopRecord = {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      risk: toolSpec.risk,
      args_hash: argsHash,
      status: "DUPLICATE_CALL_BLOCKED",
      ts: new Date(nowMs).toISOString(),
    };
    loopState.hopCount = nextHopCount;
    loopState.activeNonce = nextNonce;
    loopState.finalHopOnly = isFinalHop;
    loopState.toolHops.push(hopRecord);

    emit("TOOL_CALL", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      risk: toolSpec.risk,
      args_hash: argsHash,
      duplicate_blocked: true,
    });
    emit("TOOL_RESULT", {
      hop: nextHopCount,
      call_id: call.call_id,
      tool: toolSpec.name,
      status: "DUPLICATE_CALL_BLOCKED",
      is_final_hop: isFinalHop,
    });

    return {
      action: "continue_hop",
      duplicateBlocked: true,
      prompt: envelope.prompt,
      envelope,
      hopRecord,
      nextNonce,
      isFinalHop,
      loopState,
    };
  }

  // HARD INVARIANT: ANY `tool.risk !== "read"` (or explicit requiresApproval) MUST park in WAITING_HUMAN.
  // NEVER bypassed in `turbo` mode!
  if (toolSpec.risk !== "read" || toolSpec.requiresApproval === true) {
    const effectiveWsRoot = wsRoot || registry.wsRoot || null;
    let writePreview = null;

    if (
      toolSpec.risk === "write" &&
      (toolSpec.name === "fs_write" || toolSpec.name === "fs_patch" || typeof toolSpec.buildPreview === "function")
    ) {
      let previewError = null;
      try {
        if (typeof toolSpec.buildPreview === "function") {
          writePreview = await toolSpec.buildPreview(canonicalArgs, effectiveWsRoot);
        } else {
          const writeMod = await import("./builtin-write.mjs");
          if (typeof writeMod.buildWriteApprovalPreview === "function") {
            writePreview = writeMod.buildWriteApprovalPreview(toolSpec.name, canonicalArgs, effectiveWsRoot);
          }
        }
        if (writePreview && writePreview.ok === false) {
          previewError = {
            code: writePreview.code || "WRITE_PREVIEW_INVALID",
            message: writePreview.message || writePreview.error || `Write preview validation failed for "${toolSpec.name}".`,
          };
        }
      } catch (err) {
        previewError = {
          code: err?.code || "WRITE_PREVIEW_INVALID",
          message: err?.message || String(err),
        };
      }

      // If preview validation fails (e.g. fs_patch target missing or credential path denied),
      // return an immediate non-mutating error hop instead of bothering the human!
      if (previewError) {
        const nextHopCount = loopState.hopCount + 1;
        const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs });
        if (quota.remaining_min <= 0) {
          return {
            action: "quota_exhausted",
            code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
            message: `Provider "${provider}" quota exhausted during tool loop.`,
            loopState,
          };
        }
        const isFinalHop = nextHopCount >= loopState.maxToolHops || quota.remaining_min <= 1;
        const nextNonce = isFinalHop ? null : generateHopNonce();
        const errContent = `${previewError.code}: ${previewError.message}`;
        const envelope = formatToolResultEnvelope({
          callId: call.call_id,
          tool: toolSpec.name,
          status: "error",
          content: errContent,
          nextHopNonce: nextNonce,
          activeNonce: prevNonce,
          isFinalHop,
        });
        const hopRecord = {
          hop: nextHopCount,
          call_id: call.call_id,
          tool: toolSpec.name,
          risk: toolSpec.risk,
          args_hash: argsHash,
          status: "error",
          code: previewError.code,
          ts: new Date(nowMs).toISOString(),
        };
        loopState.hopCount = nextHopCount;
        loopState.activeNonce = nextNonce;
        loopState.finalHopOnly = isFinalHop;
        loopState.toolHops.push(hopRecord);

        emit("TOOL_CALL", {
          hop: nextHopCount,
          call_id: call.call_id,
          tool: toolSpec.name,
          risk: toolSpec.risk,
          args_hash: argsHash,
          preview_valid: false,
          code: previewError.code,
        });
        emit("TOOL_RESULT", {
          hop: nextHopCount,
          call_id: call.call_id,
          tool: toolSpec.name,
          status: "error",
          code: previewError.code,
          is_final_hop: isFinalHop,
        });

        return {
          action: "continue_hop",
          prompt: envelope.prompt,
          envelope,
          hopRecord,
          nextNonce,
          isFinalHop,
          previewRejected: true,
          loopState,
        };
      }
    }

    const pendingApproval = buildPendingApprovalRecord({
      call: { ...call, args: canonicalArgs },
      toolSpec,
      wsRoot: effectiveWsRoot,
      nowMs,
      hopIndex: loopState.hopCount + 1,
      preview: writePreview?.preview ?? null,
      baseFileHashes: writePreview?.baseFileHashes ?? writePreview?.base_file_hashes ?? null,
      affectedFiles: writePreview?.affectedFiles ?? writePreview?.affected_files ?? null,
      diffStats: writePreview?.stats ?? writePreview?.diffStats ?? writePreview?.diff_stats ?? null,
    });

    emit("TOOL_CALL", {
      hop: loopState.hopCount + 1,
      call_id: call.call_id,
      tool: toolSpec.name,
      risk: toolSpec.risk,
      args_hash: argsHash,
      affected_files: pendingApproval.affected_files,
      diff_stats: pendingApproval.diff_stats,
      requires_approval: true,
    });

    return {
      action: "require_approval",
      pendingApproval,
      loopState,
    };
  }

  // Auto-execute allowed `risk === "read"` tool
  loopState.seenArgHashes[argsHash] = 1;
  const nextHopCount = loopState.hopCount + 1;

  emit("TOOL_CALL", {
    hop: nextHopCount,
    call_id: call.call_id,
    tool: toolSpec.name,
    risk: "read",
    args_hash: argsHash,
    requires_approval: false,
  });

  const startedExecMs = Date.now();
  const execRes = await registry.executeToolCall(
    { call_id: call.call_id, tool: toolSpec.name, args: canonicalArgs },
    { activeNonce: prevNonce }
  );
  const durationMs = Math.max(0, Date.now() - startedExecMs);

  const quota = getRemainingProviderQuota(stateDir, provider, safetyMode, { nowMs: Date.now() });
  if (quota.remaining_min <= 0) {
    return {
      action: "quota_exhausted",
      code: SAFETY_ERROR_CODES.QUOTA_EXCEEDED,
      message: `Provider "${provider}" quota exhausted before follow-up hop ${nextHopCount}.`,
      loopState,
    };
  }

  const isFinalHop = nextHopCount >= loopState.maxToolHops || quota.remaining_min <= 1;
  const nextNonce = isFinalHop ? null : generateHopNonce();

  const envelope = formatToolResultEnvelope({
    callId: call.call_id,
    tool: toolSpec.name,
    status: execRes.ok ? "ok" : "error",
    content: execRes.text || "",
    nextHopNonce: nextNonce,
    activeNonce: prevNonce,
    isFinalHop,
    truncated: Boolean(execRes.truncated),
    redactionsCount: Number(execRes.redactionsCount) || 0,
  });

  const hopRedactions = Math.max(
    Number(execRes.redactionsCount) || 0,
    Number(envelope.redactionsCount) || 0
  );
  loopState.redactionsCount += hopRedactions;

  const attachments = Array.isArray(execRes.attachments) ? execRes.attachments : [];

  const hopRecord = {
    hop: nextHopCount,
    call_id: call.call_id,
    tool: toolSpec.name,
    risk: "read",
    args_hash: argsHash,
    status: execRes.ok ? "ok" : "error",
    code: execRes.code || null,
    duration_ms: durationMs,
    truncated: Boolean(envelope.truncated),
    redactions_count: hopRedactions,
    attached_files: attachments,
    is_final_hop: isFinalHop,
    ts: new Date().toISOString(),
  };

  loopState.hopCount = nextHopCount;
  loopState.activeNonce = nextNonce;
  loopState.finalHopOnly = isFinalHop;
  loopState.toolHops.push(hopRecord);

  emit("TOOL_RESULT", {
    hop: nextHopCount,
    call_id: call.call_id,
    tool: toolSpec.name,
    status: execRes.ok ? "ok" : "error",
    code: execRes.code || null,
    duration_ms: durationMs,
    truncated: Boolean(envelope.truncated),
    redactions_count: hopRedactions,
    attached_files: attachments,
    is_final_hop: isFinalHop,
  });

  return {
    action: "continue_hop",
    prompt: envelope.prompt,
    envelope,
    hopRecord,
    attachments,
    nextNonce,
    isFinalHop,
    remainingQuota: quota.remaining_min,
    loopState,
  };
}

/**
 * Helper to initialize a tool-enabled run (used by `ego-runner.mjs` both inside the warm-tab
 * runner and for outer job preparation).
 */
export function prepareToolLoopSession({
  toolsMode = "none",
  workspace = null,
  skillDirs = [],
  allowSkills = [],
  toolConfigPath = null,
  maxToolHops = DEFAULT_MAX_TOOL_HOPS,
  userPrompt = "",
  existingLoopState = null,
  resumeEnvelope = null,
  existingHopCount = 0,
  existingToolHops = [],
  existingRedactionsCount = 0,
  probeOverrides = null,
} = {}) {
  const registry = createToolRegistry({
    toolsMode,
    workspace,
    skillDirs,
    allowSkills,
    toolConfigPath,
    probeOverrides,
  });

  if (!registry.enabled) {
    return {
      enabled: false,
      registry,
      loopState: null,
      initialPrompt: String(userPrompt || ""),
      toolSpecs: [],
    };
  }

  const loopState = existingLoopState
    ? createToolLoopState({
        maxToolHops: existingLoopState.max_tool_hops ?? maxToolHops,
        initialNonce: existingLoopState.active_nonce ?? null,
        hopCount: existingHopCount,
        finalHopOnly: Boolean(existingLoopState.final_hop_only),
        protocolErrorStreak: existingLoopState.protocol_error_streak ?? 0,
        seenCallIds: existingLoopState.seen_call_ids ?? [],
        seenArgHashes: existingLoopState.seen_arg_hashes ?? {},
        toolHops: existingToolHops,
        redactionsCount: existingRedactionsCount,
      })
    : createToolLoopState({ maxToolHops });

  const toolSpecs = registry.listToolSpecs();
  const initialPrompt =
    typeof resumeEnvelope === "string" && resumeEnvelope.trim()
      ? resumeEnvelope
      : buildToolManifestPrompt({
          userPrompt,
          tools: toolSpecs,
          hopNonce: loopState.activeNonce,
          maxHops: loopState.maxToolHops,
        });

  return {
    enabled: true,
    registry,
    loopState,
    initialPrompt,
    toolSpecs,
  };
}

export {
  JOB_STATE_SCHEMA_VERSION,
  createToolRegistry,
  parkJobForApproval,
  buildPendingApprovalRecord,
  buildToolManifestPrompt,
  formatToolResultEnvelope,
  parseToolCallFromMarkdown,
  generateHopNonce,
};
