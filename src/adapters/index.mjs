/**
 * Unified provider adapter registry for web-ai-subagent (`WebAISubagentAdapter v1`).
 * Registers built-in Gemini, ChatGPT, and DeepSeek adapters, and supports dynamic
 * validation and registration of external `*.mjs` adapters via `WEB_AI_ADAPTERS_DIR`.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ADAPTER_SCHEMA_VERSION,
  REQUIRED_SELECTOR_SLOTS,
  OPTIONAL_SELECTOR_SLOTS,
  validateAdapter,
  defineAdapter,
} from "./contract.mjs";
import {
  GEMINI_ADAPTER,
  normalizeGeminiMode,
  classifyFilesForGeminiInputs,
} from "./gemini.mjs";
import { CHATGPT_ADAPTER, normalizeChatGptMode } from "./chatgpt.mjs";
import { DEEPSEEK_ADAPTER, normalizeDeepSeekMode } from "./deepseek.mjs";
import { CLAUDE_ADAPTER, normalizeClaudeMode } from "./claude.mjs";

const BUILTIN_PROVIDERS = new Set(["gemini", "chatgpt", "deepseek", "claude"]);

export const ADAPTERS = {
  gemini: GEMINI_ADAPTER,
  chatgpt: CHATGPT_ADAPTER,
  deepseek: DEEPSEEK_ADAPTER,
  claude: CLAUDE_ADAPTER,
};

export function getAdapter(provider) {
  const key = String(provider || "").trim().toLowerCase();
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new Error(
      `Unsupported provider: "${provider}". Expected one of: ${Object.keys(ADAPTERS).join(", ")}.`
    );
  }
  return adapter;
}

export function normalizeAdapterMode(provider, flags = {}) {
  const key = String(provider || "").trim().toLowerCase();
  if (key === "gemini") return normalizeGeminiMode(flags);
  if (key === "chatgpt") return normalizeChatGptMode(flags);
  if (key === "deepseek") return normalizeDeepSeekMode(flags);
  if (key === "claude") return normalizeClaudeMode(flags);
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new Error(
      `Unsupported provider: "${provider}". Expected one of: ${Object.keys(ADAPTERS).join(", ")}.`
    );
  }
  if (typeof adapter.normalizeMode === "function") {
    return adapter.normalizeMode(flags);
  }
  const requested = String(flags.mode || "").trim().toLowerCase();
  if (requested && adapter.supportedModes.includes(requested)) return requested;
  if (flags.search && adapter.supportedModes.includes("search")) return "search";
  if ((flags.deepResearch || flags["deep-research"]) && adapter.supportedModes.includes("deep_research")) {
    return "deep_research";
  }
  if (flags.task && adapter.supportedModes.includes("task")) return "task";
  return adapter.supportedModes[0] || "standard";
}

export function listAdapters() {
  return Object.values(ADAPTERS);
}

/**
 * Validate and register a custom or built-in adapter into `ADAPTERS`.
 * Throws a descriptive Error if schema validation fails.
 */
export function registerAdapter(adapter, { allowOverride = false } = {}) {
  const validation = validateAdapter(adapter);
  if (!validation.ok) {
    throw new Error(
      `Cannot register invalid adapter "${adapter?.provider || "unknown"}": ${validation.errors.join("; ")}`
    );
  }
  const key = validation.provider;
  if (BUILTIN_PROVIDERS.has(key) && ADAPTERS[key] && !allowOverride) {
    throw new Error(
      `Cannot override built-in adapter "${key}" without { allowOverride: true }.`
    );
  }
  ADAPTERS[key] = adapter;
  return {
    ok: true,
    provider: key,
    schemaVersion: validation.schemaVersion,
    warnings: validation.warnings,
    capabilities: validation.capabilities,
  };
}

