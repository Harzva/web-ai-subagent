/**
 * Starter template for building a new Web ChatAgent adapter (`WebAISubagentAdapter v1`).
 *
 * Copy this file to `src/adapters/<your-agent>.mjs` (or into a directory pointed to by
 * `WEB_AI_ADAPTERS_DIR`), replace the placeholder selectors with live-verified DOM
 * selectors from your target web AI (e.g. Kimi, Tencent Yuanbao, Grok, Qwen, Perplexity,
 * Doubao, or Manus), then validate with:
 *
 *   web-ai-subagent adapters validate ./my-agent.mjs
 *
 * See `docs/ADAPTER-PROTOCOL.md` for full documentation and real-world DOM lessons.
 */

import { defineAdapter } from "./contract.mjs";

export const TEMPLATE_ADAPTER = defineAdapter({
  /**
   * Lowercase provider identifier matching /^[a-z][a-z0-9_-]{1,31}$/.
   * Used in `--provider <id>`, locks, circuit breakers, and sessions.json.
   */
  provider: "example_agent",

  /** Human-readable name displayed in CLI output, MCP responses, and the :3858 Workbench. */
  displayName: "Example Web AI",

  /** Base HTTPS entry URL for starting a fresh chat session. */
  url: "https://chat.example.com/",

  /**
   * Supported run modes. Common modes: "standard", "search", "deep_research", "task".
   * Always include "standard".
   */
  supportedModes: ["standard", "search"],

  /** Optional capability hints read by runners, CLI, and Workbench UI. */
  supportsThinkingToggle: true,
  supportsSilentUpload: true,

  /**
   * Optional conversation URL matcher for Multi-Turn Session Resume (`--session`, `--topic`,
   * `--route auto`). Provide BOTH a RegExp (for direct JS callers) and a JSON-safe regex
   * string (for serialized runner configs inside `ego-browser nodejs`).
   */
  conversationUrlPattern: /\/chat\/([a-zA-Z0-9_-]+)/,
  conversationUrlRegex: "\\/chat\\/([a-zA-Z0-9_-]+)",

  /**
   * Optional transient server-busy patterns (retryable rate limit, NOT a permanent auth block).
   * Again, provide both RegExp[] and JSON-safe string[] forms.
   */
  busyTextPatterns: [/server\s+is\s+busy/i, /服务器繁忙/i],
  busyTextRegexes: ["server\\s+is\\s+busy", "服务器繁忙"],

  /** URL substrings indicating the user was redirected to a login or SSO page. */
  loginUrlPatterns: ["/login", "/signin", "/auth"],

  /** Timing defaults (seconds). `defaultTimeoutSec` is required and must be > 0. */
  timing: {
    stabilizeSecStandard: 3.5,
    stabilizeSecSearch: 4.5,
    planWaitSec: 60,
    defaultTimeoutSec: 240,
    minChars: 8,
  },

  /**
   * Tiered CSS selectors with optional case-insensitive `textRegex`:
   *   - tier 1: Semantic custom tags / `data-testid` / stable component classes (preferred)
   *   - tier 2: Bilingual (ZH + EN) `aria-label` / `placeholder` / `role` fallbacks
   *   - tier 3: Generic structural fallbacks
   *
   * Required slots (7):
   *   composer, sendBtn, stopBtn, turnContainer, turnContent, actionBar, copyBtn
   */
  selectors: {
    // --- REQUIRED SLOTS ---
    composer: [
      {
        id: "example.composer.primary",
        tier: 1,
        css: 'textarea[data-testid="chat-input"], [data-testid="composer-editor"][contenteditable="true"]',
      },
      {
        id: "example.composer.aria_bilingual",
        tier: 2,
        css: 'textarea[placeholder*="Message" i], textarea[placeholder*="发送消息"], [role="textbox"][contenteditable="true"]',
      },
      {
        id: "example.composer.fallback",
        tier: 3,
        css: "form textarea, textarea",
      },
    ],
    sendBtn: [
      {
        id: "example.send.testid",
        tier: 1,
        css: 'button[data-testid="send-button"]:not([disabled])',
      },
      {
        id: "example.send.aria_bilingual",
        tier: 2,
        css: 'button[aria-label*="Send" i], button[aria-label*="发送"]',
      },
    ],
    stopBtn: [
      {
        id: "example.stop.testid",
        tier: 1,
        css: 'button[data-testid="stop-button"]',
      },
      {
        id: "example.stop.aria_bilingual",
        tier: 2,
        css: 'button[aria-label*="Stop" i], button[aria-label*="停止"]',
      },
    ],
    turnContainer: [
      {
        id: "example.turn.assistant",
        tier: 1,
        css: '[data-message-role="assistant"], .assistant-message',
      },
      {
        id: "example.turn.markdown_fallback",
        tier: 2,
        css: "article:has(.markdown)",
      },
    ],
    turnContent: [
      {
        id: "example.content.answer_markdown",
        tier: 1,
        // IMPORTANT: Exclude reasoning/thinking blocks so chain-of-thought never leaks into final Markdown.
        css: ".assistant-answer .markdown, .markdown:not(.thinking-block .markdown)",
      },
      {
        id: "example.content.fallback",
        tier: 2,
        css: ".markdown, .prose",
      },
    ],
    actionBar: [
      {
        id: "example.actions.footer",
        tier: 1,
        css: '[data-testid="message-actions"], .message-action-bar',
      },
      {
        id: "example.actions.copy_fallback",
        tier: 2,
        css: 'button[aria-label*="Copy" i], button[aria-label*="复制"]',
      },
    ],
    copyBtn: [
      {
        id: "example.copy.testid",
        tier: 1,
        css: 'button[data-testid="copy-response-button"]',
      },
      {
        id: "example.copy.aria_bilingual",
        tier: 2,
        css: 'button[aria-label="Copy"], button[aria-label="复制"]',
      },
    ],

    // --- OPTIONAL SLOTS (enable capabilities as supported by the target site) ---
    thinkingToggle: [
      {
        id: "example.thinking.toggle",
        tier: 1,
        css: 'button[data-testid="thinking-toggle"], button[aria-pressed]',
        textRegex: "deep\\s*think|thinking|深度思考",
      },
    ],
    thinkingActiveBadge: [
      {
        id: "example.thinking.active",
        tier: 1,
        css: 'button[data-testid="thinking-toggle"][aria-pressed="true"], button[aria-pressed="true"]',
        textRegex: "deep\\s*think|thinking|深度思考",
      },
    ],
    thinkingBlock: [
      {
        id: "example.thinking.block",
        tier: 1,
        css: '[data-testid="thinking-content"], .thinking-block',
      },
    ],
    searchToggle: [
      {
        id: "example.search.toggle",
        tier: 1,
        css: 'button[data-testid="search-toggle"], button[aria-pressed]',
        textRegex: "web\\s*search|search|联网搜索|智能搜索",
      },
    ],
    searchActiveBadge: [
      {
        id: "example.search.active",
        tier: 1,
        css: 'button[data-testid="search-toggle"][aria-pressed="true"], button[aria-pressed="true"]',
        textRegex: "web\\s*search|search|联网搜索|智能搜索",
      },
    ],
    toolsMenuBtn: [
      {
        id: "example.upload.trigger",
        tier: 1,
        css: 'button[data-testid="attach-button"], button[aria-label*="Attach" i], button[aria-label*="上传"]',
      },
    ],
    fileInput: [
      {
        id: "example.upload.input",
        tier: 1,
        css: 'input[type="file"]',
      },
    ],
    uploadChip: [
      {
        id: "example.upload.chip",
        tier: 1,
        css: '[data-testid*="attachment"], [data-testid*="file-chip"], img[src^="blob:"]',
      },
    ],
    uploadSpinner: [
      {
        id: "example.upload.spinner",
        tier: 1,
        css: '[aria-busy="true"], [role="progressbar"], .upload-spinner',
      },
    ],
    uploadErrorBanner: [
      {
        id: "example.upload.error",
        tier: 1,
        css: '[role="alert"], .upload-error',
      },
    ],
    artifactDownloadLink: [
      {
        id: "example.artifact.link",
        tier: 1,
        css: 'a[download], a[href^="blob:"], a[href*="download"]',
      },
    ],
    wallSignals: {
      selectors: [
        'iframe[src*="challenges.cloudflare.com"]',
        "#cf-turnstile",
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
      ],
      textRegexes: [
        "verify you are human|确认您是真人|安全验证|cloudflare",
        "too many requests|rate limit|请求过于频繁",
        "sign in|log in|请先登录",
      ],
    },
  },
});

export function normalizeTemplateMode(flags = {}) {
  if (flags.search || flags.mode === "search") return "search";
  return "standard";
}

export default TEMPLATE_ADAPTER;
