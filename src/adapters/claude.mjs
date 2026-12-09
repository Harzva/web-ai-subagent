/**
 * Claude (https://claude.ai/) site adapter.
 * Conforms strictly to WebAISubagentAdapter Protocol v1 (`src/adapters/contract.mjs`).
 * Supports model selection (Opus / Sonnet / Haiku), Extended Thinking toggle,
 * conversation resume (`/chat/<uuid>`), silent file & filtered folder upload.
 */

import { defineAdapter } from "./contract.mjs";
import { PreconditionError } from "../run-spec.mjs";

export const CLAUDE_ADAPTER = defineAdapter({
  provider: "claude",
  displayName: "Claude",
  url: "https://claude.ai/new",
  supportedModes: ["standard", "search", "deep_research"],
  supportsThinkingToggle: true,
  supportsSilentUpload: true,
  conversationUrlPattern: /\/chat\/([a-zA-Z0-9_-]{4,})/,
  conversationUrlRegex: "\\/chat\\/([a-zA-Z0-9_-]{4,})",
  modelAliases: {
    opus: ["opus", "claude opus", "opus 4", "opus 5"],
    sonnet: ["sonnet", "claude sonnet", "sonnet 4", "sonnet 5"],
    haiku: ["haiku", "claude haiku", "haiku 4"],
  },
  thinkingAliases: {
    on: ["extended thinking", "thinking", "深度思考", "扩展思考"],
    low: ["extended thinking", "low", "低"],
    medium: ["extended thinking", "medium", "中"],
    high: ["extended thinking", "high", "高"],
    off: ["off", "关闭"],
  },
  loginUrlPatterns: [
    "/login",
    "auth.anthropic.com",
    "accounts.google.com",
    "/oauth",
  ],
  timing: {
    stabilizeSecStandard: 3.5,
    stabilizeSecSearch: 4.5,
    stabilizeSecDeepResearch: 8,
    planWaitSec: 60,
    defaultTimeoutSec: 240,
    deepResearchTimeoutSec: 1500,
    minChars: 8,
  },
  selectors: {
    composer: [
      {
        id: "claude.composer.prosemirror",
        tier: 1,
        css: 'div.ProseMirror[contenteditable="true"], [data-testid="chat-input"] [contenteditable="true"]',
      },
      {
        id: "claude.composer.aria_textbox",
        tier: 2,
        css: '[contenteditable="true"][role="textbox"], fieldset [contenteditable="true"]',
      },
      {
        id: "claude.composer.textarea_fallback",
        tier: 3,
        css: 'textarea[placeholder*="Claude" i], textarea[placeholder*="Reply" i], form textarea',
      },
    ],
    sendBtn: [
      {
        id: "claude.send.aria_send",
        tier: 1,
        css: 'button[aria-label="Send message"], button[aria-label="Send Message"], button[data-testid="send-button"]',
      },
      {
        id: "claude.send.aria_bilingual",
        tier: 2,
        css: 'button[aria-label*="Send" i], button[aria-label*="发送"]',
      },
    ],
    stopBtn: [
      {
        id: "claude.stop.aria_stop",
        tier: 1,
        css: 'button[aria-label="Stop response"], button[aria-label="Stop Response"], button[data-testid="stop-button"]',
      },
      {
        id: "claude.stop.aria_bilingual",
        tier: 2,
        css: 'button[aria-label*="Stop" i], button[aria-label*="停止"]',
      },
    ],
    modelPickerBtn: [
      {
        id: "claude.model.picker_testid",
        tier: 1,
        css: 'button[data-testid="model-selector-dropdown"], button[data-testid*="model-selector"]',
      },
      {
        id: "claude.model.picker_text",
        tier: 2,
        css: 'fieldset button[aria-haspopup="menu"], form button[aria-haspopup="menu"], button[aria-haspopup="listbox"]',
        textRegex: "claude|opus|sonnet|haiku",
      },
    ],
    modelMenuItem: [
      {
        id: "claude.model.menu_item",
        tier: 1,
        css: '[role="menuitem"], [role="option"], [data-radix-popper-content-wrapper] button',
      },
    ],
    thinkingToggle: [
      {
        id: "claude.thinking.toggle_testid",
        tier: 1,
        css: 'button[data-testid="extended-thinking-toggle"], button[aria-label*="Extended thinking" i]',
      },
      {
        id: "claude.thinking.toggle_text",
        tier: 2,
        css: 'fieldset button, form button, [role="menuitemcheckbox"], [role="switch"]',
        textRegex: "extended\\s*thinking|thinking|深度思考|扩展思考",
      },
    ],
    thinkingActiveBadge: [
      {
        id: "claude.thinking.active_pressed",
        tier: 1,
        css: 'button[data-testid="extended-thinking-toggle"][aria-pressed="true"], button[aria-label*="Extended thinking" i][aria-pressed="true"], [role="switch"][aria-checked="true"]',
      },
    ],
    searchToggle: [
      {
        id: "claude.search.toggle_btn",
        tier: 1,
        css: 'button[data-testid="web-search-toggle"], button[aria-label*="Web search" i], [role="menuitemcheckbox"], [role="switch"]',
        textRegex: "web\\s*search|search\\s+the\\s+web|联网搜索|网页搜索",
      },
    ],
    searchActiveBadge: [
      {
        id: "claude.search.active_pill",
        tier: 1,
        css: 'button[data-testid="web-search-toggle"][aria-pressed="true"], button[aria-label*="Web search" i][aria-pressed="true"]',
      },
    ],
    deepResearchToggle: [
      {
        id: "claude.research.toggle_btn",
        tier: 1,
        css: 'button[data-testid="research-toggle"], fieldset button, form button, [role="menuitem"]',
        textRegex: "^\\s*(research|深度研究)\\s*$",
      },
    ],
    deepResearchActiveBadge: [
      {
        id: "claude.research.active_pill",
        tier: 1,
        css: 'button[data-testid="research-toggle"][aria-pressed="true"], fieldset button[aria-pressed="true"]',
        textRegex: "research|深度研究",
      },
    ],
    toolsMenuBtn: [
      {
        id: "claude.upload.attach_btn",
        tier: 1,
        css: 'button[data-testid="file-upload-button"], button[aria-label*="Attach" i], button[aria-label*="Upload" i], button[aria-label*="添加"]',
      },
      {
        id: "claude.upload.plus_menu",
        tier: 2,
        css: 'fieldset button[aria-haspopup="menu"], form button[aria-haspopup="menu"]',
      },
    ],
    fileInput: [
      {
        id: "claude.upload.file_input_testid",
        tier: 1,
        css: 'input[type="file"][data-testid="file-upload"], input[type="file"]',
      },
    ],
    uploadFileMenuItem: [
      {
        id: "claude.upload.menu_item",
        tier: 1,
        css: '[role="menuitem"], button',
        textRegex: "upload\\s*(a\\s*)?files?|add\\s+files?|上传文件|添加文件",
      },
    ],
    uploadChip: [
      {
        id: "claude.upload.attachment_chip",
        tier: 1,
        css: '[data-testid="file-thumbnail"], [data-testid*="attachment"], fieldset button[aria-label*="Remove" i], form button[aria-label*="移除"]',
      },
      {
        id: "claude.upload.preview_img",
        tier: 2,
        css: 'fieldset img[src^="blob:"], form img[src^="blob:"]',
      },
    ],
    uploadSpinner: [
      {
        id: "claude.upload.spinner",
        tier: 1,
        css: 'fieldset [aria-busy="true"], form [aria-busy="true"], form [role="progressbar"], form .animate-spin',
      },
    ],
    uploadErrorBanner: [
      {
        id: "claude.upload.error",
        tier: 1,
        css: '[role="alert"], [data-testid*="error"], [data-sonner-toast][data-type="error"]',
      },
    ],
    turnContainer: [
      {
        id: "claude.turn.assistant_testid",
        tier: 1,
        css: '[data-testid="assistant-message"], .font-claude-message, .font-claude-response',
      },
      {
        id: "claude.turn.streaming_attr",
        tier: 2,
        css: '[data-is-streaming], div:has(> .font-claude-message), div:has(> .font-claude-response)',
      },
    ],
    thinkingBlock: [
      {
        id: "claude.thinking.block",
        tier: 1,
        css: '[data-testid="thinking-block"], [data-testid*="thought"], details:has(summary)',
      },
    ],
    turnContent: [
      {
        id: "claude.content.markdown_prose",
        tier: 1,
        css: '.font-claude-message .standard-markdown, .font-claude-response .standard-markdown, [data-testid="assistant-message"] .prose, .font-claude-message, .font-claude-response',
      },
      {
        id: "claude.content.self",
        tier: 2,
        css: '[data-testid="assistant-message"], .prose',
      },
    ],
    actionBar: [
      {
        id: "claude.actions.bar",
        tier: 1,
        css: '[data-testid="action-bar-copy"], button[aria-label="Copy"], button[aria-label="复制"]',
      },
      {
        id: "claude.actions.aria_copy",
        tier: 2,
        css: 'button[aria-label*="Copy" i], button[aria-label*="复制"]',
      },
    ],
    copyBtn: [
      {
        id: "claude.copy.testid",
        tier: 1,
        css: 'button[data-testid="action-bar-copy"], button[aria-label="Copy"], button[aria-label="复制"]',
      },
      {
        id: "claude.copy.aria_bilingual",
        tier: 2,
        css: 'button[aria-label*="Copy" i], button[aria-label*="复制"]',
      },
    ],
    artifactDownloadLink: [
      {
        id: "claude.artifact.download_link",
        tier: 1,
        css: 'a[download], a[href^="blob:"], button[aria-label*="Download" i], button[aria-label*="下载"]',
      },
    ],
    researchProgress: [
      {
        id: "claude.progress.streaming",
        tier: 1,
        css: '[data-is-streaming="true"], [role="progressbar"]',
      },
    ],
    wallSignals: {
      selectors: [
        'iframe[src*="challenges.cloudflare.com"]',
        "#cf-turnstile",
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'button[data-testid="login-button"]',
      ],
      textRegexes: [
        "just a moment|checking your browser|verify you are human|确认您是真人|cloudflare",
        "message limit reached|usage limit|too many requests|rate limit|已达到.*上限",
        "continue with google|continue with email|sign in to claude|log in",
      ],
    },
  },
});

export function normalizeClaudeMode(flags = {}) {
  const wantsTask = Boolean(flags.task || flags.mode === "task");
  if (wantsTask) {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      '--task is only supported for provider "gemini" (received "claude").'
    );
  }
  const wantsDeepResearch = Boolean(
    flags.deepResearch ||
      flags["deep-research"] ||
      flags.mode === "deep_research" ||
      flags.mode === "deep-research"
  );
  if (wantsDeepResearch) return "deep_research";
  const wantsSearch = Boolean(flags.search || flags.mode === "search");
  if (wantsSearch) return "search";
  return "standard";
}