function extractAdapterFromModule(mod) {
  if (!mod || typeof mod !== "object") return null;
  if (mod.default && typeof mod.default === "object" && typeof mod.default.provider === "string") {
    return mod.default;
  }
  if (mod.ADAPTER && typeof mod.ADAPTER === "object" && typeof mod.ADAPTER.provider === "string") {
    return mod.ADAPTER;
  }
  for (const val of Object.values(mod)) {
    if (val && typeof val === "object" && typeof val.provider === "string" && val.selectors) {
      return val;
    }
  }
  return null;
}

const SKIPPED_EXTERNAL_FILENAMES = new Set([
  "index.mjs",
  "contract.mjs",
  "template.mjs",
]);

/**
 * Scan a directory (`dir || env.WEB_AI_ADAPTERS_DIR`) for external `*.mjs` adapter files,
 * validate each against Adapter Protocol v1, and register valid adapters into `ADAPTERS`.
 */
export async function loadExternalAdapters({ dir, env = process.env, allowOverride = false } = {}) {
  const rawDir = typeof dir === "string" && dir.trim()
    ? dir.trim()
    : typeof env?.WEB_AI_ADAPTERS_DIR === "string" && env.WEB_AI_ADAPTERS_DIR.trim()
      ? env.WEB_AI_ADAPTERS_DIR.trim()
      : "";

  if (!rawDir) {
    return { dir: null, loaded: [], skipped: [] };
  }

  const resolvedDir = path.resolve(rawDir);
  if (!fs.existsSync(resolvedDir)) {
    return {
      dir: resolvedDir,
      loaded: [],
      skipped: [{ file: resolvedDir, reason: "directory_not_found", errors: [`Directory does not exist: ${resolvedDir}`] }],
    };
  }

  let entries = [];
  try {
    entries = fs
      .readdirSync(resolvedDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".mjs") && !d.name.startsWith(".") && !SKIPPED_EXTERNAL_FILENAMES.has(d.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    return {
      dir: resolvedDir,
      loaded: [],
      skipped: [{ file: resolvedDir, reason: "readdir_failed", errors: [err?.message || String(err)] }],
    };
  }

  const loaded = [];
  const skipped = [];

  for (const entry of entries) {
    const absFile = path.join(resolvedDir, entry.name);
    try {
      const mod = await import(pathToFileURL(absFile).href);
      const candidate = extractAdapterFromModule(mod);
      if (!candidate) {
        skipped.push({
          file: absFile,
          reason: "no_adapter_export",
          errors: ["Module did not export a default or named WebAISubagentAdapter object."],
        });
        continue;
      }
      const res = registerAdapter(candidate, { allowOverride });
      loaded.push({
        provider: res.provider,
        displayName: candidate.displayName,
        url: candidate.url,
        file: absFile,
        schemaVersion: res.schemaVersion,
        warnings: res.warnings,
      });
    } catch (err) {
      skipped.push({
        file: absFile,
        reason: "invalid_or_load_error",
        errors: [err?.message || String(err)],
      });
    }
  }

  return { dir: resolvedDir, loaded, skipped };
}

/**
 * Validate every adapter currently registered in `ADAPTERS`.
 */
export function validateAllAdapters() {
  const results = Object.values(ADAPTERS).map((adapter) => ({
    ...validateAdapter(adapter),
    displayName: adapter?.displayName || null,
    url: adapter?.url || null,
    builtin: BUILTIN_PROVIDERS.has(adapter?.provider),
  }));
  return {
    ok: results.every((r) => r.ok),
    schemaVersion: ADAPTER_SCHEMA_VERSION,
    count: results.length,
    results,
  };
}

export {
  ADAPTER_SCHEMA_VERSION,
  REQUIRED_SELECTOR_SLOTS,
  OPTIONAL_SELECTOR_SLOTS,
  validateAdapter,
  defineAdapter,
  GEMINI_ADAPTER,
  normalizeGeminiMode,
  classifyFilesForGeminiInputs,
  CHATGPT_ADAPTER,
  normalizeChatGptMode,
  DEEPSEEK_ADAPTER,
  normalizeDeepSeekMode,
  CLAUDE_ADAPTER,
  normalizeClaudeMode,
};
