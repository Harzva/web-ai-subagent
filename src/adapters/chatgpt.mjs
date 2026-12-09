/**
 * ChatGPT (https://chatgpt.com/) site adapter.
 * Verified against live Ego Lite DOM (Dec 2026) with tiered ZH + EN bilingual fallbacks.
 */

export const CHATGPT_ADAPTER = {
  provider: "chatgpt",
  displayName: "ChatGPT",
  url: "https://chatgpt.com/",
  supportedModes: ["standard", "search", "deep_research"],
  loginUrlPatterns: [
    "auth.openai.com",
    "auth0.openai.com",
    "/auth/login",
    "accounts.google.com",
  ],
  timing: {
    stabilizeSecStandard: 4,
    stabilizeSecSearch: 5,
    stabilizeSecDeepResearch: 8,
    planWaitSec: 90,
    defaultTimeoutSec: 240,
    deepResearchTimeoutSec: 1500,
    minChars: 12,
  },
  selectors: {
    composer: [
      { id: "chatgpt.composer.pending_home", tier: 1, css: "textarea#pending-home-input" },
      { id: "chatgpt.composer.prompt_textarea", tier: 1, css: '#prompt-textarea, div#prompt-textarea[contenteditable="true"]' },
      { id: "chatgpt.composer.aria_zh_en", tier: 2, css: 'textarea[aria-label*="ChatGPT"], textarea[placeholder*="ChatGPT"], [contenteditable="true"][data-placeholder*="ChatGPT"]' },
      { id: "chatgpt.composer.generic_textbox", tier: 3, css: 'form textarea, form [contenteditable="true"][role="textbox"]' },
    ],
    sendBtn: [
      { id: "chatgpt.send.testid", tier: 1, css: 'button[data-testid="send-button"], button#composer-submit-button' },
      { id: "chatgpt.send.aria_zh_en", tier: 2, css: 'button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="提交"]' },
    ],
    stopBtn: [
      { id: "chatgpt.stop.testid", tier: 1, css: 'button[data-testid="stop-button"]' },
      { id: "chatgpt.stop.aria_zh_en", tier: 2, css: 'button[aria-label*="停止"], button[aria-label*="Stop" i]' },
    ],
    turnContainer: [
      { id: "chatgpt.turn.assistant_response", tier: 1, css: "[data-chatgpt-assistant-response]" },
      { id: "chatgpt.turn.assistant_role", tier: 1, css: '[data-message-author-role="assistant"]' },
      { id: "chatgpt.turn.response_body", tier: 1, css: "[data-response-body]" },
      { id: "chatgpt.turn.article", tier: 2, css: 'article[data-testid^="conversation-turn-"]:has([data-chatgpt-assistant-response]), article[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"]), article[data-turn="assistant"]' },
    ],
    turnContent: [
      { id: "chatgpt.content.dil_markdown", tier: 1, css: '[data-dil-response], [data-markdown-text-style="assistant-message"], [data-markdown-copy="contents"]' },
      { id: "chatgpt.content.markdown", tier: 1, css: ".markdown, .prose" },
      { id: "chatgpt.content.self", tier: 2, css: '[data-chatgpt-assistant-response], [data-message-author-role="assistant"], [data-response-body]' },
    ],
    deepResearchReportContainer: [
      { id: "chatgpt.dr.report", tier: 1, css: '[data-chatgpt-assistant-response] [data-dil-response], [data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown, article .markdown' },
    ],
    actionBar: [
      { id: "chatgpt.actions.copy_btn", tier: 1, css: 'button[data-testid="copy-turn-action-button"], button[aria-label="复制"], button[aria-label="Copy"]' },
      { id: "chatgpt.actions.aria_copy", tier: 2, css: 'button[aria-label*="复制"], button[aria-label*="Copy" i]' },
    ],
    copyBtn: [
      { id: "chatgpt.copy.testid", tier: 1, css: 'button[data-testid="copy-turn-action-button"], button[aria-label="复制"], button[aria-label="Copy"]' },
      { id: "chatgpt.copy.aria_zh_en", tier: 2, css: 'button[aria-label*="复制回答"], button[aria-label*="Copy response" i], button[aria-label*="复制"], button[aria-label*="Copy" i]' },
    ],
    toolsMenuBtn: [
      { id: "chatgpt.tools.plus_btn", tier: 1, css: 'form button[aria-label="添加文件等内容"], form button[data-testid="composer-plus-btn"], form button[aria-label*="Add files" i], form button[aria-label*="Attach" i]' },
      { id: "chatgpt.tools.composer_menu", tier: 2, css: 'form button[aria-haspopup="menu"], form button[aria-expanded]' },
    ],
    fileInput: [
      { id: "chatgpt.upload.file_input", tier: 1, css: 'input[type="file"]' },
    ],
    uploadFileMenuItem: [
      {
        id: "chatgpt.upload.menu_item",
        tier: 1,
        css: '[role="menuitem"], [role="menuitemradio"], button',
        textRegex: "上传照片和文件|上传文件|upload\\s*files?|add\\s+photos\\s*&\\s*files",
      },
    ],
    uploadChip: [
      {
        id: "chatgpt.upload.chip",
        tier: 1,
        css: '[data-testid*="attachment"], [data-testid*="file-tile"], form [aria-label*="Remove"], form button[aria-label*="移除"], form img[src^="blob:"]',
      },
    ],
    uploadSpinner: [
      {
        id: "chatgpt.upload.spinner",
        tier: 1,
        css: 'form [aria-busy="true"], form [role="progressbar"], form .animate-spin',
      },
    ],
    uploadErrorBanner: [
      {
        id: "chatgpt.upload.error",
        tier: 1,
        css: '[role="alert"], form [data-testid*="error"]',
      },
    ],
    devspaceAtOption: [
      {
        id: "chatgpt.devspace.at_option",
        tier: 1,
        css: '[role="option"], [role="menuitem"], [role="listbox"] button, [data-radix-popper-content-wrapper] [role="option"], [data-radix-popper-content-wrapper] button',
        textRegex: "\\bdevspace\\b",
      },
    ],
    devspaceComposerChip: [
      {
        id: "chatgpt.devspace.composer_chip",
        tier: 1,
        css: 'form [data-testid*="app"], form [data-testid*="connector"], form [data-testid*="tool"], form button, form span',
        textRegex: "^\\s*devspace\\s*$",
      },
    ],
    searchToggle: [
      { id: "chatgpt.search.direct_btn", tier: 1, css: 'form button[data-testid="composer-button-search"]' },
      { id: "chatgpt.search.menu_item", tier: 1, css: '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="dialog"] button, [data-radix-popper-content-wrapper] button, button', textRegex: "网页搜索|web\\s*search|search\\s+the\\s+web" },
    ],
    searchActiveBadge: [
      { id: "chatgpt.search.active_pill", tier: 1, css: 'form button[data-testid="composer-button-search"][aria-pressed="true"], form button[aria-pressed="true"], form button', textRegex: "^\\s*(搜索|网页搜索|search|web\\s*search)(\\s|$|×|✕)" },
      { id: "chatgpt.search.placeholder_hint", tier: 2, css: 'form textarea[placeholder*="搜索"], form textarea[placeholder*="Search" i], form [data-placeholder*="搜索"], form [data-placeholder*="Search" i]' },
    ],
    deepResearchToggle: [
      { id: "chatgpt.dr.menu_item", tier: 1, css: '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button', textRegex: "深度研究|deep\\s*research" },
    ],
    deepResearchActiveBadge: [
      { id: "chatgpt.dr.active_pill", tier: 1, css: 'form button[aria-pressed="true"], form button, [data-testid*="deep-research"]', textRegex: "深度研究|deep\\s*research" },
    ],
    planConfirmBtn: [
      { id: "chatgpt.dr.start", tier: 1, css: "button", textRegex: "^\\s*(开始研究|start\\s+research|继续研究|confirm)\\s*$" },
    ],
    researchProgress: [
      { id: "chatgpt.progress.status", tier: 1, css: '[data-testid="streaming-indicator"], .result-streaming, [role="progressbar"]' },
      { id: "chatgpt.progress.status_chip", tier: 2, css: 'article button, article [role="status"], [data-message-author-role="assistant"] [role="status"]', maxTextLen: 120, textRegex: "正在搜索网络|正在搜索|正在思考|正在分析|正在阅读|searching\\s+the\\s+web|searching\\.\\.\\.|thinking\\s+for|pro\\s+thinking" },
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
        "you'?ve reached your.*limit|usage cap|too many requests|请求过多|已达到.*上限",
        "log in or sign up|欢迎回来.*登录",
      ],
    },
  },
};

export function normalizeChatGptMode(flags = {}) {
  if (flags.deepResearch || flags.mode === "deep_research" || flags.mode === "deep-research") {
    return "deep_research";
  }
  if (flags.search || flags.mode === "search") {
    return "search";
  }
  return "standard";
}
