import {
  SAFETY_MODES,
  VALID_SAFETY_MODES,
  SAFETY_LEDGER_SCHEMA_VERSION,
  SAFETY_ERROR_CODES,
  HARD_INVARIANTS,
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
  TURBO_LEASE_TTL_MS,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
} from "./types.mjs";
import { getEffectiveSafetyState, setSafetyMode, getPolicyForMode } from "./policy.mjs";
import {
  reserveSubmissionSlot,
  commitSafetyReservation,
  rollbackSafetyReservation,
  getRateUsageSnapshot,
} from "./rate-ledger.mjs";
import {
  validateSandboxedFilePath,
  assertFilesSandboxed,
  getDefaultAllowedRoots,
  MAX_FILE_BYTES,
  MAX_TOTAL_FILE_BYTES,
} from "./sandbox.mjs";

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
 * Full preflight safety gate executed before browser launch:
 * 1. Resolves effective safety mode (persisted TTL lease + optional per-run override)
 * 2. Enforces headless prohibition in SAFE mode
 * 3. Enforces hard-invariant realpath file sandbox (NEVER relaxed in TURBO)
 * 4. Atomically reserves a slot in the unified cross-mode rate ledger (cooldown + 1h/24h limits)
 *
 * ALL rejections throw PreconditionError (exit code 2) and MUST NEVER increment the circuit breaker.
 */
export function preflightSafetyCheck(
  stateDir,
  {
    provider,
    requestedSafety = null,
    acceptRisk = false,
    allowHeadless = false,
    files = [],
    jobId = null,
    nowMs = Date.now(),
    enforceAllowedRoots = false,
    allowedRoots = null,
    extraDirs = [],
  } = {}
) {
  const persisted = getEffectiveSafetyState(stateDir, { nowMs });
  let effectiveMode = persisted.mode;

  if (requestedSafety !== null && requestedSafety !== undefined && String(requestedSafety).trim() !== "") {
    const normReq = String(requestedSafety).trim().toLowerCase();
    if (!VALID_SAFETY_MODES.has(normReq)) {
      throw makePreconditionError(
        SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
        `Invalid safety mode "${requestedSafety}". Expected "safe" or "turbo".`
      );
    }
    if (normReq === SAFETY_MODES.TURBO) {
      if (!acceptRisk && persisted.mode !== SAFETY_MODES.TURBO) {
        throw makePreconditionError(
          SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED,
          TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
          { required_flag: "--accept-risk" }
        );
      }
      effectiveMode = SAFETY_MODES.TURBO;
    } else {
      effectiveMode = SAFETY_MODES.SAFE;
    }
  }

  const policy = getPolicyForMode(effectiveMode);

  if (allowHeadless && !policy.allowHeadless) {
    throw makePreconditionError(
      SAFETY_ERROR_CODES.HEADLESS_FORBIDDEN_IN_SAFE_MODE,
      "Headless browser execution is forbidden in safe mode. Use a headed browser or unlock turbo mode (--safety turbo --accept-risk).",
      { mode: effectiveMode }
    );
  }

  // Hard invariant: realpath sandbox + credential blacklist ALWAYS enforced (even in turbo mode)
  const validatedFiles =
    Array.isArray(files) && files.length > 0
      ? assertFilesSandboxed(files, {
          stateDir,
          enforceAllowedRoots,
          allowedRoots,
          extraDirs,
          errorCode: SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED,
        })
      : [];

  // Unified cross-mode atomic rate ledger reservation
  const reservation = reserveSubmissionSlot(stateDir, provider, {
    mode: effectiveMode,
    jobId,
    nowMs,
  });

  return {
    ok: true,
    mode: effectiveMode,
    policy,
    safetyState: persisted,
    validatedFiles,
    reservation,
    reservationId: reservation.reservationId,
  };
}

/**
 * Read-only safety status snapshot for GET /api/safety, GET /api/doctor, and `safety status`.
 */
export function getSafetyStatusSnapshot(stateDir, { nowMs = Date.now() } = {}) {
  const state = getEffectiveSafetyState(stateDir, { nowMs });
  const usage = getRateUsageSnapshot(stateDir, state.mode, { nowMs });
  return {
    ok: true,
    schema_version: SAFETY_LEDGER_SCHEMA_VERSION,
    mode: state.mode,
    label: state.policy.label,
    turbo_lease_expires_at: state.turbo_lease_expires_at,
    turbo_remaining_ms: state.turbo_remaining_ms,
    auto_reverted: state.auto_reverted,
    source: state.source,
    updated_at: state.updated_at,
    policy: state.policy,
    usage,
    hard_invariants: HARD_INVARIANTS,
    risk_acknowledgement_text: TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
  };
}

export {
  SAFETY_MODES,
  VALID_SAFETY_MODES,
  SAFETY_LEDGER_SCHEMA_VERSION,
  SAFETY_ERROR_CODES,
  HARD_INVARIANTS,
  DEFAULT_SAFE_POLICY,
  DEFAULT_TURBO_POLICY,
  TURBO_LEASE_TTL_MS,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
  getEffectiveSafetyState,
  setSafetyMode,
  getPolicyForMode,
  reserveSubmissionSlot,
  commitSafetyReservation,
  rollbackSafetyReservation,
  getRateUsageSnapshot,
  validateSandboxedFilePath,
  assertFilesSandboxed,
  getDefaultAllowedRoots,
  MAX_FILE_BYTES,
  MAX_TOTAL_FILE_BYTES,
};
