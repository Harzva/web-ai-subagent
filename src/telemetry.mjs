import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cleanExtractedMarkdown } from "./clipboard-hook.mjs";

const execFileAsync = promisify(execFile);

export const TELEMETRY_SCHEMA_VERSION = "2.0";
export const TOKEN_ESTIMATOR_ID = "cjk_200k_hybrid_v2";
export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const LITELLM_PRICING_CACHE_FILENAME = "litellm-pricing-cache.json";

export const COST_SAVED_DISCLAIMER =
  "按公开 API 付费价估算（网页订阅实付 $0，含多轮上下文全价重放、图片/PDF 视觉与能力附加费，不含隐藏思考链与平台内部系统提示词）";

/**
 * Built-in offline fallback reference rates (USD per 1M tokens).
 * 3-tier resolution order:
 *   1) process.env.WAR_PRICING_OVERRIDES_JSON (manual override)
 *   2) <stateDir>/litellm-pricing-cache.json (local LiteLLM subset cache)
 *   3) Built-in API_PRICING_PER_1M + DEFAULT_CAPABILITY_SURCHARGES (offline fallback)
 */
export const API_PRICING_PER_1M = Object.freeze({
  "gemini-4-hydrogen": Object.freeze({
    input: 0.50,
    output: 3.00,
    label: "Gemini 4 Hydrogen",
  }),
  "gemini-4-neon": Object.freeze({
    input: 2.00,
    output: 12.00,
    label: "Gemini 4 Neon",
  }),
  "gemini-4-carbon": Object.freeze({
    input: 2.50,
    output: 15.00,
    label: "Gemini 4 Carbon",
  }),
  "gemini-4-argon": Object.freeze({
    input: 4.00,
    output: 20.00,
    label: "Gemini 4 Argon",
  }),
  chatgpt: Object.freeze({
    input: 8.00,
    output: 40.00,
    label: "ChatGPT (ref gpt-6.2-astra)",
  }),
  "deepseek-r1": Object.freeze({
    input: 0.55,
    output: 2.19,
    label: "DeepSeek Reasoner (深度思考)",
  }),
  "deepseek-v3": Object.freeze({
    input: 0.28,
    output: 1.10,
    label: "DeepSeek V3",
  }),
  "claude-opus": Object.freeze({
    input: 15.00,
    output: 75.00,
    label: "Claude Opus",
  }),
  "claude-sonnet": Object.freeze({
    input: 3.00,
    output: 15.00,
    label: "Claude Sonnet",
  }),
  "claude-haiku": Object.freeze({
    input: 0.80,
    output: 4.00,
    label: "Claude Haiku",
  }),
});

export const DEFAULT_CAPABILITY_SURCHARGES = Object.freeze({
  search: Object.freeze({
    gemini: 0.035,
    chatgpt: 0.035,
    deepseek: 0.005,
    claude: 0.01,
    default: 0.035,
  }),
  deep_research: Object.freeze({
    gemini: 0.25,
    chatgpt: 0.25,
    deepseek: 0.25,
    claude: 0.25,
    default: 0.25,
  }),
  gemini_tool: Object.freeze({
    image: 0.04,
    video: 0.35,
    music: 0.08,
  }),
});

const LITELLM_MODEL_CANDIDATES = Object.freeze({
  "gemini-4-hydrogen": {
    label: "Gemini 4 Hydrogen",
    keys: [
      "gemini/gemini-4-hydrogen",
      "gemini-4-hydrogen",
      "gemini/gemini-3.8-flash",
      "gemini/gemini-3-flash-preview",
      "gemini/gemini-2.5-flash",
    ],
  },
  "gemini-4-neon": {
    label: "Gemini 4 Neon",
    keys: [
      "gemini/gemini-4-neon",
      "gemini-4-neon",
      "gemini/gemini-3.1-pro-preview",
      "gemini/gemini-2.5-pro",
    ],
  },
  "gemini-4-carbon": {
    label: "Gemini 4 Carbon",
    keys: [
      "gemini/gemini-4-carbon",
      "gemini-4-carbon",
      "gemini/gemini-4-argon",
      "gemini/gemini-3.1-pro-preview",
    ],
  },
  "gemini-4-argon": {
    label: "Gemini 4 Argon",
    keys: [
      "gemini/gemini-4-argon",
      "gemini-4-argon",
      "gemini/gemini-4-carbon",
    ],
  },
  chatgpt: {
    label: "ChatGPT (ref gpt-6.2-astra)",
    keys: [
      "gpt-6.2-astra",
      "gpt-6-astra",
      "gpt-5.4",
      "gpt-5.2",
      "gpt-5",
      "gpt-4o",
    ],
  },
  "deepseek-r1": {
    label: "DeepSeek Reasoner (深度思考)",
    keys: [
      "deepseek/deepseek-r1",
      "deepseek-r1",
      "deepseek/deepseek-reasoner",
      "deepseek-reasoner",
    ],
  },
  "deepseek-v3": {
    label: "DeepSeek V3",
    keys: [
      "deepseek/deepseek-chat",
      "deepseek-chat",
      "deepseek/deepseek-v3",
      "deepseek/deepseek-v3.2",
    ],
  },
  "claude-opus": {
    label: "Claude Opus",
    keys: [
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-opus-4-1",
      "claude-3-opus-20240229",
    ],
  },
  "claude-sonnet": {
    label: "Claude Sonnet",
    keys: [
      "claude-sonnet-4-6",
      "claude-sonnet-4-5",
      "claude-3-7-sonnet-latest",
      "claude-3-5-sonnet-20241022",
    ],
  },
  "claude-haiku": {
    label: "Claude Haiku",
    keys: [
      "claude-haiku-4-5",
      "claude-3-5-haiku-20241022",
    ],
  },
});

const LITELLM_IMAGE_GEN_KEYS = [
  "gemini/gemini-3.1-flash-image",
  "gemini/gemini-2.5-flash-image",
  "gemini/imagen-3.0-generate-002",
  "vertex_ai/imagen-3.0-generate-002",
  "imagen-3.0-generate-002",
];

const LITELLM_MUSIC_GEN_KEYS = [
  "gemini/lyria-3.5",
  "gemini/lyria-3.5-pro-preview",
  "gemini/lyria-realtime-exp",
];

const LITELLM_VIDEO_GEN_KEYS = [
  "gemini/veo-3.0-generate-preview",
  "gemini/veo-2.0-generate-001",
  "vertex_ai/veo-2.0-generate-001",
];

const _pricingCacheMemo = new Map();
const _sessionsCacheMemo = new Map();

export function getLiteLlmPricingCachePath(stateDir) {
  if (!stateDir) return null;
  return path.join(stateDir, LITELLM_PRICING_CACHE_FILENAME);
}

function roundUsd(n, digits = 4) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(num.toFixed(digits));
}

function extractSearchQueryCost(entry) {
  if (!entry || typeof entry !== "object") return null;
  const sc = entry.search_context_cost_per_query;
  if (typeof sc === "number" && Number.isFinite(sc) && sc > 0) return sc;
  if (sc && typeof sc === "object") {
    for (const k of ["search_context_size_medium", "search_context_size_low", "search_context_size_high"]) {
      const v = Number(sc[k]);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return null;
}

function pickFirstMatchingKey(rawDict, keys) {
  for (const k of keys) {
    const v = rawDict?.[k];
    if (v && typeof v === "object") return { litellmKey: k, entry: v };
  }
  return null;
}

export function extractLiteLlmSubset(rawDict, { sourceUrl = LITELLM_PRICING_URL, syncedAt = new Date().toISOString() } = {}) {
  if (!rawDict || typeof rawDict !== "object" || Array.isArray(rawDict)) {
    throw new Error("Invalid LiteLLM pricing JSON payload");
  }
  const models = {};
  for (const [canonicalKey, spec] of Object.entries(LITELLM_MODEL_CANDIDATES)) {
    const fallback = API_PRICING_PER_1M[canonicalKey] || { input: 0, output: 0, label: spec.label };
    const matched = pickFirstMatchingKey(rawDict, spec.keys);
    if (matched) {
      const inPerTok = Number(matched.entry.input_cost_per_token);
      const outPerTok = Number(matched.entry.output_cost_per_token);
      const imgIn = Number(matched.entry.input_cost_per_image);
      const searchQ = extractSearchQueryCost(matched.entry);
      const inputPer1M = Number.isFinite(inPerTok) && inPerTok >= 0 ? Number((inPerTok * 1e6).toFixed(4)) : fallback.input;
      const outputPer1M = Number.isFinite(outPerTok) && outPerTok >= 0 ? Number((outPerTok * 1e6).toFixed(4)) : fallback.output;
      models[canonicalKey] = {
        input: inputPer1M,
        output: outputPer1M,
        label: canonicalKey === "chatgpt" ? `ChatGPT (ref ${matched.litellmKey})` : spec.label,
        litellm_key: matched.litellmKey,
        search_per_query: searchQ,
        input_cost_per_image: Number.isFinite(imgIn) && imgIn > 0 ? imgIn : null,
      };
    } else {
      models[canonicalKey] = {
        input: fallback.input,
        output: fallback.output,
        label: fallback.label,
        litellm_key: null,
        search_per_query: null,
        input_cost_per_image: null,
      };
    }
  }

  // Extract grounding search surcharges
  const geminiSearch =
    models["gemini-4-neon"]?.search_per_query ??
    models["gemini-4-hydrogen"]?.search_per_query ??
    extractSearchQueryCost(rawDict["gemini/gemini-2.5-pro"]) ??
    DEFAULT_CAPABILITY_SURCHARGES.search.gemini;
  const chatgptSearch =
    models.chatgpt?.search_per_query ??
    extractSearchQueryCost(rawDict["gpt-5.2"]) ??
    DEFAULT_CAPABILITY_SURCHARGES.search.chatgpt;
  const deepseekSearch =
    models["deepseek-r1"]?.search_per_query ??
    models["deepseek-v3"]?.search_per_query ??
    DEFAULT_CAPABILITY_SURCHARGES.search.deepseek;

  // Extract Gemini Plus media tool rates
  let imageGenRate = DEFAULT_CAPABILITY_SURCHARGES.gemini_tool.image;
  let imageGenKey = null;
  const imgMatch = pickFirstMatchingKey(rawDict, LITELLM_IMAGE_GEN_KEYS);
  if (imgMatch) {
    const r = Number(imgMatch.entry.output_cost_per_image ?? imgMatch.entry.cost_per_image);
    if (Number.isFinite(r) && r > 0) {
      imageGenRate = Number(r.toFixed(4));
      imageGenKey = imgMatch.litellmKey;
    }
  }

  let musicGenRate = DEFAULT_CAPABILITY_SURCHARGES.gemini_tool.music;
  let musicGenKey = null;
  const musicMatch = pickFirstMatchingKey(rawDict, LITELLM_MUSIC_GEN_KEYS);
  if (musicMatch) {
    const r = Number(musicMatch.entry.output_cost_per_image ?? musicMatch.entry.cost_per_image);
    if (Number.isFinite(r) && r > 0) {
      musicGenRate = Number(r.toFixed(4));
      musicGenKey = musicMatch.litellmKey;
    }
  }

  let videoGenRate = DEFAULT_CAPABILITY_SURCHARGES.gemini_tool.video;
  let videoGenKey = null;
  const videoMatch = pickFirstMatchingKey(rawDict, LITELLM_VIDEO_GEN_KEYS);
  if (videoMatch) {
    const perSec = Number(videoMatch.entry.output_cost_per_second);
    const flat = Number(videoMatch.entry.cost_per_video ?? videoMatch.entry.output_cost_per_video);
    if (Number.isFinite(flat) && flat > 0) {
      videoGenRate = Number(flat.toFixed(4));
      videoGenKey = videoMatch.litellmKey;
    } else if (Number.isFinite(perSec) && perSec > 0) {
      videoGenRate = Number((perSec * 5).toFixed(4));
      videoGenKey = videoMatch.litellmKey;
    }
  }

  return {
    schema_version: "1.0",
    source: "litellm",
    source_url: sourceUrl,
    synced_at: syncedAt,
    raw_model_count: Object.keys(rawDict).length,
    models,
    surcharges: {
      search: {
        gemini: Number(geminiSearch.toFixed(4)),
        chatgpt: Number(chatgptSearch.toFixed(4)),
        deepseek: Number(deepseekSearch.toFixed(4)),
        default: Number(geminiSearch.toFixed(4)),
      },
      deep_research: { ...DEFAULT_CAPABILITY_SURCHARGES.deep_research },
      gemini_tool: {
        image: imageGenRate,
        image_litellm_key: imageGenKey,
        video: videoGenRate,
        video_litellm_key: videoGenKey,
        music: musicGenRate,
        music_litellm_key: musicGenKey,
      },
    },
  };
}

async function detectProxyUrl() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (envProxy && String(envProxy).trim()) return String(envProxy).trim();
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], { timeout: 2500 });
      const httpsEnabled = /HTTPSEnable\s*:\s*1/.test(stdout);
      const hostMatch = stdout.match(/HTTPSProxy\s*:\s*([^\s\n]+)/);
      const portMatch = stdout.match(/HTTPSPort\s*:\s*(\d+)/);
      if (httpsEnabled && hostMatch && portMatch) {
        return `http://${hostMatch[1]}:${portMatch[1]}`;
      }
      const httpEnabled = /HTTPEnable\s*:\s*1/.test(stdout);
      const hHost = stdout.match(/HTTPProxy\s*:\s*([^\s\n]+)/);
      const hPort = stdout.match(/HTTPPort\s*:\s*(\d+)/);
      if (httpEnabled && hHost && hPort) {
        return `http://${hHost[1]}:${hPort[1]}`;
      }
    } catch {
      // ignore scutil failure
    }
  }
  return null;
}

