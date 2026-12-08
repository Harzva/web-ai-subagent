import fs from "node:fs";
import path from "node:path";
import { cleanExtractedMarkdown } from "./clipboard-hook.mjs";

export const TELEMETRY_SCHEMA_VERSION = "1.0";
export const TOKEN_ESTIMATOR_ID = "cjk_200k_hybrid_v2";

export const COST_SAVED_DISCLAIMER =
  "按 2026-12 公开 API 付费价估算（网页订阅实付 $0，不含平台内部系统提示词）";

/**
 * 2026-12 public paid-tier reference rates (USD per 1M tokens).
 * Overrideable at runtime via `process.env.WAR_PRICING_OVERRIDES_JSON`.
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
});

function getEffectivePricingTable() {
  const raw = process.env.WAR_PRICING_OVERRIDES_JSON;
  if (!raw || !String(raw).trim()) return API_PRICING_PER_1M;
  try {
    const overrides = JSON.parse(String(raw));
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
      return API_PRICING_PER_1M;
    }
    const merged = { ...API_PRICING_PER_1M };
    for (const [k, v] of Object.entries(overrides)) {
      if (!v || typeof v !== "object") continue;
      const base = merged[k] || { input: 0, output: 0, label: k };
      const input = Number(v.input);
      const output = Number(v.output);
      merged[k] = {
        input: Number.isFinite(input) && input >= 0 ? input : base.input,
        output: Number.isFinite(output) && output >= 0 ? output : base.output,
        label: typeof v.label === "string" && v.label.trim() ? v.label.trim() : base.label,
      };
    }
    return merged;
  } catch {
    return API_PRICING_PER_1M;
  }
}

export function resolvePricingProfile(provider = "gemini", modelLabel = "") {
  const table = getEffectivePricingTable();
  const prov = String(provider || "").trim().toLowerCase();
  const label = String(modelLabel || "").trim().toLowerCase();

  let key = "gemini-4-hydrogen";
  if (prov === "deepseek" || label.includes("deepseek")) {
    if (/(?:r1|reasoner|deepthink|思考|\bhigh\b|\bmedium\b|\blow\b|\bon\b)/i.test(label)) {
      key = "deepseek-r1";
    } else {
      key = "deepseek-v3";
    }
  } else if (prov === "chatgpt" || label.includes("chatgpt") || /\bgpt[-_\s]?\d/i.test(label)) {
    key = "chatgpt";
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

  const entry = table[key] || API_PRICING_PER_1M["gemini-4-hydrogen"];
  return {
    key,
    label: entry.label,
    input: Number(entry.input),
    output: Number(entry.output),
  };
}

export function computeEstimatedCostSaved({
  provider = "gemini",
  modelLabel = "",
  inputTokensEst = 0,
  outputTokensEst = 0,
  thinkingTokensEst = 0,
} = {}) {
  const profile = resolvePricingProfile(provider, modelLabel);
  const inTok = Math.max(0, Number(inputTokensEst) || 0);
  const outTok = Math.max(0, Number(outputTokensEst) || 0);
  const thTok = Math.max(0, Number(thinkingTokensEst) || 0);

  const inputUsd = (inTok / 1e6) * profile.input;
  const outputUsd = ((outTok + thTok) / 1e6) * profile.output;
  const usd = Number((inputUsd + outputUsd).toFixed(4));

  return {
    is_estimated: true,
    usd,
    input_usd: Number(inputUsd.toFixed(4)),
    output_usd: Number(outputUsd.toFixed(4)),
    pricing_model: profile.key,
    pricing_label: profile.label,
    rates_per_1m: {
      input: profile.input,
      output: profile.output,
    },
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

/**
 * Calibrated zero-dependency heuristic token estimator for modern 200k-256k vocab
 * tokenizers (o200k_base / Gemini 4 256k).
 *
 * - CJK ideographs & Kana/Hangul: ~0.78 tokens/char (avoids legacy cl100k 1.45x inflation)
 * - ASCII alphanumeric runs: ~0.26 tokens/char (weighted by word boundaries)
 * - Punctuation / symbols / code delimiters: ~0.48 tokens/char
 * - Whitespace runs: ~0.12 tokens/char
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

export function inspectAttachmentsIo(filePaths = []) {
  const list = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim()) : [];
  let totalBytes = 0;
  let parsedTextChars = 0;
  let binaryCount = 0;
  let textCount = 0;
  const items = [];

  for (const fp of list) {
    const ext = path.extname(fp).toLowerCase();
    const isText = TEXT_ATTACHMENT_EXTS.has(ext);
    let bytes = 0;
    let chars = 0;
    try {
      const st = fs.statSync(fp);
      if (st.isFile()) {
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
    items.push({
      name: path.basename(fp),
      bytes,
      kind: isText ? "text" : "binary",
      parsed_chars: isText ? chars : null,
    });
  }

  return {
    target_count: list.length,
    total_bytes: totalBytes,
    parsed_text_chars: parsedTextChars,
    text_count: textCount,
    binary_count: binaryCount,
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

/**
 * Computes a RunSnapshotV1 telemetry bundle from job state, prompt, markdown,
 * events.jsonl array, and citations. Strictly separates exact physical metrics
 * (io_exact, timing_ms) from estimated tokens (tokens_est) and estimated API
 * USD savings (cost_saved_est) with explicit exclusions.
 */
