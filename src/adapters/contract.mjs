/**
 * ChatAgent Adapter Protocol v1 (`WebAISubagentAdapter v1`) contract & validator.
 * Zero runtime dependencies. Used by built-in adapters, external `WEB_AI_ADAPTERS_DIR`
 * plugins, and `web-ai-subagent adapters validate`.
 */

export const ADAPTER_SCHEMA_VERSION = "1.0";

export const PROVIDER_ID_REGEX = /^[a-z][a-z0-9_-]{1,31}$/;

export const REQUIRED_SELECTOR_SLOTS = Object.freeze([
  "composer",
  "sendBtn",
  "stopBtn",
  "turnContainer",
  "turnContent",
  "actionBar",
  "copyBtn",
]);

export const OPTIONAL_SELECTOR_SLOTS = Object.freeze([
  "thinkingBlock",
  "thinkingToggle",
  "thinkingToggleBtn",
  "thinkingActiveBadge",
  "thinkingMenuTrigger",
  "thinkingMenuItem",
  "searchToggle",
  "searchToggleBtn",
  "searchActiveBadge",
  "deepResearchToggle",
  "deepResearchActiveBadge",
  "deepResearchReportContainer",
  "planConfirmBtn",
  "researchProgress",
  "modelPickerBtn",
  "modelMenuItem",
  "modeSegmentBtn",
  "taskModeBtn",
  "chatModeBtn",
  "taskStepProgress",
  "approvalCard",
  "companionDownloadBtn",
  "companionConnectedChip",
  "toolsMenuBtn",
  "fileInput",
  "uploadFileMenuItem",
  "uploadChip",
  "uploadSpinner",
  "uploadErrorBanner",
  "artifactDownloadLink",
  "busyBanner",
]);

const NON_ARRAY_SELECTOR_KEYS = new Set([
  "wallSignals",
  "taskPlaceholderRegex",
]);

const VALID_TIERS = new Set([1, 2, 3]);

// Built dynamically so clean-pack leak scanners never false-positive on this validator.
const LOCAL_HOME_PATH_PATTERNS = [
  new RegExp(["/", "Users", "/[A-Za-z0-9._-]+"].join("")),
  new RegExp(["/", "home", "/[A-Za-z0-9._-]+/"].join("")),
  new RegExp(["[A-Za-z]:\\\\", "Users", "\\\\[A-Za-z0-9._-]+"].join("")),
  new RegExp(["/", "Volumes", "/[A-Za-z0-9._-]+/"].join("")),
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val) && !(val instanceof RegExp);
}

function scanForLocalHomePaths(value, pathLabel, errors, seen = new Set()) {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    for (const rx of LOCAL_HOME_PATH_PATTERNS) {
      if (rx.test(value)) {
        errors.push(`Hardcoded local filesystem path detected at ${pathLabel}: "${value.slice(0, 80)}"`);
        break;
      }
    }
    return;
  }
  if (typeof value !== "object" || value instanceof RegExp) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForLocalHomePaths(value[i], `${pathLabel}[${i}]`, errors, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    scanForLocalHomePaths(v, `${pathLabel}.${k}`, errors, seen);
  }
}

function validateSelectorEntries(slot, entries, errors, warnings, { required = false } = {}) {
  if (!Array.isArray(entries)) {
    errors.push(`selectors.${slot} must be an array of tiered selector entries.`);
    return;
  }
  if (entries.length === 0) {
    if (required) {
      errors.push(`selectors.${slot} is required and must contain at least one selector entry.`);
    } else {
      warnings.push(`selectors.${slot} is an empty array.`);
    }
    return;
  }

  const seenIds = new Set();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const prefix = `selectors.${slot}[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${prefix} must be a plain object { id, tier, css }.`);
      continue;
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      errors.push(`${prefix}.id must be a non-empty string.`);
    } else if (seenIds.has(entry.id)) {
      warnings.push(`Duplicate selector id "${entry.id}" in selectors.${slot}.`);
    } else {
      seenIds.add(entry.id);
    }

    if (!VALID_TIERS.has(entry.tier)) {
      errors.push(`${prefix}.tier must be 1, 2, or 3 (received ${JSON.stringify(entry.tier)}).`);
    }
    if (typeof entry.css !== "string" || !entry.css.trim()) {
      errors.push(`${prefix}.css must be a non-empty CSS selector string.`);
    }
    if (entry.textRegex !== undefined) {
      if (typeof entry.textRegex !== "string" || !entry.textRegex.trim()) {
        errors.push(`${prefix}.textRegex must be a non-empty regex string when provided.`);
      } else {
        try {
          new RegExp(entry.textRegex, "i");
        } catch (err) {
          errors.push(`${prefix}.textRegex is not a valid RegExp: ${err.message}`);
        }
      }
    }
    if (entry.maxTextLen !== undefined && (typeof entry.maxTextLen !== "number" || entry.maxTextLen <= 0)) {
      errors.push(`${prefix}.maxTextLen must be a positive number when provided.`);
    }
  }
}