async function fetchJsonWithProxySupport(url, timeoutMs = 25000) {
  const proxyUrl = await detectProxyUrl();
  const sec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const errors = [];

  // Prefer curl with gzip compression + explicit proxy when proxy is active (shrinks 5.5MB -> ~300KB)
  if (proxyUrl) {
    try {
      const { stdout } = await execFileAsync(
        "curl",
        ["-fsSL", "--compressed", "--max-time", String(sec), "--proxy", proxyUrl, url],
        { timeout: timeoutMs + 3000, maxBuffer: 32 * 1024 * 1024 }
      );
      return JSON.parse(stdout);
    } catch (err) {
      errors.push(`curl(proxy=${proxyUrl}): ${err?.message || String(err)}`);
    }
  }

  // Try native Node fetch
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "web-ai-research-telemetry/2.0" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.json();
  } catch (err) {
    errors.push(`fetch: ${err?.message || String(err)}`);
  }

  // Final curl direct fallback
  try {
    const { stdout } = await execFileAsync(
      "curl",
      ["-fsSL", "--compressed", "--max-time", String(sec), url],
      { timeout: timeoutMs + 3000, maxBuffer: 32 * 1024 * 1024 }
    );
    return JSON.parse(stdout);
  } catch (err) {
    errors.push(`curl(direct): ${err?.message || String(err)}`);
  }

  throw new Error(`Failed to fetch LiteLLM pricing JSON: ${errors.join(" | ")}`);
}

/**
 * Syncs LiteLLM's official model_prices_and_context_window.json into a compact
 * local cache at <stateDir>/litellm-pricing-cache.json atomically.
 */
export async function syncLiteLlmPricingCache(
  stateDir,
  { url = LITELLM_PRICING_URL, timeoutMs = 25000 } = {}
) {
  if (!stateDir || !String(stateDir).trim()) {
    throw new Error("stateDir is required for syncLiteLlmPricingCache");
  }
  const rawDict = await fetchJsonWithProxySupport(url, timeoutMs);
  const syncedAt = new Date().toISOString();
  const subset = extractLiteLlmSubset(rawDict, { sourceUrl: url, syncedAt });

  fs.mkdirSync(stateDir, { recursive: true });
  const cachePath = getLiteLlmPricingCachePath(stateDir);
  const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(subset, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, cachePath);
  _pricingCacheMemo.delete(cachePath);

  return {
    ok: true,
    cache_path: cachePath,
    source: subset.source,
    source_url: subset.source_url,
    synced_at: subset.synced_at,
    raw_model_count: subset.raw_model_count,
    models: subset.models,
    surcharges: subset.surcharges,
  };
}

function readLiteLlmCacheSync(stateDir) {
  const cachePath = getLiteLlmPricingCachePath(stateDir);
  if (!cachePath) return null;
  try {
    const st = fs.statSync(cachePath);
    if (!st.isFile()) return null;
    const cached = _pricingCacheMemo.get(cachePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.models || typeof parsed.models !== "object") {
      return null;
    }
    _pricingCacheMemo.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
    return parsed;
  } catch {
    _pricingCacheMemo.delete(cachePath);
    return null;
  }
}