export function computeRunTelemetry({
  bootId = null,
  state = {},
  prompt = "",
  markdown = "",
  events = [],
  citations = [],
  debugImages = [],
} = {}) {
  const evList = Array.isArray(events) ? events : [];
  const cleanMd = cleanExtractedMarkdown(markdown || "");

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
      case "TEXT_SNAPSHOT":
        if (!tsFirstSignal && t) tsFirstSignal = t;
        if (!tsFirstAnswer && t) tsFirstAnswer = t;
        break;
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
  const attachIo = inspectAttachmentsIo(filePaths);
  if (attachIo.binary_count > 0) alertsSet.add("BINARY_ATTACHMENT_UNPARSED");

  const promptStr = String(prompt || "");
  const promptChars = promptStr.length || Number(state.prompt_chars || 0);
  const promptBytes = promptStr ? Buffer.byteLength(promptStr, "utf8") : promptChars;
  const answerChars = cleanMd.length;
  const answerBytes = Buffer.byteLength(cleanMd, "utf8");

  // Determine thinking visibility honestly (never fill 0 when opaque!)
  let thinkingVisibility = "none";
  let thinkingChars = null;
  let thinkingEst = null;
  if (thinkingTextAccum.trim().length > 0) {
    thinkingVisibility = "summary";
    thinkingChars = thinkingTextAccum.trim().length;
    thinkingEst = estimateTokensCjk200kHybridV2(thinkingTextAccum);
  } else if (state.thinking || state.thinking_active || sawThinkingSignal) {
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
  const totalMs = diffMs(tsCreated, tsCompleted) ?? (Number(state.elapsed_sec) > 0 ? Math.round(Number(state.elapsed_sec) * 1000) : diffMs(tsCreated, effectiveEndMs));

  const streamSec = streamMs && streamMs > 100 ? streamMs / 1000 : null;
  const exactCharsPerSec = streamSec && answerChars > 0 ? Number((answerChars / streamSec).toFixed(1)) : null;

  // Input token estimate ONLY counts prompt + readable text attachments (NEVER binary bytes!)
  const inputTextEst =
    estimateTokensCjk200kHybridV2(promptStr) +
    (attachIo.parsed_text_chars > 0 ? Math.max(1, Math.round(attachIo.parsed_text_chars * 0.45)) : 0);
  const outputEst = answerChars > 0 ? estimateTokensCjk200kHybridV2(cleanMd) : 0;
  const totalVisibleEst = inputTextEst + outputEst + (thinkingEst || 0);
  const estTokensPerSec = streamSec && outputEst > 0 ? Number((outputEst / streamSec).toFixed(1)) : null;

  const provider = state.provider || "gemini";
  const thinkingSignalLabel =
    provider === "deepseek"
      ? String(state.thinking_active || state.thinking || (thinkingVisibility !== "none" ? "on" : "")).trim()
      : "";
  const modelLabel = state.model_active || state.model || thinkingSignalLabel;
  const costSavedEst = computeEstimatedCostSaved({
    provider,
    modelLabel,
    inputTokensEst: inputTextEst,
    outputTokensEst: outputEst,
    thinkingTokensEst: thinkingEst || 0,
  });

  const exclusions = ["system_prompt"];
  if (state.mode === "search" || state.mode === "deep_research") {
    exclusions.push("web_retrieval_context");
  }
  if (attachIo.binary_count > 0) {
    exclusions.push("binary_attachments");
  }
  if (thinkingVisibility === "opaque") {
    exclusions.push("opaque_thinking");
  }

  const hasGfmTable = detectHasGfmTable(cleanMd);
  const snapshotFiles = (Array.isArray(debugImages) ? debugImages : []).filter((f) => /^turn-render(?:-tile-\d+)?\.png$/.test(f));
  if (state.turn_render_png && !snapshotFiles.includes(state.turn_render_png)) {
    snapshotFiles.unshift(state.turn_render_png);
  }
  const richVisualCount = Number(richVisualMeta?.rich_visual_count ?? 0);
  const detectedVisuals = Array.isArray(richVisualMeta?.detected_visuals) ? richVisualMeta.detected_visuals : [];
  const recommendRichView = Boolean(snapshotFiles.length > 0 && (richVisualCount > 0 || detectedVisuals.length > 0));

  const effectiveStatus =
    state.status === "completed" && alertsSet.has("SEARCH_QUOTA_ZERO")
      ? "degraded"
      : state.status || "queued";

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
        items: attachIo.items,
      },
      answer_chars: answerChars,
      answer_bytes: answerBytes,
      thinking_chars: thinkingChars,
      thinking_visibility: thinkingVisibility,
      citation_count: Array.isArray(citations) ? citations.length : 0,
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
      thinking_est: thinkingEst,
      output_est: outputEst,
      total_visible_est: totalVisibleEst,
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
      });
    const row = {
      ts: new Date().toISOString(),
      schema_version: TELEMETRY_SCHEMA_VERSION,
      run_id: telemetry.run_id,
      provider: telemetry.provider,
      model: telemetry.model_active || telemetry.model || null,
      pricing_model: costInfo.pricing_model,
      saved_usd_est:
        typeof telemetry.saved_usd_est === "number" && Number.isFinite(telemetry.saved_usd_est)
          ? Number(telemetry.saved_usd_est.toFixed(4))
          : costInfo.usd,
      mode: telemetry.mode,
      status: telemetry.status,
      alerts: telemetry.alerts || [],
      prompt_chars: telemetry.io_exact?.prompt_chars ?? 0,
      prompt_bytes: telemetry.io_exact?.prompt_bytes ?? 0,
      attachment_count: telemetry.io_exact?.attachments?.target_count ?? 0,
      attachment_bytes: telemetry.io_exact?.attachments?.total_bytes ?? 0,
      answer_chars: telemetry.io_exact?.answer_chars ?? 0,
      answer_bytes: telemetry.io_exact?.answer_bytes ?? 0,
      thinking_chars: telemetry.io_exact?.thinking_chars ?? null,
      citation_count: telemetry.io_exact?.citation_count ?? 0,
      ttft_ms: telemetry.timing_ms?.ttft_first_answer_ms ?? telemetry.timing_ms?.ttft_first_signal_ms ?? null,
      stream_ms: telemetry.timing_ms?.stream_ms ?? null,
      total_ms: telemetry.timing_ms?.total_ms ?? null,
      input_text_est: telemetry.tokens_est?.input_text_est ?? 0,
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

function buildBucketSummary(rows) {
  const byProvider = {};
  let totalInputEst = 0;
  let totalOutputEst = 0;
  let totalThinkingEst = 0;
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
        total_est: 0,
        saved_usd_est: 0,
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

    const rowSavedUsd =
      typeof r.saved_usd_est === "number" && Number.isFinite(r.saved_usd_est)
        ? r.saved_usd_est
        : computeEstimatedCostSaved({
            provider: p,
            modelLabel: r.model || r.pricing_model || "",
            inputTokensEst: inEst,
            outputTokensEst: outEst,
            thinkingTokensEst: thEst,
          }).usd;

    totalInputEst += inEst;
    totalOutputEst += outEst;
    totalThinkingEst += thEst;
    totalSavedUsd += rowSavedUsd;
    totalPromptChars += Number(r.prompt_chars) || 0;
    totalAnswerChars += Number(r.answer_chars) || 0;
    totalAttachmentBytes += Number(r.attachment_bytes) || 0;
    totalAttachments += Number(r.attachment_count) || 0;
    totalCitations += Number(r.citation_count) || 0;

    bp.input_est += inEst;
    bp.output_est += outEst;
    bp.total_est += inEst + outEst + thEst;
    bp.saved_usd_est += rowSavedUsd;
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
      total_est: bp.total_est,
      saved_usd_est: Number(bp.saved_usd_est.toFixed(4)),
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
    saved_usd_est: Number(totalSavedUsd.toFixed(4)),
    tokens_est: {
      is_estimated: true,
      estimator: TOKEN_ESTIMATOR_ID,
      input_text_est: totalInputEst,
      thinking_est: totalThinkingEst,
      output_est: totalOutputEst,
      total_visible_est: totalInputEst + totalOutputEst + totalThinkingEst,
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

export function summarizeTelemetryLedger(stateDir, { scope = "all_time" } = {}) {
  const ledgerPath = getTelemetryLedgerPath(stateDir);
  const byRunId = new Map();

  if (fs.existsSync(ledgerPath)) {
    try {
      const lines = fs.readFileSync(ledgerPath, "utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && obj.run_id) byRunId.set(obj.run_id, obj);
        } catch {
          // skip corrupt line
        }
      }
    } catch {
      // ignore read errors
    }
  }

  // Backfill recent historical jobs on disk that pre-date telemetry-ledger.jsonl
  const jobsRoot = path.join(stateDir, "jobs");
  if (fs.existsSync(jobsRoot)) {
    try {
      const dirs = fs.readdirSync(jobsRoot).slice(-80);
      for (const jobId of dirs) {
        if (byRunId.has(jobId)) continue;
        const jobDir = path.join(jobsRoot, jobId);
        const stateFile = path.join(jobDir, "state.json");
        if (!fs.existsSync(stateFile)) continue;
        try {
          const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
          if (!st || !st.job_id) continue;
          const promptFile = path.join(jobDir, "prompt.txt");
          const mdFile = path.join(jobDir, "result.md");
          const resFile = path.join(jobDir, "result.json");
          const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
          const md = fs.existsSync(mdFile) ? fs.readFileSync(mdFile, "utf8") : "";
          const resDoc = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, "utf8")) : null;
          const tel = computeRunTelemetry({
            state: st,
            prompt,
            markdown: md,
            citations: resDoc?.citations || [],
          });
          byRunId.set(jobId, {
            ts: st.completed_at || st.created_at || new Date().toISOString(),
            run_id: st.job_id,
            provider: st.provider,
            model: st.model_active || st.model || null,
            pricing_model: tel.cost_saved_est.pricing_model,
            saved_usd_est: tel.saved_usd_est,
            mode: st.mode,
            status: tel.status,
            prompt_chars: tel.io_exact.prompt_chars,
            prompt_bytes: tel.io_exact.prompt_bytes,
            attachment_count: tel.io_exact.attachments.target_count,
            attachment_bytes: tel.io_exact.attachments.total_bytes,
            answer_chars: tel.io_exact.answer_chars,
            answer_bytes: tel.io_exact.answer_bytes,
            thinking_chars: tel.io_exact.thinking_chars,
            citation_count: tel.io_exact.citation_count,
            ttft_ms: tel.timing_ms.ttft_first_answer_ms,
            stream_ms: tel.timing_ms.stream_ms,
            total_ms: tel.timing_ms.total_ms,
            input_text_est: tel.tokens_est.input_text_est,
            thinking_est: tel.tokens_est.thinking_est,
            output_est: tel.tokens_est.output_est,
            total_visible_est: tel.tokens_est.total_visible_est,
            est_tokens_per_sec: tel.tokens_est.est_tokens_per_sec,
            exact_chars_per_sec: tel.io_exact.exact_chars_per_sec,
          });
        } catch {
          // ignore corrupt job
        }
      }
    } catch {
      // ignore
    }
  }

  const allRows = Array.from(byRunId.values());
  const todayLocal = new Date().toLocaleDateString("en-CA");
  const todayRows = allRows.filter((r) => {
    const ms = parseTsMs(r.ts);
    if (!ms) return false;
    return new Date(ms).toLocaleDateString("en-CA") === todayLocal;
  });

  const todaySummary = buildBucketSummary(todayRows);
  const allTimeSummary = buildBucketSummary(allRows);

  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    estimator: TOKEN_ESTIMATOR_ID,
    disclaimer: COST_SAVED_DISCLAIMER,
    scope,
    today: todaySummary,
    all_time: allTimeSummary,
    by_provider: allTimeSummary.by_provider,
  };
}