function deriveCapabilities(adapter) {
  const modes = Array.isArray(adapter?.supportedModes) ? adapter.supportedModes : [];
  const selectors = isPlainObject(adapter?.selectors) ? adapter.selectors : {};
  return {
    modes: [...modes],
    search: modes.includes("search"),
    deepResearch: modes.includes("deep_research"),
    task: modes.includes("task"),
    thinking: Boolean(
      adapter?.supportsThinkingToggle ||
        adapter?.thinkingAliases ||
        selectors.thinkingToggle?.length ||
        selectors.thinkingToggleBtn?.length ||
        selectors.thinkingMenuTrigger?.length
    ),
    silentUpload: Boolean(
      adapter?.supportsSilentUpload ||
        selectors.fileInput?.length
    ),
    conversationResume: Boolean(
      adapter?.conversationUrlRegex ||
        adapter?.conversationUrlPattern ||
        adapter?.provider === "gemini" ||
        adapter?.provider === "chatgpt" ||
        adapter?.provider === "deepseek" ||
        adapter?.provider === "claude"
    ),
    artifactDownload: Boolean(selectors.artifactDownloadLink?.length),
    localBridge: Boolean(
      selectors.companionDownloadBtn?.length ||
        selectors.companionConnectedChip?.length
    ),
  };
}

/**
 * Validate a site adapter against WebAISubagentAdapter Protocol v1.
 *
 * @param {Record<string, any>} adapter
 * @returns {{ ok: boolean, schemaVersion: string, provider: string | null, errors: string[], warnings: string[], capabilities: Record<string, any> }}
 */