function parseEnvPricingOverrides() {
  const raw = process.env.WAR_PRICING_OVERRIDES_JSON;
  if (!raw || !String(raw).trim()) return null;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadPricingState(stateDir = null) {
  const models = {};
  for (const [k, v] of Object.entries(API_PRICING_PER_1M)) {
    models[k] = {
      input: Number(v.input),
      output: Number(v.output),
      label: v.label,
      litellm_key: null,
      search_per_query: null,
      input_cost_per_image: null,
      source: "builtin",
    };
  }
  const surcharges = {
    search: { ...DEFAULT_CAPABILITY_SURCHARGES.search },
    deep_research: { ...DEFAULT_CAPABILITY_SURCHARGES.deep_research },
    gemini_tool: { ...DEFAULT_CAPABILITY_SURCHARGES.gemini_tool },
  };

  let primarySource = "builtin";
  let syncedAt = null;
  const cachePath = getLiteLlmPricingCachePath(stateDir);
  const cache = readLiteLlmCacheSync(stateDir);

  if (cache) {
    primarySource = "litellm_cache";
    syncedAt = typeof cache.synced_at === "string" ? cache.synced_at : null;
    for (const [k, v] of Object.entries(cache.models || {})) {
      if (!v || typeof v !== "object") continue;
      const base = models[k] || { input: 0, output: 0, label: k, litellm_key: null, search_per_query: null, input_cost_per_image: null };
      const input = Number(v.input);
      const output = Number(v.output);
      const searchQ = Number(v.search_per_query);
      const imgIn = Number(v.input_cost_per_image);
      models[k] = {
        input: Number.isFinite(input) && input >= 0 ? input : base.input,
        output: Number.isFinite(output) && output >= 0 ? output : base.output,
        label: typeof v.label === "string" && v.label.trim() ? v.label.trim() : base.label,
        litellm_key: typeof v.litellm_key === "string" && v.litellm_key.trim() ? v.litellm_key.trim() : null,
        search_per_query: Number.isFinite(searchQ) && searchQ > 0 ? searchQ : null,
        input_cost_per_image: Number.isFinite(imgIn) && imgIn > 0 ? imgIn : null,
        source: "litellm_cache",
      };
    }
    if (cache.surcharges && typeof cache.surcharges === "object") {
      for (const group of ["search", "deep_research", "gemini_tool"]) {
        if (cache.surcharges[group] && typeof cache.surcharges[group] === "object") {
          for (const [sk, sv] of Object.entries(cache.surcharges[group])) {
            const num = Number(sv);
            if (Number.isFinite(num) && num >= 0) {
              surcharges[group][sk] = num;
            }
          }
        }
      }
    }
  }

  const overrides = parseEnvPricingOverrides();
  if (overrides) {
    primarySource = "env_override";
    for (const [k, v] of Object.entries(overrides)) {
      if (k === "surcharges" && v && typeof v === "object") {
        for (const group of ["search", "deep_research", "gemini_tool"]) {
          if (v[group] && typeof v[group] === "object") {
            for (const [sk, sv] of Object.entries(v[group])) {
              const num = Number(sv);
              if (Number.isFinite(num) && num >= 0) {
                surcharges[group][sk] = num;
              }
            }
          }
        }
        continue;
      }
      if (!v || typeof v !== "object") continue;
      const base = models[k] || { input: 0, output: 0, label: k, litellm_key: null, search_per_query: null, input_cost_per_image: null };
      const input = Number(v.input);
      const output = Number(v.output);
      const searchQ = Number(v.search_per_query);
      const imgIn = Number(v.input_cost_per_image);
      models[k] = {
        input: Number.isFinite(input) && input >= 0 ? input : base.input,
        output: Number.isFinite(output) && output >= 0 ? output : base.output,
        label: typeof v.label === "string" && v.label.trim() ? v.label.trim() : base.label,
        litellm_key: typeof v.litellm_key === "string" ? v.litellm_key : base.litellm_key,
        search_per_query: Number.isFinite(searchQ) && searchQ > 0 ? searchQ : base.search_per_query,
        input_cost_per_image: Number.isFinite(imgIn) && imgIn > 0 ? imgIn : base.input_cost_per_image,
        source: "env_override",
      };
    }
  }

  const sourceLabel =
    primarySource === "env_override"
      ? "环境变量覆写"
      : primarySource === "litellm_cache"
        ? "LiteLLM 缓存"
        : "内置基准";

  return {
    source: primarySource,
    source_label: sourceLabel,
    synced_at: syncedAt,
    cache_path: cachePath,
    cache_loaded: Boolean(cache),
    has_env_override: Boolean(overrides),
    models,
    surcharges,
  };
}

export function getPricingMeta(stateDir = null) {
  const st = loadPricingState(stateDir);
  const compactModels = {};
  for (const [k, v] of Object.entries(st.models)) {
    compactModels[k] = {
      input: v.input,
      output: v.output,
      label: v.label,
      litellm_key: v.litellm_key || null,
      source: v.source,
    };
  }
  return {
    source: st.source,
    source_label: st.source_label,
    synced_at: st.synced_at,
    cache_loaded: st.cache_loaded,
    has_env_override: st.has_env_override,
    models: compactModels,
    surcharges: st.surcharges,
  };
}

export function resolvePricingProfile(provider = "gemini", modelLabel = "", { stateDir = null } = {}) {
  const pricingState = loadPricingState(stateDir);
  const table = pricingState.models;
  const prov = String(provider || "").trim().toLowerCase();
  const label = String(modelLabel || "").replace(/\s+/g, " ").trim().toLowerCase();

  let key = "gemini-4-hydrogen";
  if (prov === "deepseek" || label.includes("deepseek")) {
    if (/(?:r1|reasoner|deepthink|思考|\bhigh\b|\bmedium\b|\blow\b|\bon\b)/i.test(label)) {
      key = "deepseek-r1";
    } else {
      key = "deepseek-v3";
    }
  } else if (prov === "claude" || label.includes("claude") || /\b(?:opus|sonnet|haiku)\b/i.test(label)) {
    if (label.includes("opus")) {
      key = "claude-opus";
    } else if (label.includes("haiku")) {
      key = "claude-haiku";
    } else {
      key = "claude-sonnet";
    }
  } else if (prov === "chatgpt" || label.includes("chatgpt") || /\bgpt[-_\s]?\d/i.test(label)) {
    key = "chatgpt";
  } else if (label.includes("argon")) {
    key = "gemini-4-argon";
  } else if (label.includes("carbon")) {
    key = "gemini-4-carbon";
  } else if (label.includes("neon")) {
    key = "gemini-4-neon";
  } else if (label.includes("hydrogen")) {
    key = "gemini-4-hydrogen";
  } else if (label && table[label]) {
    key = label;
  } else {
    key = "gemini-4-hydrogen";
  }

  const entry = table[key] || table["gemini-4-hydrogen"] || API_PRICING_PER_1M["gemini-4-hydrogen"];
  const source = entry.source || pricingState.source;
  const sourceLabel =
    source === "env_override"
      ? "环境变量覆写"
      : source === "litellm_cache"
        ? "LiteLLM 缓存"
        : "内置基准";

  return {
    key,
    label: entry.label,
    input: Number(entry.input),
    output: Number(entry.output),
    litellm_key: entry.litellm_key || null,
    search_per_query: entry.search_per_query ?? null,
    input_cost_per_image: entry.input_cost_per_image ?? null,
    pricing_source: source,
    pricing_source_label: sourceLabel,
    pricing_synced_at: pricingState.synced_at,
  };
}

export function computeCapabilitySurcharges({
  provider = "gemini",
  mode = "standard",
  status = "completed",
  alerts = [],
  citationCount = 0,
  geminiTool = null,
  stateDir = null,
  profile = null,
} = {}) {
  const normStatus = String(status || "completed").trim().toLowerCase();
  const executedOk = normStatus === "completed" || normStatus === "degraded";
  if (!executedOk) {
    return { surcharge_usd: 0, surcharge_items: [] };
  }

  const pricingState = loadPricingState(stateDir);
  const prov = String(provider || "gemini").trim().toLowerCase();
  const normMode = String(mode || "standard").trim().toLowerCase();
  const alertList = Array.isArray(alerts) ? alerts : [];
  const hasSearchQuotaZero = alertList.includes("SEARCH_QUOTA_ZERO");
  const cits = Math.max(0, Number(citationCount) || 0);
  const tool = typeof geminiTool === "string" ? geminiTool.trim().toLowerCase() : "";

  const items = [];
  const surchargeSource = pricingState.source;

  // Grounded web search surcharge
  if (!hasSearchQuotaZero && (normMode === "search" || cits > 0)) {
    const rate =
      (profile && Number.isFinite(Number(profile.search_per_query)) && Number(profile.search_per_query) > 0
        ? Number(profile.search_per_query)
        : null) ??
      pricingState.surcharges.search[prov] ??
      pricingState.surcharges.search.default ??
      DEFAULT_CAPABILITY_SURCHARGES.search.default;
    if (rate > 0) {
      items.push({
        code: "web_search",
        label: normMode === "search" ? "联网检索 (Grounded Search)" : `联网引用检索 (${cits} 引用)`,
        usd: roundUsd(rate, 4),
        source: surchargeSource,
      });
    }
  }

  // Deep Research surcharge
  if (normMode === "deep_research") {
    const rate =
      pricingState.surcharges.deep_research[prov] ??
      pricingState.surcharges.deep_research.default ??
      DEFAULT_CAPABILITY_SURCHARGES.deep_research.default;
    if (rate > 0) {
      items.push({
        code: "deep_research",
        label: "深度研究 (Deep Research)",
        usd: roundUsd(rate, 4),
        source: surchargeSource,
      });
    }
  }

  // Gemini Plus media tool surcharges
  if (tool === "image" || tool === "video" || tool === "music") {
    const rate =
      pricingState.surcharges.gemini_tool[tool] ??
      DEFAULT_CAPABILITY_SURCHARGES.gemini_tool[tool] ??
      0;
    const labels = {
      image: "生图工具 (Image Gen)",
      video: "视频生成 (Video Gen)",
      music: "音乐生成 (Music Gen)",
    };
    if (rate > 0) {
      items.push({
        code: `gemini_${tool}`,
        label: labels[tool],
        usd: roundUsd(rate, 4),
        source: surchargeSource,
      });
    }
  }

  const totalSurcharge = items.reduce((acc, it) => acc + (Number(it.usd) || 0), 0);
  return {
    surcharge_usd: roundUsd(totalSurcharge, 4),
    surcharge_items: items,
  };
}

export function computeEstimatedCostSaved({
  provider = "gemini",
  modelLabel = "",
  inputTokensEst = 0,
  outputTokensEst = 0,
  thinkingTokensEst = 0,
  contextReplayTokensEst = 0,
  visionTokensEst = 0,
  visionImageCount = 0,
  visionPdfTokensEst = 0,
  mode = "standard",
  status = "completed",
  alerts = [],
  citationCount = 0,
  geminiTool = null,
  exclusions = null,
  stateDir = null,
} = {}) {
  const profile = resolvePricingProfile(provider, modelLabel, { stateDir });
  const inTok = Math.max(0, Number(inputTokensEst) || 0);
  const outTok = Math.max(0, Number(outputTokensEst) || 0);
  const thTok = Math.max(0, Number(thinkingTokensEst) || 0);
  const replayTok = Math.max(0, Number(contextReplayTokensEst) || 0);
  const visionTok = Math.max(0, Number(visionTokensEst) || 0);
  const imgCount = Math.max(0, Number(visionImageCount) || 0);
  const pdfTok = Math.max(0, Number(visionPdfTokensEst) || 0);

  const textInputUsdRaw = (inTok / 1e6) * profile.input;
  const textOutputUsdRaw = ((outTok + thTok) / 1e6) * profile.output;
  // Multi-turn session context replay priced at 100% FULL input rate (no cache discount)
  const contextReplayUsdRaw = (replayTok / 1e6) * profile.input;

  let visionUsdRaw = 0;
  if (profile.input_cost_per_image && imgCount > 0) {
    visionUsdRaw = imgCount * profile.input_cost_per_image + (pdfTok / 1e6) * profile.input;
  } else {
    visionUsdRaw = (visionTok / 1e6) * profile.input;
  }

  const normStatus = String(status || "completed").trim().toLowerCase();
  const didNotDeliver =
    normStatus === "failed_precondition" ||
    ((normStatus === "failed" ||
      normStatus === "timeout" ||
      normStatus === "failed_worker_crashed" ||
      normStatus === "aborted" ||
      normStatus === "needs_human" ||
      normStatus === "queued") &&
      outTok === 0 &&
      thTok === 0);

  if (didNotDeliver) {
    const effectiveExclusions = Array.isArray(exclusions) ? [...exclusions] : ["system_prompt"];
    return {
      is_estimated: true,
      schema_version: TELEMETRY_SCHEMA_VERSION,
      usd: 0,
      input_usd: 0,
      output_usd: 0,
      breakdown: {
        text_input_usd: 0,
        text_output_usd: 0,
        context_replay_usd: 0,
        context_replay_tokens_est: 0,
        vision_usd: 0,
        vision_tokens_est: 0,
        surcharge_usd: 0,
        surcharge_items: [],
      },
      pricing_source: profile.pricing_source,
      pricing_source_label: profile.pricing_source_label,
      pricing_synced_at: profile.pricing_synced_at,
      pricing_model: profile.key,
      pricing_label: profile.label,
      litellm_key: profile.litellm_key,
      rates_per_1m: {
        input: profile.input,
        output: profile.output,
      },
      exclusions: effectiveExclusions,
      disclaimer: COST_SAVED_DISCLAIMER,
    };
  }

  const { surcharge_usd: surchargeUsd, surcharge_items: surchargeItems } = computeCapabilitySurcharges({
    provider,
    mode,
    status,
    alerts,
    citationCount,
    geminiTool,
    stateDir,
    profile,
  });

  const textInputUsd = roundUsd(textInputUsdRaw, 4);
  const textOutputUsd = roundUsd(textOutputUsdRaw, 4);
  const contextReplayUsd = roundUsd(contextReplayUsdRaw, 4);
  const visionUsd = roundUsd(visionUsdRaw, 4);
  const inputUsdTotal = roundUsd(textInputUsdRaw + contextReplayUsdRaw + visionUsdRaw, 4);
  const totalUsd = roundUsd(
    textInputUsdRaw + textOutputUsdRaw + contextReplayUsdRaw + visionUsdRaw + surchargeUsd,
    4
  );

  const effectiveExclusions = Array.isArray(exclusions) ? [...exclusions] : ["system_prompt"];

  return {
    is_estimated: true,
    schema_version: TELEMETRY_SCHEMA_VERSION,
    usd: totalUsd,
    input_usd: inputUsdTotal,
    output_usd: textOutputUsd,
    breakdown: {
      text_input_usd: textInputUsd,
      text_output_usd: textOutputUsd,
      context_replay_usd: contextReplayUsd,
      context_replay_tokens_est: Math.round(replayTok),
      vision_usd: visionUsd,
      vision_tokens_est: Math.round(visionTok),
      surcharge_usd: surchargeUsd,
      surcharge_items: surchargeItems,
    },
    pricing_source: profile.pricing_source,
    pricing_source_label: profile.pricing_source_label,
    pricing_synced_at: profile.pricing_synced_at,
    pricing_model: profile.key,
    pricing_label: profile.label,
    litellm_key: profile.litellm_key,
    rates_per_1m: {
      input: profile.input,
      output: profile.output,
    },
    exclusions: effectiveExclusions,
    disclaimer: COST_SAVED_DISCLAIMER,
  };
}

const TEXT_ATTACHMENT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".rst", ".csv", ".tsv", ".json", ".json5", ".jsonl",
  ".yaml", ".yml", ".toml", ".ini", ".conf", ".env", ".xml", ".html", ".htm", ".css",
  ".scss", ".less", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".rb", ".go",
  ".rs", ".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".php",
  ".sh", ".zsh", ".bash", ".sql", ".graphql", ".vue", ".svelte", ".diff", ".patch",
  ".log", ".tex", ".lua", ".r", ".dart", ".scala",
]);

const IMAGE_ATTACHMENT_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif", ".avif", ".tif", ".tiff", ".ico",
]);

const PDF_ATTACHMENT_EXTS = new Set([".pdf"]);

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/**
 * Zero-dependency file header inspector for PNG, JPEG, WebP, GIF dimensions and PDF page count.
 */
