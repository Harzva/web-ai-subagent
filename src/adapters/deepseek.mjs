/**
 * DeepSeek (https://chat.deepseek.com/) site adapter.
 * Verified against live Ego Lite DOM (Dec 2026) with tiered ZH + EN bilingual fallbacks.
 *
 * Live DOM observations (2026-12):
 * - Composer: `textarea.ds-scroll-area` (placeholder "给 DeepSeek 发送消息 ")
 * - Toggles: `.ds-toggle-button` (`深度思考` / `智能搜索`), active state indicated by BOTH
 *   `aria-pressed="true"` AND `.ds-toggle-button--selected` (blue tint). Note: DeepSeek
 *   persists toggle state across sessions (e.g. `智能搜索` may already be `aria-pressed="true"`
 *   on page load), so callers must check `aria-pressed` before clicking.
 * - Send vs Stop: Both share `[role="button"].ds-button--primary.ds-button--circle`.
 *   Idle empty composer adds `.ds-button--disabled`; ready-to-send removes `.ds-button--disabled`
 *   (up-arrow SVG `d^="M8.3125"`); streaming shows non-disabled button with stop-square SVG
 *   (`d^="M2 4.88"`).
 * - File upload: Unified `<input type="file" multiple>` is mounted on page load; paperclip
 *   trigger button is `[role="button"].ds-button--iconLabelPrimary.ds-button--icon.ds-button--capsule`.
 * - Assistant turns: `.ds-message:has(.ds-assistant-message-main-content)` or
 *   `.ds-message:has(.ds-think-content)` (excludes user `.ds-message`).
 * - Reasoning vs Answer: Thinking renders inside `.ds-think-content`; final answer renders
 *   inside `.ds-markdown.ds-assistant-message-main-content` (prevents thinking leakage).
 * - Action bar & Copy: Direct sibling `.ds-flex` of `.ds-message` containing
 *   `.ds-button--iconLabelTertiary[role="button"]` items (with `aria-label="朗读"` and
 *   `aria-label="本轮消耗额度"`); the first button (`:first-child`) is verified Copy (`"复制"`).
 * - Code blocks: `.md-code-block-banner` provides `"复制"` and `"下载"` buttons.
 */

import { PreconditionError } from "../run-spec.mjs";