export function validateAdapter(adapter) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(adapter)) {
    return {
      ok: false,
      schemaVersion: ADAPTER_SCHEMA_VERSION,
      provider: null,
      errors: ["Adapter must be a non-null plain object."],
      warnings,
      capabilities: {},
    };
  }

  const schemaVersion =
    typeof adapter.schemaVersion === "string" && adapter.schemaVersion.trim()
      ? adapter.schemaVersion.trim()
      : ADAPTER_SCHEMA_VERSION;
  const provider = typeof adapter.provider === "string" ? adapter.provider.trim() : null;

  if (!provider || !PROVIDER_ID_REGEX.test(provider)) {
    errors.push(
      `provider must match ${PROVIDER_ID_REGEX.toString()} (lowercase, 2-32 chars; received ${JSON.stringify(adapter.provider)}).`
    );
  }

  if (typeof adapter.displayName !== "string" || !adapter.displayName.trim()) {
    errors.push("displayName must be a non-empty string.");
  }

  if (typeof adapter.url !== "string" || !adapter.url.trim()) {
    errors.push("url must be a non-empty https:// URL string.");
  } else {
    try {
      const parsed = new URL(adapter.url);
      if (parsed.protocol !== "https:") {
        errors.push(`url must use https:// protocol (received "${parsed.protocol}").`);
      }
    } catch {
      errors.push(`url is not a valid URL: "${adapter.url}".`);
    }
  }

  if (!Array.isArray(adapter.supportedModes) || adapter.supportedModes.length === 0) {
    errors.push("supportedModes must be a non-empty array of mode names (e.g. [\"standard\"]).");
  } else {
    const modeSet = new Set();
    for (let i = 0; i < adapter.supportedModes.length; i += 1) {
      const m = adapter.supportedModes[i];
      if (typeof m !== "string" || !m.trim()) {
        errors.push(`supportedModes[${i}] must be a non-empty string.`);
      } else if (modeSet.has(m)) {
        warnings.push(`Duplicate mode "${m}" in supportedModes.`);
      } else {
        modeSet.add(m);
      }
    }
  }

  if (!isPlainObject(adapter.timing)) {
    errors.push("timing must be a plain object with positive defaultTimeoutSec.");
  } else if (
    typeof adapter.timing.defaultTimeoutSec !== "number" ||
    !Number.isFinite(adapter.timing.defaultTimeoutSec) ||
    adapter.timing.defaultTimeoutSec <= 0
  ) {
    errors.push(
      `timing.defaultTimeoutSec must be a positive finite number (received ${JSON.stringify(adapter.timing.defaultTimeoutSec)}).`
    );
  }

  if (adapter.conversationUrlRegex !== undefined) {
    if (typeof adapter.conversationUrlRegex !== "string" || !adapter.conversationUrlRegex.trim()) {
      errors.push("conversationUrlRegex must be a non-empty regex string when provided.");
    } else {
      try {
        new RegExp(adapter.conversationUrlRegex);
      } catch (err) {
        errors.push(`conversationUrlRegex is not a valid RegExp: ${err.message}`);
      }
    }
  }

  if (adapter.conversationUrlPattern !== undefined && !(adapter.conversationUrlPattern instanceof RegExp)) {
    errors.push("conversationUrlPattern must be a RegExp instance when provided.");
  }

  if (adapter.busyTextRegexes !== undefined) {
    if (!Array.isArray(adapter.busyTextRegexes)) {
      errors.push("busyTextRegexes must be an array of regex strings when provided.");
    } else {
      for (let i = 0; i < adapter.busyTextRegexes.length; i += 1) {
        try {
          if (typeof adapter.busyTextRegexes[i] !== "string") throw new Error("not a string");
          new RegExp(adapter.busyTextRegexes[i], "i");
        } catch (err) {
          errors.push(`busyTextRegexes[${i}] is invalid: ${err.message}`);
        }
      }
    }
  }

  if (adapter.busyTextPatterns !== undefined) {
    if (!Array.isArray(adapter.busyTextPatterns) || adapter.busyTextPatterns.some((p) => !(p instanceof RegExp))) {
      errors.push("busyTextPatterns must be an array of RegExp instances when provided.");
    }
  }

  if (!isPlainObject(adapter.selectors)) {
    errors.push("selectors must be a plain object containing required tiered selector slots.");
  } else {
    for (const slot of REQUIRED_SELECTOR_SLOTS) {
      validateSelectorEntries(slot, adapter.selectors[slot], errors, warnings, { required: true });
    }

    for (const [slot, val] of Object.entries(adapter.selectors)) {
      if (REQUIRED_SELECTOR_SLOTS.includes(slot)) continue;
      if (NON_ARRAY_SELECTOR_KEYS.has(slot)) {
        if (slot === "taskPlaceholderRegex") {
          if (typeof val !== "string" || !val.trim()) {
            errors.push("selectors.taskPlaceholderRegex must be a non-empty regex string.");
          } else {
            try {
              new RegExp(val, "i");
            } catch (err) {
              errors.push(`selectors.taskPlaceholderRegex is invalid RegExp: ${err.message}`);
            }
          }
        } else if (slot === "wallSignals") {
          if (!isPlainObject(val)) {
            errors.push("selectors.wallSignals must be an object { selectors[], textRegexes[] }.");
          } else {
            if (val.selectors !== undefined && (!Array.isArray(val.selectors) || val.selectors.some((s) => typeof s !== "string"))) {
              errors.push("selectors.wallSignals.selectors must be an array of CSS selector strings.");
            }
            if (val.textRegexes !== undefined) {
              if (!Array.isArray(val.textRegexes)) {
                errors.push("selectors.wallSignals.textRegexes must be an array of regex strings.");
              } else {
                for (let i = 0; i < val.textRegexes.length; i += 1) {
                  try {
                    if (typeof val.textRegexes[i] !== "string") throw new Error("not a string");
                    new RegExp(val.textRegexes[i], "i");
                  } catch (err) {
                    errors.push(`selectors.wallSignals.textRegexes[${i}] is invalid: ${err.message}`);
                  }
                }
              }
            }
          }
        }
        continue;
      }

      if (Array.isArray(val)) {
        validateSelectorEntries(slot, val, errors, warnings, { required: false });
      }
    }

    if (!adapter.selectors.wallSignals) {
      warnings.push("selectors.wallSignals is recommended to detect CAPTCHA/login/rate-limit walls cleanly.");
    }
  }

  if (!Array.isArray(adapter.loginUrlPatterns) || adapter.loginUrlPatterns.length === 0) {
    warnings.push("loginUrlPatterns is recommended to detect unauthenticated redirects.");
  }

  scanForLocalHomePaths(adapter, "adapter", errors);

  return {
    ok: errors.length === 0,
    schemaVersion,
    provider,
    errors,
    warnings,
    capabilities: deriveCapabilities(adapter),
  };
}

/**
 * Define and validate a ChatAgent adapter under Protocol v1 (`schemaVersion: "1.0"`).
 * Throws a descriptive Error if schema validation fails.
 */
export function defineAdapter(spec) {
  if (!isPlainObject(spec)) {
    throw new Error("defineAdapter(spec) requires a plain object specification.");
  }
  const normalized = {
    schemaVersion: ADAPTER_SCHEMA_VERSION,
    ...spec,
  };
  const report = validateAdapter(normalized);
  if (!report.ok) {
    throw new Error(
      `Invalid WebAISubagentAdapter (${report.provider || "unknown"}):\n- ${report.errors.join("\n- ")}`
    );
  }
  return Object.freeze({
    ...normalized,
    supportedModes: Object.freeze([...normalized.supportedModes]),
    timing: Object.freeze({ ...normalized.timing }),
    selectors: Object.freeze({ ...normalized.selectors }),
  });
}