export function inspectImageOrPdfHeader(filePath, knownBytes = 0) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const isImageExt = IMAGE_ATTACHMENT_EXTS.has(ext);
  const isPdfExt = PDF_ATTACHMENT_EXTS.has(ext);
  if (!isImageExt && !isPdfExt) {
    return { kind: "binary", header_parsed: false, width: null, height: null, pages: null, format: null };
  }

  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { kind: isPdfExt ? "pdf" : "image", header_parsed: false, width: null, height: null, pages: null, format: ext.slice(1) || null };
    }
    const fileSize = st.size || knownBytes || 0;

    if (isPdfExt) {
      let pages = null;
      let parsed = false;
      if (fileSize > 0 && fileSize <= 16 * 1024 * 1024) {
        const raw = fs.readFileSync(filePath, "latin1");
        if (raw.startsWith("%PDF-")) {
          const matches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
          if (matches && matches.length > 0) {
            pages = matches.length;
            parsed = true;
          }
        }
      }
      if (!pages) {
        pages = Math.max(1, Math.round((fileSize || 45000) / 45000));
      }
      return { kind: "pdf", header_parsed: parsed, width: null, height: null, pages, format: "pdf" };
    }

    // Read up to 256 KB for image headers (covers large JPEG EXIF/ICC profiles before SOF)
    const readLen = Math.min(fileSize, 262144);
    if (readLen < 10) {
      return { kind: "image", header_parsed: false, width: null, height: null, pages: null, format: ext.slice(1) || null };
    }
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(filePath, "r");
    const n = fs.readSync(fd, buf, 0, readLen, 0);
    const slice = n < readLen ? buf.subarray(0, n) : buf;

    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
    if (
      slice.length >= 24 &&
      slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47 &&
      slice[4] === 0x0d && slice[5] === 0x0a && slice[6] === 0x1a && slice[7] === 0x0a
    ) {
      const width = slice.readUInt32BE(16);
      const height = slice.readUInt32BE(20);
      if (width > 0 && height > 0) {
        return { kind: "image", header_parsed: true, width, height, pages: null, format: "png" };
      }
    }

    // GIF: GIF87a / GIF89a
    if (slice.length >= 10) {
      const sig6 = slice.subarray(0, 6).toString("ascii");
      if (sig6 === "GIF87a" || sig6 === "GIF89a") {
        const width = slice.readUInt16LE(6);
        const height = slice.readUInt16LE(8);
        if (width > 0 && height > 0) {
          return { kind: "image", header_parsed: true, width, height, pages: null, format: "gif" };
        }
      }
    }

    // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
    if (
      slice.length >= 30 &&
      slice.subarray(0, 4).toString("ascii") === "RIFF" &&
      slice.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      const chunk = slice.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        const width = 1 + slice.readUIntLE(24, 3);
        const height = 1 + slice.readUIntLE(27, 3);
        if (width > 0 && height > 0) {
          return { kind: "image", header_parsed: true, width, height, pages: null, format: "webp" };
        }
      } else if (chunk === "VP8L" && slice[20] === 0x2f) {
        const bits = slice.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) {
          return { kind: "image", header_parsed: true, width, height, pages: null, format: "webp" };
        }
      } else if (chunk === "VP8 " && slice[23] === 0x9d && slice[24] === 0x01 && slice[25] === 0x2a) {
        const width = slice.readUInt16LE(26) & 0x3fff;
        const height = slice.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) {
          return { kind: "image", header_parsed: true, width, height, pages: null, format: "webp" };
        }
      }
    }

    // JPEG: FF D8 ... SOF0/SOF1/SOF2/...
    if (slice.length >= 4 && slice[0] === 0xff && slice[1] === 0xd8) {
      let offset = 2;
      while (offset < slice.length - 1) {
        while (offset < slice.length && slice[offset] !== 0xff) offset += 1;
        while (offset < slice.length && slice[offset] === 0xff) offset += 1;
        if (offset >= slice.length) break;
        const marker = slice[offset];
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (offset + 2 > slice.length) break;
        const segLen = slice.readUInt16BE(offset);
        if (segLen < 2) break;
        if (JPEG_SOF_MARKERS.has(marker)) {
          if (offset + 7 <= slice.length) {
            const height = slice.readUInt16BE(offset + 3);
            const width = slice.readUInt16BE(offset + 5);
            if (width > 0 && height > 0) {
              return { kind: "image", header_parsed: true, width, height, pages: null, format: "jpeg" };
            }
          }
          break;
        }
        offset += segLen;
      }
    }

    return { kind: "image", header_parsed: false, width: null, height: null, pages: null, format: ext.slice(1) || null };
  } catch {
    return { kind: isPdfExt ? "pdf" : "image", header_parsed: false, width: null, height: null, pages: null, format: ext.slice(1) || null };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function estimateVisionTokensForItem(item, provider = "gemini") {
  if (!item || typeof item !== "object") return 0;
  const prov = String(provider || "gemini").trim().toLowerCase();
  const kind = item.kind;

  if (kind === "pdf") {
    const pages = Math.min(200, Math.max(1, Number(item.pages) || Math.round((Number(item.bytes) || 45000) / 45000)));
    return pages * 500;
  }

  if (kind === "image") {
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    if (w > 0 && h > 0) {
      if (prov === "chatgpt" || prov === "openai") {
        // OpenAI high-detail vision tiling: fit inside 2048x2048, shortest side <= 768, 512px tiles
        let sw = w;
        let sh = h;
        const maxDim = Math.max(sw, sh);
        if (maxDim > 2048) {
          const scale = 2048 / maxDim;
          sw *= scale;
          sh *= scale;
        }
        const minDim = Math.min(sw, sh);
        if (minDim > 768) {
          const scale = 768 / minDim;
          sw *= scale;
          sh *= scale;
        }
        const tiles = Math.min(16, Math.max(1, Math.ceil(sw / 512) * Math.ceil(sh / 512)));
        return 85 + 170 * tiles;
      }
      if (prov === "deepseek") {
        return 512;
      }
      // Gemini standard tiling: <=384px in both dims => 258 tok; otherwise 258 * ceil(w/768)*ceil(h/768), capped
      if (w <= 384 && h <= 384) return 258;
      const tiles = Math.min(16, Math.max(1, Math.ceil(w / 768) * Math.ceil(h / 768)));
      return 258 * tiles;
    }
    // Fallback when image file was deleted or header could not be parsed
    const bytes = Math.max(0, Number(item.bytes) || 0);
    if (prov === "deepseek") return 512;
    if (prov === "chatgpt" || prov === "openai") {
      return bytes > 300_000 ? 765 : 425;
    }
    return bytes > 300_000 ? 516 : 258;
  }

  return 0;
}

/**
 * Calibrated zero-dependency heuristic token estimator for modern 200k-256k vocab
 * tokenizers (o200k_base / Gemini 4 256k).
 */
export function estimateTokensCjk200kHybridV2(rawText) {
  const text = String(rawText || "");
  if (!text) return 0;

  let cjkCount = 0;
  let asciiWordChars = 0;
  let asciiWordTransitions = 0;
  let symbolCount = 0;
  let wsCount = 0;
  let otherUnicode = 0;
  let inAsciiWord = false;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
      inAsciiWord = false;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x5f
    ) {
      asciiWordChars += 1;
      if (!inAsciiWord) {
        asciiWordTransitions += 1;
        inAsciiWord = true;
      }
    } else if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      wsCount += 1;
      inAsciiWord = false;
    } else if (code < 0x80) {
      symbolCount += 1;
      inAsciiWord = false;
    } else {
      otherUnicode += 1;
      inAsciiWord = false;
    }
  }

  const est =
    cjkCount * 0.78 +
    asciiWordChars * 0.22 +
    asciiWordTransitions * 0.25 +
    symbolCount * 0.48 +
    wsCount * 0.12 +
    otherUnicode * 0.9;

  return Math.max(1, Math.round(est));
}

export function inspectAttachmentsIo(filePaths = [], { provider = "gemini" } = {}) {
  const list = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim()) : [];
  let totalBytes = 0;
  let parsedTextChars = 0;
  let binaryCount = 0;
  let unparsedBinaryCount = 0;
  let textCount = 0;
  let imageCount = 0;
  let pdfCount = 0;
  let visionTokensEst = 0;
  let visionPdfTokensEst = 0;
  const items = [];

  for (const fp of list) {
    const ext = path.extname(fp).toLowerCase();
    const isText = TEXT_ATTACHMENT_EXTS.has(ext);
    const isImageExt = IMAGE_ATTACHMENT_EXTS.has(ext);
    const isPdfExt = PDF_ATTACHMENT_EXTS.has(ext);
    let bytes = 0;
    let chars = 0;
    let exists = false;
    try {
      const st = fs.statSync(fp);
      if (st.isFile()) {
        exists = true;
        bytes = st.size;
        totalBytes += bytes;
        if (isText && bytes <= 2 * 1024 * 1024) {
          const content = fs.readFileSync(fp, "utf8");
          chars = content.length;
          parsedTextChars += chars;
          textCount += 1;
        } else {
          binaryCount += 1;
        }
      }
    } catch {
      if (isText) textCount += 1;
      else binaryCount += 1;
    }

    if (isText && (!exists || bytes <= 2 * 1024 * 1024)) {
      items.push({
        name: path.basename(fp),
        bytes,
        kind: "text",
        parsed_chars: chars,
        vision_tokens_est: 0,
      });
      continue;
    }

    if (isImageExt || isPdfExt) {
      const meta = inspectImageOrPdfHeader(fp, bytes);
      const itemObj = {
        name: path.basename(fp),
        bytes,
        kind: meta.kind,
        format: meta.format,
        width: meta.width,
        height: meta.height,
        pages: meta.pages,
        header_parsed: meta.header_parsed,
        parsed_chars: null,
        vision_tokens_est: 0,
      };
      const vTok = estimateVisionTokensForItem(itemObj, provider);
      itemObj.vision_tokens_est = vTok;
      visionTokensEst += vTok;
      if (meta.kind === "image") imageCount += 1;
      else if (meta.kind === "pdf") {
        pdfCount += 1;
        visionPdfTokensEst += vTok;
      }
      if (!meta.header_parsed) {
        unparsedBinaryCount += 1;
      }
      items.push(itemObj);
    } else {
      unparsedBinaryCount += 1;
      items.push({
        name: path.basename(fp),
        bytes,
        kind: "binary",
        header_parsed: false,
        parsed_chars: null,
        vision_tokens_est: 0,
      });
    }
  }

  return {
    target_count: list.length,
    total_bytes: totalBytes,
    parsed_text_chars: parsedTextChars,
    text_count: textCount,
    binary_count: binaryCount,
    unparsed_binary_count: unparsedBinaryCount,
    image_count: imageCount,
    pdf_count: pdfCount,
    vision_tokens_est: visionTokensEst,
    vision_pdf_tokens_est: visionPdfTokensEst,
    items,
  };
}

export function detectHasGfmTable(markdown) {
  const text = String(markdown || "");
  return /^\s*\|?.+\|.+\n\s*\|?\s*:?-{3,}:?\s*\|/m.test(text);
}

function parseTsMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function diffMs(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const d = Math.round(endMs - startMs);
  return d >= 0 ? d : null;
}

function readSessionsListSync(stateDir) {
  if (!stateDir) return [];
  const sessionsPath = path.join(stateDir, "sessions.json");
  try {
    const st = fs.statSync(sessionsPath);
    if (!st.isFile()) return [];
    const cached = _sessionsCacheMemo.get(sessionsPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.sessions;
    }
    const raw = JSON.parse(fs.readFileSync(sessionsPath, "utf8"));
    const sessions = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : [];
    _sessionsCacheMemo.set(sessionsPath, { mtimeMs: st.mtimeMs, size: st.size, sessions });
    return sessions;
  } catch {
    _sessionsCacheMemo.delete(sessionsPath);
    return [];
  }
}