export const DEEPSEEK_ADAPTER = {
  provider: "deepseek",
  displayName: "DeepSeek",
  url: "https://chat.deepseek.com/",
  supportedModes: ["standard", "search"],
  supportsThinkingToggle: true,
  supportsSilentUpload: true,
  conversationUrlPattern: /\/a\/chat\/s\/([a-zA-Z0-9_-]+)/,
  conversationUrlRegex: "\\/a\\/chat\\/s\\/([a-zA-Z0-9_-]+)",
  busyTextPatterns: [/服务器繁忙/i, /server\s+is\s+busy/i],
  busyTextRegexes: [
    "服务器繁忙",
    "server\\s+is\\s+busy",
    "请稍后再试",
    "please\\s+try\\s+again\\s+later",
  ],
  thinkingToggleMeta: {
    activeAttr: "aria-pressed",
    activeAttrValue: "true",
    activeClass: "ds-toggle-button--selected",
  },
  searchToggleMeta: {
    activeAttr: "aria-pressed",
    activeAttrValue: "true",
    activeClass: "ds-toggle-button--selected",
  },
  loginUrlPatterns: [
    "/sign_in",
    "/login",
    "auth.deepseek.com",
    "passport",
    "captcha",
  ],
  timing: {
    stabilizeSecStandard: 3.5,
    stabilizeSecSearch: 4.5,
    planWaitSec: 60,
    defaultTimeoutSec: 240,
    minChars: 8,
  },
  selectors: {
    composer: [
      {
        id: "deepseek.composer.scroll_textarea",
        tier: 1,
        css: 'textarea.ds-scroll-area, textarea[placeholder*="DeepSeek" i], textarea[placeholder*="发送消息"], textarea[placeholder*="Message" i]',
      },
      {
        id: "deepseek.composer.generic_textarea",
        tier: 2,
        css: 'textarea, [contenteditable="true"][role="textbox"]',
      },
    ],
    sendBtn: [
      {
        id: "deepseek.send.primary_circle_enabled",
        tier: 1,
        css: '[role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled):not(:has(svg path[d^="M2 4.88"]))',
      },
      {
        id: "deepseek.send.primary_circle",
        tier: 2,
        css: '[role="button"].ds-button--primary.ds-button--circle, button[aria-label*="发送"], button[aria-label*="Send" i]',
      },
    ],
    stopBtn: [
      {
        id: "deepseek.stop.primary_square_svg",
        tier: 1,
        css: '[role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled):has(svg path[d^="M2 4.88"]), [role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled):has(svg rect)',
      },
      {
        id: "deepseek.stop.aria_zh_en",
        tier: 2,
        css: '[role="button"][aria-label*="停止"], [role="button"][aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="Stop" i]',
      },
    ],
    thinkingToggle: [
      {
        id: "deepseek.thinking.toggle_btn",
        tier: 1,
        css: ".ds-toggle-button",
        textRegex: "深度思考|deep\\s*think|r1",
      },
      {
        id: "deepseek.thinking.toggle_fallback",
        tier: 2,
        css: '[role="button"], button, div[aria-pressed]',
        textRegex: "^\\s*(深度思考|deep\\s*think(\\s*\\(r1\\))?)\\s*$",
      },
    ],
    thinkingActiveBadge: [
      {
        id: "deepseek.thinking.active_toggle",
        tier: 1,
        css: '.ds-toggle-button[aria-pressed="true"], .ds-toggle-button.ds-toggle-button--selected',
        textRegex: "深度思考|deep\\s*think|r1",
      },
    ],
    searchToggle: [
      {
        id: "deepseek.search.toggle_btn",
        tier: 1,
        css: ".ds-toggle-button",
        textRegex: "智能搜索|联网搜索|web\\s*search|search",
      },
      {
        id: "deepseek.search.toggle_fallback",
        tier: 2,
        css: '[role="button"], button, div[aria-pressed]',
        textRegex: "^\\s*(智能搜索|联网搜索|search|web\\s*search)\\s*$",
      },
    ],
    searchActiveBadge: [
      {
        id: "deepseek.search.active_toggle",
        tier: 1,
        css: '.ds-toggle-button[aria-pressed="true"], .ds-toggle-button.ds-toggle-button--selected',
        textRegex: "智能搜索|联网搜索|web\\s*search|search",
      },
    ],
    toolsMenuBtn: [
      {
        id: "deepseek.upload.paperclip_btn",
        tier: 1,
        css: '[role="button"].ds-button--iconLabelPrimary.ds-button--icon.ds-button--capsule',
      },
      {
        id: "deepseek.upload.paperclip_aria",
        tier: 2,
        css: '[role="button"][aria-label*="上传"], [role="button"][aria-label*="附件"], [role="button"][aria-label*="Upload" i], button[aria-label*="Attach" i]',
      },
    ],
    fileInput: [
      {
        id: "deepseek.upload.file_input",
        tier: 1,
        css: 'input[type="file"]',
      },
    ],
    uploadFileMenuItem: [
      {
        id: "deepseek.upload.menu_item",
        tier: 1,
        css: '[role="menuitem"], [role="button"], button',
        textRegex: "上传文件|添加文件|upload\\s*files?",
      },
    ],
    uploadChip: [
      {
        id: "deepseek.upload.composer_chip",
        tier: 1,
        css: '[class*="file-card"], [class*="file-item"], [class*="attachment"], [data-testid*="file"], [aria-label*="删除文件"], [aria-label*="移除"], [aria-label*="Remove" i]',
      },
      {
        id: "deepseek.upload.composer_preview_img",
        tier: 2,
        css: 'img[src^="blob:"], .ds-tag, .ds-file',
      },
    ],
    uploadSpinner: [
      {
        id: "deepseek.upload.spinner",
        tier: 1,
        css: '.ds-loading, .ds-spinner, [aria-busy="true"], [role="progressbar"], [class*="uploading"]',
      },
    ],
    uploadErrorBanner: [
      {
        id: "deepseek.upload.error_toast",
        tier: 1,
        css: '.ds-notification-container [role="alert"], .ds-notification-container .ds-notification, .ds-toast, [role="alert"]',
      },
    ],
    turnContainer: [
      {
        id: "deepseek.turn.assistant_message",
        tier: 1,
        css: ".ds-message:has(.ds-assistant-message-main-content), .ds-message:has(.ds-think-content)",
      },
      {
        id: "deepseek.turn.markdown_message",
        tier: 2,
        css: ".ds-message:has(.ds-markdown)",
      },
    ],
    thinkingBlock: [
      {
        id: "deepseek.thinking.content_block",
        tier: 1,
        css: ".ds-think-content",
      },
      {
        id: "deepseek.thinking.wrapper_fallback",
        tier: 2,
        css: ".ds-message > div:has(.ds-think-content)",
      },
    ],
    turnContent: [
      {
        id: "deepseek.content.assistant_main_markdown",
        tier: 1,
        css: ".ds-markdown.ds-assistant-message-main-content, .ds-assistant-message-main-content",
      },
      {
        id: "deepseek.content.markdown_non_thinking",
        tier: 2,
        css: ".ds-markdown:not(.ds-think-content .ds-markdown)",
      },
    ],
    actionBar: [
      {
        id: "deepseek.actions.turn_flex_bar",
        tier: 1,
        css: '.ds-flex:has(.ds-button--iconLabelTertiary[aria-label="朗读"]), .ds-flex:has(.ds-button--iconLabelTertiary[aria-label="本轮消耗额度"]), .ds-message + .ds-flex',
      },
      {
        id: "deepseek.actions.tertiary_bar",
        tier: 2,
        css: '.ds-flex:has(.ds-button--iconLabelTertiary[role="button"])',
      },
    ],
    copyBtn: [
      {
        id: "deepseek.copy.first_action_btn",
        tier: 1,
        css: '.ds-flex:has([aria-label="朗读"]) > [role="button"]:first-child, .ds-flex:has([aria-label="本轮消耗额度"]) > [role="button"]:first-child, .ds-message + .ds-flex > [role="button"]:first-child',
      },
      {
        id: "deepseek.copy.aria_or_first_tertiary",
        tier: 2,
        css: '[role="button"][aria-label="复制"], [role="button"][aria-label="Copy"], button[aria-label="复制"], button[aria-label="Copy"], .ds-flex:has(.ds-button--iconLabelTertiary) > .ds-button--iconLabelTertiary[role="button"]:first-child',
      },
    ],
    artifactDownloadLink: [
      {
        id: "deepseek.artifact.direct_link",
        tier: 1,
        css: '.ds-message a[download], .ds-message a[href^="blob:"], .ds-message a[href*="download"]',
      },
      {
        id: "deepseek.artifact.code_download_btn",
        tier: 2,
        css: '.ds-message .md-code-block-banner [role="button"], .ds-message .md-code-block-banner button',
        textRegex: "^\\s*(下载|download)\\s*$",
      },
    ],
    researchProgress: [
      {
        id: "deepseek.progress.thinking_or_search",
        tier: 1,
        css: '.ds-message .ds-think-content, .ds-loading, [role="progressbar"]',
      },
      {
        id: "deepseek.progress.status_text",
        tier: 2,
        css: ".ds-message > div",
        maxTextLen: 120,
        textRegex: "正在思考|正在搜索|已搜索.*网页|thinking|searching",
      },
    ],
    busyBanner: [
      {
        id: "deepseek.busy.message_or_toast",
        tier: 1,
        css: ".ds-message, .ds-notification-container, .ds-toast, [role=\"alert\"]",
        textRegex: "服务器繁忙|server\\s+is\\s+busy",
      },
    ],
    wallSignals: {
      selectors: [
        'iframe[src*="challenges.cloudflare.com"]',
        "#cf-turnstile",
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="captcha"]',
        ".geetest_holder",
        "#nc_1_n1z",
        'input[type="password"]',
      ],
      textRegexes: [
        "verify you are human|确认您是真人|滑动验证|安全验证|just a moment|cloudflare",
        "请先登录|登录\\s*deepseek|手机号登录|密码登录|sign in|log in",
        "请求过于频繁|too many requests|rate limit",
      ],
    },
  },
};

export function normalizeDeepSeekMode(flags = {}) {
  const wantsDeepResearch = Boolean(
    flags.deepResearch ||
      flags["deep-research"] ||
      flags.mode === "deep_research" ||
      flags.mode === "deep-research"
  );
  const wantsTask = Boolean(flags.task || flags.mode === "task");
  const wantsSearch = Boolean(flags.search || flags.mode === "search");

  if (wantsDeepResearch) {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      'DeepSeek does not support --deep-research mode. Use --thinking (DeepThink) and/or --search instead.'
    );
  }
  if (wantsTask) {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      '--task is only supported for provider "gemini" (received "deepseek").'
    );
  }
  if (wantsSearch) return "search";
  return "standard";
}
