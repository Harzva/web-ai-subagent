/**
 * Frozen Phase-0 contract for Two-Tier Safety Policy Engine (Safe default vs Turbo explicit unlock)
 * and 6 Hard Unbreakable Guardrails.
 */

export const SAFETY_MODES = Object.freeze({
  SAFE: "safe",
  TURBO: "turbo",
});

export const VALID_SAFETY_MODES = new Set([
  SAFETY_MODES.SAFE,
  SAFETY_MODES.TURBO,
]);

export const TURBO_LEASE_TTL_MS = 30 * 60 * 1000; // 30 minutes auto-expiry back to SAFE
export const SAFETY_LEDGER_SCHEMA_VERSION = "1.0";

export const SAFETY_ERROR_CODES = Object.freeze({
  INVALID_SAFETY_MODE: "INVALID_SAFETY_MODE",
  TURBO_RISK_ACK_REQUIRED: "TURBO_RISK_ACK_REQUIRED",
  COOLDOWN_ACTIVE: "COOLDOWN_ACTIVE",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  PROVIDER_LOCKED: "PROVIDER_LOCKED",
  HEADLESS_FORBIDDEN_IN_SAFE_MODE: "HEADLESS_FORBIDDEN_IN_SAFE_MODE",
  PATH_SANDBOX_BLOCKED: "PATH_SANDBOX_BLOCKED",
  STATE_VOLUME_UNMOUNTED: "STATE_VOLUME_UNMOUNTED",
});

/**
 * 6 Hard Unbreakable Guardrails that remain enforced even in TURBO mode.
 */
export const HARD_INVARIANTS = Object.freeze([
  "NO_BYPASS_LOGIN_CAPTCHA_429",
  "PER_PROVIDER_SINGLE_FLIGHT_LOCK",
  "REALPATH_SANDBOX_AND_CREDENTIAL_BLACKLIST",
  "NO_AUTO_APPROVAL_CLICK",
  "LOOPBACK_AND_CSRF_GUARD",
  "UNIFIED_ATOMIC_LEDGER_AND_PURE_MCP_STDOUT",
]);

export const DEFAULT_SAFE_POLICY = Object.freeze({
  mode: SAFETY_MODES.SAFE,
  label: "安全模式 (Safe)",
  cooldownMinMs: 30 * 1000,
  cooldownMaxMs: 45 * 1000,
  maxPerHour: 12,
  maxPerDay: 50,
  allowHeadless: false,
  minStabilityWindowSec: 1.4,
  turboFastStabilitySec: null,
  requireAcceptRisk: false,
  autoRevertTtlMs: null,
});

export const DEFAULT_TURBO_POLICY = Object.freeze({
  mode: SAFETY_MODES.TURBO,
  label: "狂暴模式 (Turbo)",
  cooldownMinMs: 0,
  cooldownMaxMs: 0,
  maxPerHour: 60, // Hard ceiling — NEVER Infinity
  maxPerDay: 250, // Hard ceiling — NEVER Infinity
  allowHeadless: true,
  minStabilityWindowSec: 2.0, // Fallback when DOM copy/stop signals are ambiguous
  turboFastStabilitySec: 0.8, // Allowed ONLY when DOM definitively confirms !generating && copyReady
  requireAcceptRisk: true,
  autoRevertTtlMs: TURBO_LEASE_TTL_MS,
});

export const TURBO_RISK_ACKNOWLEDGEMENT_TEXT =
  "狂暴模式（Turbo）将取消提交冷却并提高每小时/每日频次上限（仍保留登录/验证码熔断、单通道互斥锁与路径沙箱）。高频调用第三方网页 AI 可能增加账号限流或风控风险，30 分钟后将自动切回安全模式。";