function readJobEventsSync(eventsPath) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return [];
  try {
    return fs
      .readFileSync(eventsPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Computes intrinsic (non-replay) token counts for a job on disk for use in
 * multi-turn session context replay accumulation.
 */
function computeJobIntrinsicTokensFromDisk(stateDir, jobId, memo = null) {
  if (!stateDir || !jobId) return { input_text_est: 0, vision_tokens_est: 0, output_est: 0 };
  if (memo && memo.has(jobId)) return memo.get(jobId);

  const jobDir = path.join(stateDir, "jobs", jobId);
  const stateFile = path.join(jobDir, "state.json");
  let result = { input_text_est: 0, vision_tokens_est: 0, output_est: 0 };

  if (fs.existsSync(stateFile)) {
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const promptFile = path.join(jobDir, "prompt.txt");
      const mdFile = path.join(jobDir, "result.md");
      const resFile = path.join(jobDir, "result.json");
      const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
      const resDoc = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, "utf8")) : null;
      const rawMd = resDoc?.markdown ?? (fs.existsSync(mdFile) ? fs.readFileSync(mdFile, "utf8") : "");
      const cleanMd = cleanExtractedMarkdown(rawMd || "");
      const provider = st?.provider || "gemini";
      const filePaths = Array.isArray(st?.files) ? st.files : [];
      const attachIo = inspectAttachmentsIo(filePaths, { provider });
      const inputTextEst =
        estimateTokensCjk200kHybridV2(prompt) +
        (attachIo.parsed_text_chars > 0 ? Math.max(1, Math.round(attachIo.parsed_text_chars * 0.45)) : 0);
      const outputEst = cleanMd.length > 0 ? estimateTokensCjk200kHybridV2(cleanMd) : 0;
      result = {
        input_text_est: inputTextEst,
        vision_tokens_est: attachIo.vision_tokens_est,
        output_est: outputEst,
      };
    } catch {
      // keep zero fallback
    }
  }

  if (memo) memo.set(jobId, result);
  return result;
}

function findPriorSessionJobIds(stateDir, jobId, state = null, sessionsOverride = null) {
  if (!stateDir) return { sessionId: null, priorJobIds: [] };
  const sessions = Array.isArray(sessionsOverride) ? sessionsOverride : readSessionsListSync(stateDir);
  if (sessions.length === 0) return { sessionId: null, priorJobIds: [] };

  let matchedSession = null;
  if (jobId) {
    matchedSession = sessions.find((s) => Array.isArray(s?.job_ids) && s.job_ids.includes(jobId)) || null;
  }
  const explicitSessionId = state?.session?.session_id || state?.session_id || null;
  const sessionRef = typeof state?.session_ref === "string" ? state.session_ref.trim() : "";

  if (!matchedSession && explicitSessionId) {
    matchedSession = sessions.find((s) => s?.session_id === explicitSessionId) || null;
  }
  if (!matchedSession && sessionRef) {
    matchedSession =
      sessions.find(
        (s) =>
          s?.session_id === sessionRef ||
          s?.conversation_id === sessionRef ||
          s?.conversation_url === sessionRef
      ) || null;
  }
  if (!matchedSession || !Array.isArray(matchedSession.job_ids)) {
    return { sessionId: explicitSessionId || null, priorJobIds: [] };
  }

  const ordered = matchedSession.job_ids.filter((id) => typeof id === "string" && id.trim());
  const idx = jobId ? ordered.indexOf(jobId) : -1;
  if (idx >= 0) {
    const prior = [];
    const seen = new Set([jobId]);
    for (let i = 0; i < idx; i += 1) {
      if (!seen.has(ordered[i])) {
        seen.add(ordered[i]);
        prior.push(ordered[i]);
      }
    }
    return { sessionId: matchedSession.session_id || null, priorJobIds: prior };
  }

  // Job not yet appended to sessions.json (e.g. running turn resuming a session):
  // include prior completed turns whose timestamp is not newer than this job.
  const thisCreatedMs = parseTsMs(state?.created_at);
  const prior = [];
  const seen = new Set(jobId ? [jobId] : []);
  for (const candId of ordered) {
    if (seen.has(candId)) continue;
    seen.add(candId);
    if (thisCreatedMs) {
      const candStateFile = path.join(stateDir, "jobs", candId, "state.json");
      try {
        const candSt = JSON.parse(fs.readFileSync(candStateFile, "utf8"));
        const candMs = parseTsMs(candSt?.created_at);
        if (candMs && candMs > thisCreatedMs) continue;
      } catch {
        // include if state unreadable
      }
    }
    prior.push(candId);
  }
  return { sessionId: matchedSession.session_id || null, priorJobIds: prior };
}

export function resolveSessionContextReplayTokens(
  stateDir,
  jobId,
  state = null,
  { sessions = null, intrinsicMemo = null } = {}
) {
  if (!stateDir) return 0;
  const { priorJobIds } = findPriorSessionJobIds(stateDir, jobId, state, sessions);
  if (priorJobIds.length === 0) return 0;
  let total = 0;
  for (const priorId of priorJobIds) {
    const t = computeJobIntrinsicTokensFromDisk(stateDir, priorId, intrinsicMemo);
    total += (t.input_text_est || 0) + (t.vision_tokens_est || 0) + (t.output_est || 0);
  }
  return total;
}

const THINKING_PLACEHOLDER_RE =
  /^(?:thinking(?:\s+it\s+through)?|reasoning|analyzing|正在思考|思考中|深度思考中?)\s*[.…]*$/i;

const ALWAYS_REASONING_MODEL_RE = /\b(?:neon|carbon|argon|r1|reasoner|o3|o4)\b/i;

function isThinkingPlaceholderText(raw) {
  const s = String(raw || "").trim();
  return Boolean(s && s.length <= 64 && THINKING_PLACEHOLDER_RE.test(s));
}

function isOpaqueReasoningRun(state = {}, modelLabel = "") {
  const th = String(state?.thinking ?? "").trim().toLowerCase();
  const thAct = String(state?.thinking_active ?? "").trim().toLowerCase();
  if (th === "off" || thAct === "off") return false;
  if (state?.mode === "task" || state?.mode === "deep_research") return true;
  if (ALWAYS_REASONING_MODEL_RE.test(String(modelLabel || ""))) return true;
  return false;
}

/**
 * Computes a RunSnapshot telemetry bundle from job state, prompt, markdown,
 * events.jsonl array, and citations. Strictly separates exact physical metrics
 * (io_exact, timing_ms) from estimated tokens (tokens_est) and estimated API
 * USD savings (cost_saved_est) with transparent per-component breakdown and
 * explicit exclusions (opaque_thinking, system_prompt).
 */
