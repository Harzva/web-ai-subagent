/**
 * Frozen contracts and deterministic zero-LLM helpers for multi-provider
 * conversation session tracking and summary-based auto-routing.
 */

export const SESSION_STORE_SCHEMA_VERSION = "1.0";
export const AUTO_ROUTE_THRESHOLD = 0.35;
export const AUTO_ROUTE_MARGIN = 0.08;

export const CONVERSATION_URL_PATTERNS = Object.freeze({
  gemini: /\/app\/([a-zA-Z0-9_-]{4,})(?:[/?#]|$)/i,
  chatgpt: /\/c\/([a-zA-Z0-9_-]{4,})(?:[/?#]|$)/i,
  deepseek: /\/a\/chat\/s\/([a-zA-Z0-9_-]{4,})(?:[/?#]|$)/i,
  claude: /\/chat\/([a-zA-Z0-9_-]{4,})(?:[/?#]|$)/i,
});

const PROVIDER_HOST_PATTERNS = Object.freeze({
  gemini: /(^|\.)gemini\.google\.com$/i,
  chatgpt: /(^|\.)chatgpt\.com$/i,
  deepseek: /(^|\.)chat\.deepseek\.com$/i,
  claude: /(^|\.)claude\.ai$/i,
});

const LATIN_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "what", "how", "are",
  "you", "can", "please", "about", "into", "your", "have", "has", "will",
  "was", "were", "not", "but", "all", "any", "use", "using", "help", "make",
  "show", "give", "tell", "need", "want", "one", "two", "more", "some", "also",
]);

const CJK_STOP_BIGRAMS = new Set([
  "一下", "帮我", "请你", "请问", "什么", "可以", "如何", "怎么", "这个",
  "那个", "我们", "你们", "他们", "就是", "还是", "或者", "因为", "所以",
  "如果", "需要", "进行", "使用", "一个", "一些", "以及", "关于", "目前",
  "现在", "回答", "解释", "说明", "总结", "分析", "输出", "内容",
]);

/**
 * Extract the canonical conversation ID from a provider's web conversation URL.
 * Returns null if the URL is a generic home/new-chat URL without a conversation ID.
 */
export function extractConversationId(provider, rawUrl) {
  const p = String(provider || "").trim().toLowerCase();
  const str = String(rawUrl || "").trim();
  if (!p || !str) return null;

  const rx = CONVERSATION_URL_PATTERNS[p];
  if (!rx) return null;

  let pathname = str;
  if (/^https?:\/\//i.test(str)) {
    try {
      const parsed = new URL(str);
      const hostRx = PROVIDER_HOST_PATTERNS[p];
      if (hostRx && !hostRx.test(parsed.hostname)) {
        return null;
      }
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  }

  const m = pathname.match(rx);
  if (!m || !m[1]) return null;
  const id = m[1].trim();
  if (!id || /^(new|app|chat|search|login|auth)$/i.test(id)) return null;
  return id;
}

/**
 * Detect provider and conversation ID from an arbitrary conversation URL.
 */
export function detectProviderFromConversationUrl(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!/^https?:\/\//i.test(str)) return null;
  for (const provider of Object.keys(CONVERSATION_URL_PATTERNS)) {
    const id = extractConversationId(provider, str);
    if (id) {
      return {
        provider,
        conversationId: id,
        url: normalizeConversationUrl(str),
      };
    }
  }
  return null;
}

export function normalizeConversationUrl(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return str.replace(/[?#].*$/, "").replace(/\/+$/, "");
  }
}

/**
 * Deterministic tokenizer producing normalized Latin words and CJK character bigrams.
 */
export function tokenizeForRouting(rawText, maxTokens = 64) {
  const cleaned = String(rawText || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_>#~|[\]()]/g, " ")
    .trim();
  if (!cleaned) return [];

  const tokens = [];
  const seen = new Set();
  const add = (tok) => {
    if (!tok || seen.has(tok) || tokens.length >= maxTokens) return;
    seen.add(tok);
    tokens.push(tok);
  };

  // 1. Latin / alphanumeric words (length >= 2)
  const latinMatches = cleaned.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) || [];
  for (const w of latinMatches) {
    if (LATIN_STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w) && w.length < 3) continue;
    add(w);
  }

  // 2. CJK bigrams from contiguous Han runs
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 4 && !CJK_STOP_BIGRAMS.has(run)) {
      add(run);
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (CJK_STOP_BIGRAMS.has(bg)) continue;
      add(bg);
    }
  }

  return tokens;
}

function cleanOneLine(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateClean(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trim()}…`;
}

/**
 * Deterministic zero-LLM summary builder producing concise title (<= 60 chars),
 * summary (<= 180 chars), and normalized CJK/Latin keywords[].
 */
export function buildSessionSummary(prompt = "", markdown = "") {
  const promptLines = String(prompt || "")
    .split(/\r?\n/)
    .map((l) => cleanOneLine(l))
    .filter(Boolean);
  const mdLines = String(markdown || "")
    .split(/\r?\n/)
    .map((l) => cleanOneLine(l))
    .filter(Boolean);

  const rawTitle = promptLines[0] || mdLines[0] || "Untitled session";
  const title = truncateClean(rawTitle, 60);

  const promptSnippet = truncateClean(cleanOneLine(prompt), 80);
  const answerSnippet = truncateClean(mdLines.slice(0, 3).join(" "), 110);
  const combinedSummary =
    promptSnippet && answerSnippet
      ? `${promptSnippet} — ${answerSnippet}`
      : answerSnippet || promptSnippet || title;
  const summary = truncateClean(combinedSummary, 180);

  const keywords = tokenizeForRouting(
    `${String(prompt || "").slice(0, 400)} ${String(markdown || "").slice(0, 600)}`,
    18
  );

  return { title, summary, keywords };
}
