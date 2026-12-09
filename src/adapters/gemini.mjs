/**
 * Gemini (https://gemini.google.com/app) site adapter.
 * Verified against live Ego Lite DOM (Dec 2026) with tiered ZH + EN bilingual fallbacks.
 */

import { PreconditionError } from "../run-spec.mjs";

const GEMINI_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".heic",
  ".bmp",
  ".svg",
]);

const GEMINI_VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
]);

const GEMINI_MEDIA_EXTENSIONS = new Set([
  ...GEMINI_IMAGE_EXTENSIONS,
  ...GEMINI_VIDEO_EXTENSIONS,
]);

export const GEMINI_ADAPTER = {
  provider: "gemini",
  displayName: "Google Gemini",
  url: "https://gemini.google.com/app",
  supportedModes: ["standard", "search", "deep_research", "task"],
  modelAliases: {
    auto: ["auto", "自动"],
    hydrogen: ["hydrogen", "4 hydrogen", "flash", "快速"],
    neon: ["neon", "4 neon", "thinking", "思考"],
    carbon: ["carbon", "4 carbon", "pro"],
    argon: ["argon", "4 argon"],
  },
  thinkingAliases: {
    low: ["低", "快速", "low", "minimal"],
    medium: ["中", "深度适中", "medium"],
    high: ["高", "超级详尽", "high"],
  },
  geminiToolMenuItems: {
    canvas: { id: "gemini.tool.canvas", label: "Canvas", textRegex: "^\\s*Canvas\\b|\\bCanvas\\b" },
    image: { id: "gemini.tool.image", label: "制作图片", textRegex: "制作图片|create\\s+image|imagen" },
    video: { id: "gemini.tool.video", label: "制作视频", textRegex: "制作视频|create\\s+video|veo" },
    music: { id: "gemini.tool.music", label: "制作音乐", textRegex: "制作音乐|create\\s+music|lyria" },
  },
  atMentionApps: {
    skill: { id: "gemini.at.skill", label: "skill", textRegex: "\\bskill\\b" },
    drive: { id: "gemini.at.drive", label: "Google Drive", textRegex: "google\\s*云端硬盘|google\\s*drive" },
    docs: { id: "gemini.at.docs", label: "Google Docs", textRegex: "google\\s*docs|google\\s*文档" },
    sheets: { id: "gemini.at.sheets", label: "Google Sheets", textRegex: "google\\s*sheets|google\\s*表格" },
    gmail: { id: "gemini.at.gmail", label: "Gmail", textRegex: "\\bgmail\\b" },
    calendar: { id: "gemini.at.calendar", label: "Google Calendar", textRegex: "google\\s*日历|google\\s*calendar" },
    keep: { id: "gemini.at.keep", label: "Google Keep", textRegex: "google\\s*keep" },
    tasks: { id: "gemini.at.tasks", label: "Google Tasks", textRegex: "google\\s*tasks" },
    photos: { id: "gemini.at.photos", label: "Google Photos", textRegex: "google\\s*相册|google\\s*photos" },
    notebook: { id: "gemini.at.notebook", label: "Gemini Notebook", textRegex: "gemini\\s*notebook|notebooklm" },
    workspace: { id: "gemini.at.workspace", label: "Workspace", textRegex: "\\bworkspace\\b|google\\s*workspace" },
  },
  loginUrlPatterns: [
    "accounts.google.com",
    "signin",
    "servicelogin",
    "consent.google.com",
  ],
  timing: {
    stabilizeSecStandard: 4,
    stabilizeSecSearch: 5,
    stabilizeSecDeepResearch: 8,
    stabilizeSecTask: 3.5,
    planWaitSec: 90,
    defaultTimeoutSec: 240,
    taskTimeoutSec: 1200,
    deepResearchTimeoutSec: 1500,
    minChars: 12,
  },
  selectors: {
    composer: [
      { id: "gemini.composer.rich_ql", tier: 1, css: 'rich-textarea .ql-editor[role="textbox"], [data-test-id="prompt-input"][role="textbox"], [role="textbox"][data-lexical-editor="true"]' },
      { id: "gemini.composer.aria_zh_en", tier: 2, css: '[role="textbox"][aria-label*="Gemini"], [role="textbox"][aria-label*="提示"], [role="textbox"][aria-label*="prompt" i], [role="textbox"][aria-label*="任务"], [role="textbox"][aria-label*="task" i], [role="textbox"][aria-label*="follow-up" i], [role="textbox"][aria-label*="追问"]' },
      { id: "gemini.composer.contenteditable", tier: 3, css: 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [data-test-id="prompt-input"][contenteditable="true"]' },
    ],
    modeSegmentBtn: [
      { id: "gemini.mode.segment_btn", tier: 1, css: "button.gem-segmented-button-action" },
      { id: "gemini.mode.segment_fallback", tier: 2, css: '.gem-segmented-button button, [role="tablist"] button, [role="radiogroup"] button' },
    ],
    taskModeBtn: [
      { id: "gemini.mode.task_segment", tier: 1, css: "button.gem-segmented-button-action", textRegex: "^\\s*(任务|tasks?)\\s*$" },
      { id: "gemini.mode.task_segment_dup", tier: 2, css: 'button.gem-segmented-button-action, [role="tab"], [role="radio"]', textRegex: "^\\s*(任务|tasks?)(\\s+(任务|tasks?))?\\s*$" },
    ],
    chatModeBtn: [
      { id: "gemini.mode.chat_segment", tier: 1, css: "button.gem-segmented-button-action", textRegex: "^\\s*(对话|chat)\\s*$" },
      { id: "gemini.mode.chat_segment_dup", tier: 2, css: 'button.gem-segmented-button-action, [role="tab"], [role="radio"]', textRegex: "^\\s*(对话|chat)(\\s+(对话|chat))?\\s*$" },
    ],
    taskPlaceholderRegex: "描述任务|describe a task|输入\\s*@|关联应用|skill\\s*等更多功能|use\\s*@|skills?\\s+and\\s+more",
    sendBtn: [
      { id: "gemini.send.container_btn", tier: 1, css: '[data-test-id="send-button-container"] button, .send-button-container button, button[aria-label="发送"], button[aria-label="Send"], button[aria-label="Send message"], button[aria-label="Submit"]' },
      { id: "gemini.send.aria_zh_en", tier: 2, css: 'button[aria-label*="发送"]:not([aria-label*="反馈"]), button[aria-label*="Send" i]:not([aria-label*="feedback" i]), button[aria-label*="提交"]' },
      { id: "gemini.send.mat_icon", tier: 3, css: 'button.send-button, button[data-test-id="send-button"], button[data-testid="send-button"]' },
    ],
    modelPickerBtn: [
      { id: "gemini.model.bard_mode_btn", tier: 1, css: 'button[data-test-id="bard-mode-menu-button"]' },
      { id: "gemini.model.input_area_switch", tier: 2, css: 'button.input-area-switch, button[aria-label*="模式选择器"], button[aria-label*="mode picker" i], button[aria-label*="model" i]' },
    ],
    modelMenuItem: [
      { id: "gemini.model.option_radio", tier: 1, css: 'gem-menu-item[role="menuitemradio"], [data-test-id^="bard-mode-option-"]' },
      { id: "gemini.model.overlay_item", tier: 2, css: '.cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane gem-menu-item' },
    ],
    thinkingMenuTrigger: [
      { id: "gemini.thinking.menu_trigger", tier: 1, css: '.cdk-overlay-pane gem-menu-item[role="menuitem"]', textRegex: "思考等级|thinking" },
      { id: "gemini.thinking.menu_trigger_fallback", tier: 2, css: '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "思考等级|thinking\\s*level|thinking" },
    ],
    thinkingMenuItem: [
      { id: "gemini.thinking.menu_radio", tier: 1, css: '.cdk-overlay-pane gem-menu-item[role="menuitemradio"]' },
      { id: "gemini.thinking.menu_radio_fallback", tier: 2, css: '.cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="option"]' },
    ],
    fileInput: [
      { id: "gemini.upload.hidden_input", tier: 1, css: 'input[type="file"].hidden-file-input' },
      { id: "gemini.upload.generic_input", tier: 2, css: 'input[type="file"]' },
    ],
    uploadFileMenuItem: [
      { id: "gemini.upload.menu_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "上传文件|upload\\s*files?" },
      { id: "gemini.upload.menu_item_loose", tier: 2, css: 'gem-menu-item[role="menuitem"], [role="menuitem"], button', textRegex: "上传文件|upload\\s*files?|添加文件|add\\s*files?" },
    ],
    uploadChip: [
      { id: "gemini.upload.preview_chip", tier: 1, css: 'uploader-file-preview, file-preview-chip, .file-preview-container, [data-test-id*="file-preview"], [data-test-id*="attachment"], .input-area-container mat-chip, input-area-v2 img[src^="blob:"], input-area-v2 .file-name, li:has(button[aria-label^="Remove "]):not(:has([data-testid="device-chip-close"])), li:has(button[aria-label^="移除"]):not(:has([data-testid="device-chip-close"])), [data-base-ui-tooltip-trigger] img[src^="blob:"]' },
      { id: "gemini.upload.preview_fallback", tier: 2, css: 'input-area-v2 [aria-label*="移除"], input-area-v2 [aria-label*="Remove" i], input-area-v2 [data-test-id*="upload"], .file-preview, button[aria-label^="Remove "]:not([data-testid="device-chip-close"])' },
    ],
    uploadSpinner: [
      { id: "gemini.upload.progress_spinner", tier: 1, css: 'uploader-file-preview mat-progress-spinner, input-area-v2 mat-progress-spinner, input-area-v2 [aria-busy="true"], input-area-v2 [role="progressbar"], .upload-progress' },
      { id: "gemini.upload.progress_fallback", tier: 2, css: 'file-preview-chip mat-progress-spinner, .file-preview-container [role="progressbar"], .input-area-container mat-progress-bar' },
    ],
    uploadErrorBanner: [
      { id: "gemini.upload.error_banner", tier: 1, css: '.cdk-overlay-pane simple-snack-bar, [role="alert"], .error-banner' },
      { id: "gemini.upload.error_fallback", tier: 2, css: 'mat-snack-bar-container, .mat-mdc-snack-bar-label, input-area-v2 .error-message' },
    ],
    companionDownloadBtn: [
      { id: "gemini.companion.download_btn", tier: 1, css: "button, a", textRegex: "下载应用|download\\s+(the\\s+)?app" },
      { id: "gemini.companion.download_aria", tier: 2, css: 'button[aria-label*="下载应用"], button[aria-label*="Download" i], a[href*="download"]', textRegex: "下载应用|download\\s+(the\\s+)?app|companion" },
    ],
    companionConnectedChip: [
      { id: "gemini.companion.connected_chip", tier: 1, css: 'input-area-v2 button, input-area-v2 mat-chip, header button, [data-test-id*="companion"], [data-test-id*="device"], [data-testid="device-chip-close"], [data-testid*="device"]' },
      { id: "gemini.companion.connected_status", tier: 2, css: '[aria-label*="已连接"], [aria-label*="Connected" i], [aria-label*="Mac"], [data-test-id*="local-bridge"]' },
    ],
    taskStepProgress: [
      { id: "gemini.task.step_progress", tier: 1, css: '[data-test-id*="task-step"], .task-step-loading, .tool-call-progress, mat-progress-spinner, [role="progressbar"]' },
      { id: "gemini.task.step_fallback", tier: 2, css: 'mat-progress-bar, .task-progress, [aria-busy="true"]' },
    ],
    approvalCard: [
      { id: "gemini.task.approval_card", tier: 1, css: '[data-test-id*="approval"], [data-test-id*="permission"], [role="dialog"] button', textRegex: "允许|批准|确认执行|allow|approve|confirm\\s+action" },
      { id: "gemini.task.approval_fallback", tier: 2, css: '.cdk-overlay-pane button, model-response button, [role="alertdialog"] button', textRegex: "^\\s*(允许|批准|确认执行|始终允许|allow|approve|allow\\s+once|confirm\\s+action)\\s*$" },
    ],
    stopBtn: [
      { id: "gemini.stop.aria_zh_en", tier: 1, css: 'button[aria-label*="停止"], button[aria-label*="Stop" i], button[aria-label*="取消生成"]' },
      { id: "gemini.stop.class", tier: 2, css: 'button.stop-button, [data-test-id="stop-button"], button[data-testid="stop-button"]' },
    ],
    turnContainer: [
      { id: "gemini.turn.model_response", tier: 1, css: 'model-response, section[data-test-id="model-response"], [data-test-id="model-response"]' },
      { id: "gemini.turn.response_container", tier: 2, css: ".response-container, [data-response-id], message-content" },
    ],
    turnContent: [
      { id: "gemini.content.markdown", tier: 1, css: ".markdown, .markdown-main-panel, message-content .markdown" },
      { id: "gemini.content.message_content", tier: 2, css: "message-content, .model-response-text, .response-content" },
    ],
    deepResearchReportContainer: [
      { id: "gemini.dr.report_panel", tier: 1, css: "deep-research-immersive-panel, immersive-panel, .deep-research-report, [data-test-id*='deep-research']" },
      { id: "gemini.dr.markdown_panel", tier: 2, css: "response-container .markdown, model-response .markdown" },
    ],
    actionBar: [
      { id: "gemini.actions.message_actions", tier: 1, css: 'message-actions, [data-testid="chat-response-action-bar"], .response-footer, .buttons-container-v2, .action-buttons' },
      { id: "gemini.actions.copy_parent", tier: 2, css: 'button[aria-label*="复制"], button[aria-label*="Copy" i]' },
    ],
    copyBtn: [
      { id: "gemini.copy.copy_button_el", tier: 1, css: 'copy-button button[aria-label="复制"], copy-button button[aria-label="Copy"], copy-button button, button[data-testid="response-copy-button"]' },
      { id: "gemini.copy.aria_zh_en", tier: 2, css: 'message-actions button[aria-label="复制"], message-actions button[aria-label="Copy"], button[data-test-id="copy-button"], button[aria-label*="复制回答"], button[aria-label*="Copy response" i]' },
    ],
    toolsMenuBtn: [
      { id: "gemini.tools.aria_zh_en", tier: 1, css: 'button[aria-label="上传和工具"], button[aria-label*="Tools" i], button[aria-label*="工具"], button[aria-label*="Add files" i], button[aria-label*="Open input menu" i]' },
      { id: "gemini.tools.mat_menu", tier: 2, css: 'toolbox-drawer button, .toolbox-drawer-button, button[aria-haspopup="menu"]' },
    ],
    geminiToolMenuItem: [
      { id: "gemini.plus.tool_menu_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item[role="menuitemcheckbox"], .cdk-overlay-pane gem-menu-item[role="menuitem"], .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"]' },
      { id: "gemini.plus.tool_menu_btn", tier: 2, css: '.cdk-overlay-pane button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container button' },
    ],
    geminiToolMenuItems: {
      canvas: [
        { id: "gemini.plus.canvas_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "^\\s*Canvas\\b|\\bCanvas\\b" },
      ],
      image: [
        { id: "gemini.plus.image_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "制作图片|create\\s+image|imagen" },
      ],
      video: [
        { id: "gemini.plus.video_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "制作视频|create\\s+video|veo" },
      ],
      music: [
        { id: "gemini.plus.music_item", tier: 1, css: '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button', textRegex: "制作音乐|create\\s+music|lyria" },
      ],
    },
    atMentionOption: [
      { id: "gemini.at.overlay_option", tier: 1, css: '.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container button' },
      { id: "gemini.at.listbox_fallback", tier: 2, css: '[role="listbox"] [role="option"], .mat-mdc-autocomplete-panel mat-option, .cdk-overlay-pane mat-option' },
    ],
    atMentionApps: {
      skill: "skill",
      drive: "Google 云端硬盘|Google Drive",
      docs: "Google Docs|Google 文档",
      sheets: "Google Sheets|Google 表格",
      gmail: "Gmail",
      calendar: "Google 日历|Google Calendar",
      keep: "Google Keep",
      tasks: "Google Tasks",
      photos: "Google 相册|Google Photos",
      notebook: "Gemini Notebook|NotebookLM",
      workspace: "Workspace|Google Workspace",
    },
    canvasDownloadBtn: [
      { id: "gemini.canvas.download_btn", tier: 1, css: 'immersive-panel button[aria-label*="下载"], immersive-panel button[aria-label*="Download" i], [data-test-id*="canvas"] button[aria-label*="下载"], [data-test-id*="canvas"] button[aria-label*="Download" i]' },
      { id: "gemini.canvas.export_btn", tier: 2, css: 'immersive-panel button, [data-test-id*="canvas"] button', textRegex: "下载|导出|download|export" },
    ],
    generatedImageDownloadBtn: [
      { id: "gemini.image.download_btn", tier: 1, css: 'generated-image button[aria-label*="下载"], generated-image button[aria-label*="Download" i], model-response button[aria-label*="下载完整尺寸"], model-response button[aria-label*="Download full size" i]' },
      { id: "gemini.image.download_fallback", tier: 2, css: 'model-response button[aria-label*="下载图片"], model-response button[aria-label*="Download image" i], model-response a[download]' },
    ],
    deepResearchToggle: [
      { id: "gemini.dr.menu_item", tier: 1, css: 'gem-menu-item[role="menuitemcheckbox"], [role="menuitemcheckbox"], [role="menuitem"], button', textRegex: "deep\\s*research|深度研究" },
      { id: "gemini.dr.direct_chip", tier: 2, css: 'button[aria-label*="Deep Research" i], button[aria-label*="深度研究"]' },
    ],
    deepResearchActiveBadge: [
      { id: "gemini.dr.active_chip", tier: 1, css: 'button[aria-label*="取消选择 Deep Research" i], button[aria-label*="Remove Deep Research" i], button[aria-label*="Deselect Deep Research" i], .toolbox-drawer-item-deselect-button, [aria-pressed="true"]', textRegex: "deep\\s*research|深度研究" },
      { id: "gemini.dr.composer_badge", tier: 2, css: 'input-area-v2 button, input-container button, .input-area-container button, .toolbox-drawer-container button, mat-chip, [role="option"][aria-selected="true"]', textRegex: "deep\\s*research|深度研究" },
    ],
    searchToggle: [
      { id: "gemini.search.menu_item", tier: 1, css: 'gem-menu-item[role="menuitemcheckbox"], [role="menuitemcheckbox"], [role="menuitem"], button', textRegex: "在\\s*google\\s*上搜索|search\\s*(on\\s*)?google|google\\s*search" },
    ],
    searchActiveBadge: [
      { id: "gemini.search.active_chip", tier: 1, css: 'input-area-v2 button, input-container button, .input-area-container button, mat-chip, [aria-pressed="true"]', textRegex: "google|搜索|search" },
    ],
    planConfirmBtn: [
      { id: "gemini.dr.start_research", tier: 1, css: 'button[data-test-id="confirm-button"], button', textRegex: "^\\s*(开始研究|start\\s+research|开始深度研究|confirm\\s+plan|开始调研)\\s*$" },
      { id: "gemini.dr.start_research_loose", tier: 2, css: "button", textRegex: "开始研究|start\\s+research" },
    ],
    researchProgress: [
      { id: "gemini.progress.indicator", tier: 1, css: 'mat-progress-bar, [role="progressbar"], .research-progress, .thinking-indicator, .loading-indicator, deep-research-progress' },
      { id: "gemini.progress.status_chip", tier: 2, css: 'model-thoughts button, .thought-header, .status-text, .progress-label', maxTextLen: 140, textRegex: "正在研究|正在搜索|正在浏览|正在分析|正在撰写报告|正在思考|researching|browsing\\s+websites|analyzing\\s+results|searching\\s+the\\s+web|thinking" },
    ],
    wallSignals: {
      selectors: [
        'iframe[src*="challenges.cloudflare.com"]',
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        "#cf-turnstile",
        'a[href*="accounts.google.com/ServiceLogin"]',
      ],
      textRegexes: [
        "verify you are human|确认您是真人|安全验证|unusual traffic",
        "you'?ve reached your limit|reached the limit|已达到.*上限|使用次数已用完|配额已用完",
        "sign in to continue|登录以继续|请先登录",
      ],
    },
  },
};

export function normalizeGeminiMode(flags = {}) {
  const wantsDeepResearch = Boolean(
    flags.deepResearch ||
      flags["deep-research"] ||
      flags.mode === "deep_research" ||
      flags.mode === "deep-research"
  );
  const wantsTask = Boolean(flags.task || flags.mode === "task");
  const wantsSearch = Boolean(flags.search || flags.mode === "search");

  if (wantsTask && wantsDeepResearch) {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      "--task and --deep-research are mutually exclusive."
    );
  }
  if (wantsTask && wantsSearch) {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      "--task and --search are mutually exclusive."
    );
  }
  if (wantsTask) return "task";
  if (wantsDeepResearch) return "deep_research";
  if (wantsSearch) return "search";
  return "standard";
}

function getLowerExtension(filePath) {
  const str = String(filePath || "");
  const base = str.split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

function analyzeInputDescriptor(descriptor, fallbackIndex) {
  const index = typeof descriptor?.index === "number" ? descriptor.index : fallbackIndex;
  const multiple = descriptor?.multiple !== false;
  const acceptRaw = typeof descriptor?.accept === "string" ? descriptor.accept.trim().toLowerCase() : "";
  const tokens = acceptRaw
    ? acceptRaw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  const tokenSet = new Set(tokens);
  const isWildcard = tokens.length === 0 || tokenSet.has("*/*") || tokenSet.has("*");
  const hasImageAccept = tokens.some(
    (t) => t === "image/*" || t.startsWith("image/") || GEMINI_IMAGE_EXTENSIONS.has(t)
  );
  const hasVideoAccept = tokens.some(
    (t) => t === "video/*" || t.startsWith("video/") || GEMINI_VIDEO_EXTENSIONS.has(t)
  );
  const hasMediaAccept = hasImageAccept || hasVideoAccept;
  const hasDocAccept = tokens.some(
    (t) =>
      t === "text/*" ||
      t.startsWith("text/") ||
      t === "application/*" ||
      t.startsWith("application/") ||
      (t.startsWith(".") && !GEMINI_MEDIA_EXTENSIONS.has(t))
  );
  const isMediaDedicated = hasMediaAccept && !hasDocAccept && !isWildcard;
  const isDocDedicated = hasDocAccept && !hasMediaAccept && !isWildcard;

  return {
    index,
    multiple,
    tokenSet,
    isWildcard,
    hasImageAccept,
    hasVideoAccept,
    hasMediaAccept,
    hasDocAccept,
    isMediaDedicated,
    isDocDedicated,
  };
}

function pickDescriptorForFile(filePath, analyzedDescriptors) {
  const ext = getLowerExtension(filePath);
  const isImage = GEMINI_IMAGE_EXTENSIONS.has(ext);
  const isVideo = GEMINI_VIDEO_EXTENSIONS.has(ext);
  const isMedia = isImage || isVideo;

  if (isMedia) {
    if (ext) {
      const exactDedicated = analyzedDescriptors.find(
        (d) => d.isMediaDedicated && d.tokenSet.has(ext)
      );
      if (exactDedicated) return exactDedicated;
      const exactAny = analyzedDescriptors.find((d) => d.tokenSet.has(ext));
      if (exactAny) return exactAny;
    }
    if (isImage) {
      const dedicatedImg = analyzedDescriptors.find(
        (d) => d.isMediaDedicated && d.hasImageAccept
      );
      if (dedicatedImg) return dedicatedImg;
      const anyImg = analyzedDescriptors.find((d) => d.hasImageAccept);
      if (anyImg) return anyImg;
    }
    if (isVideo) {
      const dedicatedVid = analyzedDescriptors.find(
        (d) => d.isMediaDedicated && d.hasVideoAccept
      );
      if (dedicatedVid) return dedicatedVid;
      const anyVid = analyzedDescriptors.find((d) => d.hasVideoAccept);
      if (anyVid) return anyVid;
    }
    const wildcard = analyzedDescriptors.find((d) => d.isWildcard);
    if (wildcard) return wildcard;
    return null;
  }

  // Doc / code / archive / other files
  if (ext) {
    const exactDedicated = analyzedDescriptors.find(
      (d) => d.isDocDedicated && d.tokenSet.has(ext)
    );
    if (exactDedicated) return exactDedicated;
    const exactAny = analyzedDescriptors.find((d) => d.tokenSet.has(ext));
    if (exactAny) return exactAny;
  }
  const dedicatedDoc = analyzedDescriptors.find((d) => d.isDocDedicated);
  if (dedicatedDoc) return dedicatedDoc;
  const anyDoc = analyzedDescriptors.find((d) => d.hasDocAccept);
  if (anyDoc) return anyDoc;
  const wildcard = analyzedDescriptors.find((d) => d.isWildcard);
  if (wildcard) return wildcard;
  return null;
}

/**
 * Pure helper that dynamically classifies file paths onto Gemini's live file input
 * descriptors ({ index, accept, multiple }) based on each input's accept attribute.
 *
 * Returns an array of `{ inputIndex, paths }` entries (or `{ fallbackChooser: true, paths }`
 * for any files that do not match an available input descriptor).
 */
export function classifyFilesForGeminiInputs(filePaths, inputDescriptors) {
  const paths = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim()) : [];
  if (paths.length === 0) return [];

  const descriptors = Array.isArray(inputDescriptors) ? inputDescriptors : [];
  if (descriptors.length === 0) {
    return [{ fallbackChooser: true, paths: [...paths] }];
  }

  const analyzed = descriptors.map((d, i) => analyzeInputDescriptor(d, i));
  const grouped = new Map();
  const fallbackPaths = [];

  for (const filePath of paths) {
    const matched = pickDescriptorForFile(filePath, analyzed);
    if (!matched) {
      fallbackPaths.push(filePath);
      continue;
    }
    if (!grouped.has(matched.index)) {
      grouped.set(matched.index, { descriptor: matched, paths: [] });
    }
    grouped.get(matched.index).paths.push(filePath);
  }

  const plan = [];
  for (const [inputIndex, entry] of grouped.entries()) {
    if (!entry.descriptor.multiple && entry.paths.length > 1) {
      for (const singlePath of entry.paths) {
        plan.push({ inputIndex, paths: [singlePath] });
      }
    } else {
      plan.push({ inputIndex, paths: entry.paths });
    }
  }

  if (fallbackPaths.length > 0) {
    plan.push({ fallbackChooser: true, paths: fallbackPaths });
  }

  return plan;
}