export function computeRunTelemetry({
  bootId = null,
  stateDir = null,
  state = {},
  prompt = "",
  markdown = "",
  events = [],
  citations = [],
  debugImages = [],
  contextReplayTokensEst = null,
  sessions = null,
  intrinsicMemo = null,
} = {}) {
  const evList = Array.isArray(events) ? events : [];
  const cleanMd = cleanExtractedMarkdown(markdown || "");
  const provider = state.provider || "gemini";

  let tsCreated = parseTsMs(state.created_at);
  let tsLaunch = null;
  let tsUploadStart = null;
  let tsUploadReady = null;
  let tsSubmitted = null;
  let tsFirstThinking = null;
  let tsFirstAnswer = null;
  let tsFirstSignal = null;
  let tsStabilityPassed = null;
  let tsCompleted = parseTsMs(state.completed_at);

  let uploadReadyCount = 0;
  let thinkingTextAccum = "";
  let sawThinkingSignal = false;
  let richVisualMeta = null;
  let lastSeq = evList.length;

  const alertsSet = new Set();
  if (state.search_quota_warning) alertsSet.add("SEARCH_QUOTA_ZERO");

  for (const ev of evList) {
    if (!ev || typeof ev !== "object") continue;
    const t = parseTsMs(ev.ts);
    if (!tsCreated && t) tsCreated = t;

    switch (ev.type) {
      case "EGO_BROWSER_LAUNCH":
        if (!tsLaunch && t) tsLaunch = t;
        break;
      case "UPLOAD_READY":
        if (t) tsUploadReady = t;
        uploadReadyCount = Number(ev.file_count ?? (Array.isArray(ev.files) ? ev.files.length : ev.count) ?? 0);
        break;
      case "PROMPT_SUBMITTED":
        if (t) tsSubmitted = t;
        break;
      case "THINKING_DELTA":
        sawThinkingSignal = true;
        if (!tsFirstThinking && t) tsFirstThinking = t;
        if (!tsFirstSignal && t) tsFirstSignal = t;
        if (typeof ev.delta === "string") thinkingTextAccum += ev.delta;
        else if (typeof ev.text === "string") thinkingTextAccum = ev.text;
        break;
      case "TEXT_DELTA":
      case "TEXT_SNAPSHOT": {
        const payload = typeof ev.delta === "string" ? ev.delta : typeof ev.text === "string" ? ev.text : "";
        if (!tsFirstSignal && t) tsFirstSignal = t;
        if (isThinkingPlaceholderText(payload)) {
          sawThinkingSignal = true;
          if (!tsFirstThinking && t) tsFirstThinking = t;
        } else if (!tsFirstAnswer && t) {
          tsFirstAnswer = t;
        }
        break;
      }
      case "STEP_UPDATE":
        if (!tsFirstSignal && t) tsFirstSignal = t;
        break;
      case "STABILITY_GATE_PASSED":
        if (t) tsStabilityPassed = t;
        break;
      case "DOM_FALLBACK_USED":
        alertsSet.add("DOM_FALLBACK");
        break;
      case "STATUS_WARNING":
        if (ev.code === "SEARCH_QUOTA_ZERO") alertsSet.add("SEARCH_QUOTA_ZERO");
        break;
      case "RICH_RENDER_CAPTURED":
        richVisualMeta = ev;
        if (ev.dpr_clamped) alertsSet.add("SNAPSHOT_DPR_CLAMPED");
        if (ev.tiled) alertsSet.add("SNAPSHOT_TILED");
        break;
      case "COMPLETED":
        if (t) tsCompleted = t;
        break;
      default:
        break;
    }
  }

  const filePaths = Array.isArray(state.files) ? state.files : [];
  const attachIo = inspectAttachmentsIo(filePaths, { provider });
  if (attachIo.unparsed_binary_count > 0) alertsSet.add("BINARY_ATTACHMENT_UNPARSED");

  const promptStr = String(prompt || "");
  const promptChars = promptStr.length || Number(state.prompt_chars || 0);
  const promptBytes = promptStr ? Buffer.byteLength(promptStr, "utf8") : promptChars;
  const answerChars = cleanMd.length;
  const answerBytes = Buffer.byteLength(cleanMd, "utf8");

  const rawModelForThinking = state.model_active || state.model || "";
  // Determine thinking visibility honestly (NEVER guess when opaque!)
  let thinkingVisibility = "none";
  let thinkingChars = null;
  let thinkingEst = null;
  if (thinkingTextAccum.trim().length > 0) {
    thinkingVisibility = "summary";
    thinkingChars = thinkingTextAccum.trim().length;
    thinkingEst = estimateTokensCjk200kHybridV2(thinkingTextAccum);
  } else if (
    state.thinking ||
    state.thinking_active ||
    sawThinkingSignal ||
    isOpaqueReasoningRun(state, rawModelForThinking)
  ) {
    thinkingVisibility = "opaque";
    thinkingChars = null;
    thinkingEst = null;
    alertsSet.add("OPAQUE_THINKING");
  }

  const nowMs = Date.now();
  const effectiveEndMs = tsCompleted || nowMs;
  const bootMs = diffMs(tsCreated, tsSubmitted ? (tsUploadReady ? Math.min(tsUploadReady, tsSubmitted) : tsSubmitted) : null);
  const uploadMs = attachIo.target_count > 0 ? diffMs(tsUploadStart || tsLaunch || tsCreated, tsUploadReady) : null;
  const ttftFirstSignalMs = diffMs(tsSubmitted, tsFirstSignal);
  const ttftFirstAnswerMs = diffMs(tsSubmitted, tsFirstAnswer);
  const thinkingMs = tsFirstThinking
    ? diffMs(tsFirstThinking, tsFirstAnswer || tsStabilityPassed || tsCompleted)
    : thinkingVisibility === "opaque" && tsSubmitted && tsFirstAnswer
      ? diffMs(tsSubmitted, tsFirstAnswer)
      : null;
  const streamEndMs = tsStabilityPassed || tsCompleted;
  const streamMs = diffMs(tsFirstAnswer || tsSubmitted, streamEndMs);
  const extractMs = diffMs(tsStabilityPassed, tsCompleted);
  const totalMs =
    diffMs(tsCreated, tsCompleted) ??
    (Number(state.elapsed_sec) > 0 ? Math.round(Number(state.elapsed_sec) * 1000) : diffMs(tsCreated, effectiveEndMs));

  const streamSec = streamMs && streamMs > 100 ? streamMs / 1000 : null;
  const exactCharsPerSec = streamSec && answerChars > 0 ? Number((answerChars / streamSec).toFixed(1)) : null;

  const inputTextEst =
    estimateTokensCjk200kHybridV2(promptStr) +
    (attachIo.parsed_text_chars > 0 ? Math.max(1, Math.round(attachIo.parsed_text_chars * 0.45)) : 0);
  const outputEst = answerChars > 0 ? estimateTokensCjk200kHybridV2(cleanMd) : 0;
  const visionTokensEst = attachIo.vision_tokens_est;
  const totalVisibleEst = inputTextEst + outputEst + (thinkingEst || 0);
  const estTokensPerSec = streamSec && outputEst > 0 ? Number((outputEst / streamSec).toFixed(1)) : null;

  // Multi-turn session context replay (100% full input rate)
  let replayTokens = 0;
  if (typeof contextReplayTokensEst === "number" && Number.isFinite(contextReplayTokensEst) && contextReplayTokensEst >= 0) {
    replayTokens = Math.round(contextReplayTokensEst);
  } else if (stateDir) {
    replayTokens = resolveSessionContextReplayTokens(stateDir, state.job_id || null, state, {
      sessions,
      intrinsicMemo,
    });
  }

  const totalBilledEst = inputTextEst + replayTokens + visionTokensEst + outputEst + (thinkingEst || 0);

  const effectiveStatus =
    state.status === "completed" && alertsSet.has("SEARCH_QUOTA_ZERO")
      ? "degraded"
      : state.status || "queued";

  const exclusions = ["system_prompt"];
  if (state.mode === "search" || state.mode === "deep_research") {
    exclusions.push("web_retrieval_context");
  }
  if (attachIo.unparsed_binary_count > 0) {
    exclusions.push("binary_attachments");
  }
  if (thinkingVisibility === "opaque") {
    exclusions.push("opaque_thinking");
  }

  const thinkingSignalLabel =
    provider === "deepseek"
      ? String(state.thinking_active || state.thinking || (thinkingVisibility !== "none" ? "on" : "")).trim()
      : "";
  const modelLabel = state.model_active || state.model || thinkingSignalLabel;
  const citationCount = Array.isArray(citations) ? citations.length : 0;
  const geminiTool = state.gemini_tool || state.geminiTool || null;

  const costSavedEst = computeEstimatedCostSaved({
    provider,
    modelLabel,
    inputTokensEst: inputTextEst,
    outputTokensEst: outputEst,
    thinkingTokensEst: thinkingEst || 0,
    contextReplayTokensEst: replayTokens,
    visionTokensEst,
    visionImageCount: attachIo.image_count,
    visionPdfTokensEst: attachIo.vision_pdf_tokens_est,
    mode: state.mode || "standard",
    status: effectiveStatus,
    alerts: Array.from(alertsSet),
    citationCount,
    geminiTool,
    exclusions,
    stateDir,
  });

  const hasGfmTable = detectHasGfmTable(cleanMd);
  const snapshotFiles = (Array.isArray(debugImages) ? debugImages : []).filter((f) =>
    /^turn-render(?:-tile-\d+)?\.png$/.test(f)
  );
  if (state.turn_render_png && !snapshotFiles.includes(state.turn_render_png)) {
    snapshotFiles.unshift(state.turn_render_png);
  }
  const richVisualCount = Number(richVisualMeta?.rich_visual_count ?? 0);
  const detectedVisuals = Array.isArray(richVisualMeta?.detected_visuals) ? richVisualMeta.detected_visuals : [];
  const recommendRichView = Boolean(snapshotFiles.length > 0 && (richVisualCount > 0 || detectedVisuals.length > 0));

  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    boot_id: bootId,
    run_id: state.job_id || null,
    batch_id: state.meta?.batch_id || null,
    seq: lastSeq,
    provider,
    model: state.model || null,
    model_active: state.model_active || null,
    mode: state.mode || "standard",
    gemini_tool: geminiTool,
    status: effectiveStatus,
    alerts: Array.from(alertsSet),
    cost_saved_est: costSavedEst,
    saved_usd_est: costSavedEst.usd,
    io_exact: {
      prompt_chars: promptChars,
      prompt_bytes: promptBytes,
      attachments: {
        target_count: attachIo.target_count,
        ready_count: uploadReadyCount || (state.status === "completed" ? attachIo.target_count : 0),
        total_bytes: attachIo.total_bytes,
        parsed_text_chars: attachIo.parsed_text_chars,
        binary_count: attachIo.binary_count,
        unparsed_binary_count: attachIo.unparsed_binary_count,
        image_count: attachIo.image_count,
        pdf_count: attachIo.pdf_count,
        vision_tokens_est: visionTokensEst,
        items: attachIo.items,
      },
      answer_chars: answerChars,
      answer_bytes: answerBytes,
      thinking_chars: thinkingChars,
      thinking_visibility: thinkingVisibility,
      citation_count: citationCount,
      rich_visual_count: richVisualCount,
      extraction_method:
        state.extraction_mode === "clipboard_hook"
          ? "clipboard_md"
          : state.extraction_mode === "dom_fallback"
            ? "dom_fallback"
            : "unknown",
      exact_chars_per_sec: exactCharsPerSec,
    },
    timing_ms: {
      boot_ms: bootMs,
      upload_ms: uploadMs,
      ttft_first_signal_ms: ttftFirstSignalMs,
      ttft_first_answer_ms: ttftFirstAnswerMs,
      thinking_ms: thinkingMs,
      stream_ms: streamMs,
      extract_ms: extractMs,
      total_ms: totalMs,
      poll_jitter_ms: state.mode === "deep_research" ? 1500 : 350,
    },
    tokens_est: {
      is_estimated: true,
      estimator: TOKEN_ESTIMATOR_ID,
      input_text_est: inputTextEst,
      context_replay_tokens_est: replayTokens,
      vision_tokens_est: visionTokensEst,
      thinking_est: thinkingEst,
      output_est: outputEst,
      total_visible_est: totalVisibleEst,
      total_billed_est: totalBilledEst,
      est_tokens_per_sec: estTokensPerSec,
      exclusions,
    },
    fidelity: {
      has_gfm_table: hasGfmTable,
      detected_visuals: detectedVisuals,
      recommend_rich_view: recommendRichView,
      snapshot: {
        ready: snapshotFiles.length > 0,
        files: snapshotFiles,
        tile_count: snapshotFiles.length,
        width: richVisualMeta?.width ?? null,
        height: richVisualMeta?.height ?? null,
        dpr_clamped: Boolean(richVisualMeta?.dpr_clamped),
      },
    },
  };
}

export function getTelemetryLedgerPath(stateDir) {
  return path.join(stateDir, "telemetry-ledger.jsonl");
}

export function appendTelemetryLedger(stateDir, telemetry) {
  if (!stateDir || !telemetry || !telemetry.run_id) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const costInfo =
      telemetry.cost_saved_est ||
      computeEstimatedCostSaved({
        provider: telemetry.provider,
        modelLabel: telemetry.model_active || telemetry.model || "",
        inputTokensEst: telemetry.tokens_est?.input_text_est ?? 0,
        outputTokensEst: telemetry.tokens_est?.output_est ?? 0,
        thinkingTokensEst: telemetry.tokens_est?.thinking_est ?? 0,
        contextReplayTokensEst: telemetry.tokens_est?.context_replay_tokens_est ?? 0,
        visionTokensEst: telemetry.tokens_est?.vision_tokens_est ?? 0,
        visionImageCount: telemetry.io_exact?.attachments?.image_count ?? 0,
        mode: telemetry.mode || "standard",
        status: telemetry.status || "completed",
        alerts: telemetry.alerts || [],
        citationCount: telemetry.io_exact?.citation_count ?? 0,
        geminiTool: telemetry.gemini_tool || null,
        exclusions: telemetry.tokens_est?.exclusions || null,
        stateDir,
      });
    const bd = costInfo.breakdown || {};
    const row = {
      ts: new Date().toISOString(),
      schema_version: TELEMETRY_SCHEMA_VERSION,
      cost_breakdown_v2: true,
      run_id: telemetry.run_id,
      provider: telemetry.provider,
      model: telemetry.model_active || telemetry.model || null,
      pricing_model: costInfo.pricing_model,
      pricing_source: costInfo.pricing_source || null,
      pricing_synced_at: costInfo.pricing_synced_at || null,
      saved_usd_est:
        typeof telemetry.saved_usd_est === "number" && Number.isFinite(telemetry.saved_usd_est)
          ? roundUsd(telemetry.saved_usd_est, 4)
          : costInfo.usd,
      cost_breakdown: {
        text_input_usd: bd.text_input_usd ?? 0,
        text_output_usd: bd.text_output_usd ?? 0,
        context_replay_usd: bd.context_replay_usd ?? 0,
        context_replay_tokens_est: bd.context_replay_tokens_est ?? 0,
        vision_usd: bd.vision_usd ?? 0,
        vision_tokens_est: bd.vision_tokens_est ?? 0,
        surcharge_usd: bd.surcharge_usd ?? 0,
        surcharge_items: Array.isArray(bd.surcharge_items) ? bd.surcharge_items : [],
      },
      mode: telemetry.mode,
      gemini_tool: telemetry.gemini_tool || null,
      status: telemetry.status,
      alerts: telemetry.alerts || [],
      prompt_chars: telemetry.io_exact?.prompt_chars ?? 0,
      prompt_bytes: telemetry.io_exact?.prompt_bytes ?? 0,
      attachment_count: telemetry.io_exact?.attachments?.target_count ?? 0,
      attachment_bytes: telemetry.io_exact?.attachments?.total_bytes ?? 0,
      image_count: telemetry.io_exact?.attachments?.image_count ?? 0,
      answer_chars: telemetry.io_exact?.answer_chars ?? 0,
      answer_bytes: telemetry.io_exact?.answer_bytes ?? 0,
      thinking_chars: telemetry.io_exact?.thinking_chars ?? null,
      citation_count: telemetry.io_exact?.citation_count ?? 0,
      ttft_ms: telemetry.timing_ms?.ttft_first_answer_ms ?? telemetry.timing_ms?.ttft_first_signal_ms ?? null,
      stream_ms: telemetry.timing_ms?.stream_ms ?? null,
      total_ms: telemetry.timing_ms?.total_ms ?? null,
      input_text_est: telemetry.tokens_est?.input_text_est ?? 0,
      context_replay_tokens_est: telemetry.tokens_est?.context_replay_tokens_est ?? 0,
      vision_tokens_est: telemetry.tokens_est?.vision_tokens_est ?? 0,
      thinking_est: telemetry.tokens_est?.thinking_est ?? null,
      output_est: telemetry.tokens_est?.output_est ?? 0,
      total_visible_est: telemetry.tokens_est?.total_visible_est ?? 0,
      est_tokens_per_sec: telemetry.tokens_est?.est_tokens_per_sec ?? null,
      exact_chars_per_sec: telemetry.io_exact?.exact_chars_per_sec ?? null,
    };
    fs.appendFileSync(getTelemetryLedgerPath(stateDir), JSON.stringify(row) + "\n", "utf8");
  } catch {
    // non-fatal ledger append
  }
}

function avgNullSafe(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  return Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(1));
}

function createEmptyBreakdownAccumulator() {
  return {
    text_input_usd: 0,
    text_output_usd: 0,
    context_replay_usd: 0,
    context_replay_tokens_est: 0,
    vision_usd: 0,
    vision_tokens_est: 0,
    surcharge_usd: 0,
    surcharge_counts: {},
  };
}

function addBreakdownToAcc(acc, bd) {
  if (!bd || typeof bd !== "object") return;
  acc.text_input_usd += Number(bd.text_input_usd) || 0;
  acc.text_output_usd += Number(bd.text_output_usd) || 0;
  acc.context_replay_usd += Number(bd.context_replay_usd) || 0;
  acc.context_replay_tokens_est += Number(bd.context_replay_tokens_est) || 0;
  acc.vision_usd += Number(bd.vision_usd) || 0;
  acc.vision_tokens_est += Number(bd.vision_tokens_est) || 0;
  acc.surcharge_usd += Number(bd.surcharge_usd) || 0;
  if (Array.isArray(bd.surcharge_items)) {
    for (const it of bd.surcharge_items) {
      if (it && it.code) {
        acc.surcharge_counts[it.code] = (acc.surcharge_counts[it.code] || 0) + 1;
      }
    }
  }
}

function finalizeBreakdownAcc(acc) {
  return {
    text_input_usd: roundUsd(acc.text_input_usd, 4),
    text_output_usd: roundUsd(acc.text_output_usd, 4),
    context_replay_usd: roundUsd(acc.context_replay_usd, 4),
    context_replay_tokens_est: Math.round(acc.context_replay_tokens_est),
    vision_usd: roundUsd(acc.vision_usd, 4),
    vision_tokens_est: Math.round(acc.vision_tokens_est),
    surcharge_usd: roundUsd(acc.surcharge_usd, 4),
    surcharge_counts: { ...acc.surcharge_counts },
  };
}

function buildBucketSummary(rows, pricingMetaCompact) {
  const byProvider = {};
  const totalBreakdown = createEmptyBreakdownAccumulator();
  let totalInputEst = 0;
  let totalOutputEst = 0;
  let totalThinkingEst = 0;
  let totalReplayEst = 0;
  let totalVisionEst = 0;
  let totalSavedUsd = 0;
  let totalPromptChars = 0;
  let totalAnswerChars = 0;
  let totalAttachmentBytes = 0;
  let totalAttachments = 0;
  let totalCitations = 0;
  let completedRuns = 0;
  let degradedRuns = 0;
  let failedRuns = 0;
  const ttftVals = [];
  const totalMsVals = [];
  const tpsVals = [];
  const cpsVals = [];

  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const p = r.provider || "unknown";
    if (!byProvider[p]) {
      byProvider[p] = {
        runs: 0,
        completed: 0,
        input_est: 0,
        output_est: 0,
        context_replay_tokens_est: 0,
        vision_tokens_est: 0,
        total_est: 0,
        saved_usd_est: 0,
        cost_breakdown: createEmptyBreakdownAccumulator(),
        answer_chars: 0,
        ttft_vals: [],
        total_ms_vals: [],
      };
    }
    const bp = byProvider[p];
    bp.runs += 1;
    if (r.status === "completed") { completedRuns += 1; bp.completed += 1; }
    else if (r.status === "degraded") { degradedRuns += 1; bp.completed += 1; }
    else if (r.status && r.status !== "aborted") { failedRuns += 1; }

    const inEst = Number(r.input_text_est) || 0;
    const outEst = Number(r.output_est) || 0;
    const thEst = typeof r.thinking_est === "number" && Number.isFinite(r.thinking_est) ? r.thinking_est : 0;
    const bd = r.cost_breakdown || null;
    const replayEst = Number(bd?.context_replay_tokens_est ?? r.context_replay_tokens_est) || 0;
    const visionEst = Number(bd?.vision_tokens_est ?? r.vision_tokens_est) || 0;
    const rowSavedUsd = Number(r.saved_usd_est) || 0;

    totalInputEst += inEst;
    totalOutputEst += outEst;
    totalThinkingEst += thEst;
    totalReplayEst += replayEst;
    totalVisionEst += visionEst;
    totalSavedUsd += rowSavedUsd;
    addBreakdownToAcc(totalBreakdown, bd);

    totalPromptChars += Number(r.prompt_chars) || 0;
    totalAnswerChars += Number(r.answer_chars) || 0;
    totalAttachmentBytes += Number(r.attachment_bytes) || 0;
    totalAttachments += Number(r.attachment_count) || 0;
    totalCitations += Number(r.citation_count) || 0;

    bp.input_est += inEst;
    bp.output_est += outEst;
    bp.context_replay_tokens_est += replayEst;
    bp.vision_tokens_est += visionEst;
    bp.total_est += inEst + outEst + thEst;
    bp.saved_usd_est += rowSavedUsd;
    addBreakdownToAcc(bp.cost_breakdown, bd);
    bp.answer_chars += Number(r.answer_chars) || 0;

    if (typeof r.ttft_ms === "number" && Number.isFinite(r.ttft_ms)) {
      ttftVals.push(r.ttft_ms);
      bp.ttft_vals.push(r.ttft_ms);
    }
    if (typeof r.total_ms === "number" && Number.isFinite(r.total_ms)) {
      totalMsVals.push(r.total_ms);
      bp.total_ms_vals.push(r.total_ms);
    }
    if (typeof r.est_tokens_per_sec === "number" && Number.isFinite(r.est_tokens_per_sec)) {
      tpsVals.push(r.est_tokens_per_sec);
    }
    if (typeof r.exact_chars_per_sec === "number" && Number.isFinite(r.exact_chars_per_sec)) {
      cpsVals.push(r.exact_chars_per_sec);
    }
  }

  const providersClean = {};
  for (const [k, bp] of Object.entries(byProvider)) {
    providersClean[k] = {
      runs: bp.runs,
      completed: bp.completed,
      input_est: bp.input_est,
      output_est: bp.output_est,
      context_replay_tokens_est: bp.context_replay_tokens_est,
      vision_tokens_est: bp.vision_tokens_est,
      total_est: bp.total_est,
      saved_usd_est: roundUsd(bp.saved_usd_est, 4),
      cost_breakdown: finalizeBreakdownAcc(bp.cost_breakdown),
      answer_chars: bp.answer_chars,
      avg_ttft_ms: avgNullSafe(bp.ttft_vals),
      avg_total_ms: avgNullSafe(bp.total_ms_vals),
    };
  }

  return {
    runs: rows.length,
    completed: completedRuns,
    degraded: degradedRuns,
    failed: failedRuns,
    saved_usd_est: roundUsd(totalSavedUsd, 4),
    cost_breakdown: finalizeBreakdownAcc(totalBreakdown),
    pricing_meta: pricingMetaCompact,
    tokens_est: {
      is_estimated: true,
      estimator: TOKEN_ESTIMATOR_ID,
      input_text_est: totalInputEst,
      context_replay_tokens_est: totalReplayEst,
      vision_tokens_est: totalVisionEst,
      thinking_est: totalThinkingEst,
      output_est: totalOutputEst,
      total_visible_est: totalInputEst + totalOutputEst + totalThinkingEst,
      total_billed_est: totalInputEst + totalReplayEst + totalVisionEst + totalOutputEst + totalThinkingEst,
    },
    io_exact: {
      prompt_chars: totalPromptChars,
      answer_chars: totalAnswerChars,
      attachment_count: totalAttachments,
      attachment_bytes: totalAttachmentBytes,
      citation_count: totalCitations,
    },
    timing_avg_ms: {
      ttft_ms: avgNullSafe(ttftVals),
      total_ms: avgNullSafe(totalMsVals),
    },
    speed_avg: {
      est_tokens_per_sec: avgNullSafe(tpsVals),
      exact_chars_per_sec: avgNullSafe(cpsVals),
    },
    by_provider: providersClean,
  };
}

function buildRowFromDiskJob(stateDir, jobId, existingRow, sessions, intrinsicMemo) {
  const jobDir = path.join(stateDir, "jobs", jobId);
  const stateFile = path.join(jobDir, "state.json");
  if (!fs.existsSync(stateFile)) return null;
  const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  if (!st || !st.job_id) return null;

  const promptFile = path.join(jobDir, "prompt.txt");
  const mdFile = path.join(jobDir, "result.md");
  const resFile = path.join(jobDir, "result.json");
  const eventsFile = path.join(jobDir, "events.jsonl");

  const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
  const resDoc = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, "utf8")) : null;
  const md = resDoc?.markdown ?? (fs.existsSync(mdFile) ? fs.readFileSync(mdFile, "utf8") : "");
  const events = readJobEventsSync(eventsFile);
  const citations = Array.isArray(resDoc?.citations) ? resDoc.citations : [];

  const tel = computeRunTelemetry({
    stateDir,
    state: {
      ...st,
      gemini_tool: resDoc?.gemini_tool ?? resDoc?.geminiTool ?? st.gemini_tool ?? st.geminiTool ?? null,
    },
    prompt,
    markdown: md,
    events,
    citations,
    sessions,
    intrinsicMemo,
  });

  // Prime memo with this job's intrinsic tokens so later turns in the same session avoid re-reading
  intrinsicMemo.set(jobId, {
    input_text_est: tel.tokens_est.input_text_est,
    vision_tokens_est: tel.tokens_est.vision_tokens_est,
    output_est: tel.tokens_est.output_est,
  });

  return {
    ts: existingRow?.ts || st.completed_at || st.created_at || new Date().toISOString(),
    schema_version: TELEMETRY_SCHEMA_VERSION,
    cost_breakdown_v2: true,
    run_id: st.job_id,
    provider: st.provider || existingRow?.provider || "gemini",
    model: st.model_active || st.model || existingRow?.model || null,
    pricing_model: tel.cost_saved_est.pricing_model,
    pricing_source: tel.cost_saved_est.pricing_source,
    pricing_synced_at: tel.cost_saved_est.pricing_synced_at,
    saved_usd_est: tel.saved_usd_est,
    cost_breakdown: tel.cost_saved_est.breakdown,
    cost_saved_est: tel.cost_saved_est,
    mode: st.mode || existingRow?.mode || "standard",
    gemini_tool: tel.gemini_tool,
    status: tel.status,
    alerts: tel.alerts,
    prompt_chars: tel.io_exact.prompt_chars,
    prompt_bytes: tel.io_exact.prompt_bytes,
    attachment_count: tel.io_exact.attachments.target_count,
    attachment_bytes: tel.io_exact.attachments.total_bytes,
    image_count: tel.io_exact.attachments.image_count,
    answer_chars: tel.io_exact.answer_chars,
    answer_bytes: tel.io_exact.answer_bytes,
    thinking_chars: tel.io_exact.thinking_chars,
    citation_count: tel.io_exact.citation_count,
    ttft_ms: existingRow?.ttft_ms ?? tel.timing_ms.ttft_first_answer_ms ?? tel.timing_ms.ttft_first_signal_ms,
    stream_ms: existingRow?.stream_ms ?? tel.timing_ms.stream_ms,
    total_ms: existingRow?.total_ms ?? tel.timing_ms.total_ms,
    input_text_est: tel.tokens_est.input_text_est,
    context_replay_tokens_est: tel.tokens_est.context_replay_tokens_est,
    vision_tokens_est: tel.tokens_est.vision_tokens_est,
    thinking_est: tel.tokens_est.thinking_est,
    output_est: tel.tokens_est.output_est,
    total_visible_est: tel.tokens_est.total_visible_est,
    est_tokens_per_sec: existingRow?.est_tokens_per_sec ?? tel.tokens_est.est_tokens_per_sec,
    exact_chars_per_sec: existingRow?.exact_chars_per_sec ?? tel.io_exact.exact_chars_per_sec,
  };
}

function enrichOrRepriceLedgerRow(row, stateDir, sessions, intrinsicMemo) {
  const provider = row.provider || "gemini";
  const inEst = Number(row.input_text_est) || 0;
  const outEst = Number(row.output_est) || 0;
  const thEst = typeof row.thinking_est === "number" && Number.isFinite(row.thinking_est) ? row.thinking_est : 0;

  let replayTok = Number(row.cost_breakdown?.context_replay_tokens_est ?? row.context_replay_tokens_est) || 0;
  if (!row.cost_breakdown_v2 && replayTok === 0 && row.run_id && stateDir) {
    replayTok = resolveSessionContextReplayTokens(stateDir, row.run_id, null, { sessions, intrinsicMemo });
  }

  let visionTok = Number(row.cost_breakdown?.vision_tokens_est ?? row.vision_tokens_est) || 0;
  let imageCount = Number(row.image_count) || 0;
  // Fallback estimation for orphaned legacy rows whose job dir was deleted, if binary attachment bytes exist
  if (!row.cost_breakdown_v2 && visionTok === 0 && Number(row.attachment_count) > 0 && Number(row.attachment_bytes) > 10_000) {
    const prov = String(provider).toLowerCase();
    const perImg = prov === "deepseek" ? 512 : prov === "chatgpt" ? 425 : 258;
    imageCount = Math.max(1, Number(row.attachment_count));
    visionTok = imageCount * perImg;
  }

  const costInfo = computeEstimatedCostSaved({
    provider,
    modelLabel: row.model || row.pricing_model || "",
    inputTokensEst: inEst,
    outputTokensEst: outEst,
    thinkingTokensEst: thEst,
    contextReplayTokensEst: replayTok,
    visionTokensEst: visionTok,
    visionImageCount: imageCount,
    mode: row.mode || "standard",
    status: row.status || "completed",
    alerts: Array.isArray(row.alerts) ? row.alerts : [],
    citationCount: Number(row.citation_count) || 0,
    geminiTool: row.gemini_tool || null,
    stateDir,
  });

  return {
    ...row,
    cost_breakdown_v2: true,
    pricing_model: costInfo.pricing_model,
    pricing_source: costInfo.pricing_source,
    pricing_synced_at: costInfo.pricing_synced_at,
    saved_usd_est: costInfo.usd,
    cost_breakdown: costInfo.breakdown,
    cost_saved_est: costInfo,
    context_replay_tokens_est: costInfo.breakdown.context_replay_tokens_est,
    vision_tokens_est: costInfo.breakdown.vision_tokens_est,
  };
}

function buildHourly24hBuckets(rows, nowDate = new Date()) {
  const currentHourStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    nowDate.getHours(),
    0,
    0,
    0
  );
  const HOUR_MS = 3_600_000;
  const windowStartMs = currentHourStart.getTime() - 23 * HOUR_MS;
  const windowEndMs = currentHourStart.getTime() + HOUR_MS;

  const buckets = [];
  for (let i = 0; i < 24; i += 1) {
    const startMs = windowStartMs + i * HOUR_MS;
    const d = new Date(startMs);
    const hourLabel = `${String(d.getHours()).padStart(2, "0")}:00`;
    buckets.push({
      hour_label: hourLabel,
      hour_iso: d.toISOString(),
      total_runs: 0,
      total_tokens_est: 0,
      saved_usd_est: 0,
      by_provider: {
        gemini: { runs: 0, tokens_est: 0, saved_usd_est: 0 },
        chatgpt: { runs: 0, tokens_est: 0, saved_usd_est: 0 },
        deepseek: { runs: 0, tokens_est: 0, saved_usd_est: 0 },
      },
    });
  }

  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const ms = parseTsMs(r.ts);
    if (!ms || ms < windowStartMs || ms >= windowEndMs) continue;
    const idx = Math.floor((ms - windowStartMs) / HOUR_MS);
    if (idx < 0 || idx >= 24) continue;

    const bucket = buckets[idx];
    const inEst = Number(r.input_text_est) || 0;
    const outEst = Number(r.output_est) || 0;
    const thEst = typeof r.thinking_est === "number" && Number.isFinite(r.thinking_est) ? r.thinking_est : 0;
    const sumTok = inEst + outEst + thEst;
    const rowTokens = sumTok > 0 ? sumTok : (Number(r.total_visible_est) || 0);
    const rowSaved = Number(r.saved_usd_est) || 0;

    bucket.total_runs += 1;
    bucket.total_tokens_est += rowTokens;
    bucket.saved_usd_est += rowSaved;

    const rawProv = String(r.provider || "").trim().toLowerCase();
    const prov = rawProv.startsWith("gemini") ? "gemini" : rawProv;
    if (prov === "gemini" || prov === "chatgpt" || prov === "deepseek") {
      const bp = bucket.by_provider[prov];
      bp.runs += 1;
      bp.tokens_est += rowTokens;
      bp.saved_usd_est += rowSaved;
    }
  }

  for (const b of buckets) {
    b.total_tokens_est = Math.round(b.total_tokens_est);
    b.saved_usd_est = roundUsd(b.saved_usd_est, 4);
    for (const p of ["gemini", "chatgpt", "deepseek"]) {
      b.by_provider[p].tokens_est = Math.round(b.by_provider[p].tokens_est);
      b.by_provider[p].saved_usd_est = roundUsd(b.by_provider[p].saved_usd_est, 4);
    }
  }

  return buckets;
}

export function summarizeTelemetryLedger(stateDir, { scope = "all_time", includeRunIndex = false } = {}) {
  const ledgerPath = getTelemetryLedgerPath(stateDir);
  const pricingMetaFull = getPricingMeta(stateDir);
  const pricingMetaCompact = {
    source: pricingMetaFull.source,
    source_label: pricingMetaFull.source_label,
    synced_at: pricingMetaFull.synced_at,
    cache_loaded: pricingMetaFull.cache_loaded,
    has_env_override: pricingMetaFull.has_env_override,
  };

  const sessions = readSessionsListSync(stateDir);
  const intrinsicMemo = new Map();
  const ledgerByRunId = new Map();

  if (fs.existsSync(ledgerPath)) {
    try {
      const lines = fs.readFileSync(ledgerPath, "utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && obj.run_id) ledgerByRunId.set(obj.run_id, obj);
        } catch {
          // skip corrupt line
        }
      }
    } catch {
      // ignore read errors
    }
  }

  const byRunId = new Map();

  // Full historical backfill & recalculation across ALL job dirs (no .slice(-80) cap!)
  const jobsRoot = path.join(stateDir, "jobs");
  const diskJobIds = new Set();
  if (fs.existsSync(jobsRoot)) {
    try {
      const dirs = fs.readdirSync(jobsRoot).sort();
      for (const jobId of dirs) {
        diskJobIds.add(jobId);
        const existing = ledgerByRunId.get(jobId) || null;
        // Recompute from disk if not in ledger OR if legacy row (lacks cost_breakdown_v2)
        // OR if pricing source/sync changed since the row was written.
        const needsDiskRecalc =
          !existing ||
          !existing.cost_breakdown_v2 ||
          existing.pricing_source !== pricingMetaCompact.source ||
          (existing.pricing_synced_at || null) !== (pricingMetaCompact.synced_at || null);

        if (needsDiskRecalc) {
          try {
            const diskRow = buildRowFromDiskJob(stateDir, jobId, existing, sessions, intrinsicMemo);
            if (diskRow) {
              byRunId.set(jobId, diskRow);
              continue;
            }
          } catch {
            // fall through to ledger enrichment if job dir is corrupt
          }
        }
        if (existing) {
          byRunId.set(jobId, enrichOrRepriceLedgerRow(existing, stateDir, sessions, intrinsicMemo));
        }
      }
    } catch {
      // ignore jobsRoot scan errors
    }
  }

  // Enrich any ledger rows whose job dirs are no longer on disk (or pure-ledger test fixtures)
  for (const [runId, existing] of ledgerByRunId.entries()) {
    if (byRunId.has(runId)) continue;
    byRunId.set(runId, enrichOrRepriceLedgerRow(existing, stateDir, sessions, intrinsicMemo));
  }

  const allRows = Array.from(byRunId.values());
  const nowDate = new Date();
  const nowMs = nowDate.getTime();
  const sevenDaysAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const todayLocal = nowDate.toLocaleDateString("en-CA");
  const todayRows = allRows.filter((r) => {
    const ms = parseTsMs(r.ts);
    if (!ms) return false;
    return new Date(ms).toLocaleDateString("en-CA") === todayLocal;
  });
  const last7dRows = allRows.filter((r) => {
    const ms = parseTsMs(r.ts);
    return Boolean(ms && ms >= sevenDaysAgoMs);
  });

  const todaySummary = buildBucketSummary(todayRows, pricingMetaCompact);
  const last7dSummary = buildBucketSummary(last7dRows, pricingMetaCompact);
  const allTimeSummary = buildBucketSummary(allRows, pricingMetaCompact);
  const hourly24h = buildHourly24hBuckets(allRows, nowDate);

  const result = {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    estimator: TOKEN_ESTIMATOR_ID,
    disclaimer: COST_SAVED_DISCLAIMER,
    pricing_meta: pricingMetaFull,
    scope,
    today: todaySummary,
    last_7d: last7dSummary,
    all_time: allTimeSummary,
    hourly_24h: hourly24h,
    by_provider: allTimeSummary.by_provider,
  };

  if (includeRunIndex) {
    const runIndex = {};
    for (const [id, row] of byRunId.entries()) {
      runIndex[id] = {
        saved_usd_est: row.saved_usd_est,
        cost_breakdown: row.cost_breakdown,
        cost_saved_est: row.cost_saved_est || null,
        pricing_model: row.pricing_model || null,
        pricing_source: row.pricing_source || pricingMetaCompact.source,
      };
    }
    result.run_index = runIndex;
  }

  return result;
}
