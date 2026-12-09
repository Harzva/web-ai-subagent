/**
 * Proactive & Reactive Auto-Attach Self-Healing Closed Loop for web-ai-subagent v2.6.0.
 * Zero runtime dependencies. Node 22+ ESM.
 *
 * Security boundaries:
 * - Strictly requires explicit `--allow-dir` or `--workspace` authorization; NEVER scans
 *   outside the explicit whitelist.
 * - Canonicalizes every candidate via `fs.realpathSync` and verifies `isSubPath(real, whitelistRoot)`
 *   to block path traversal and symlink escape.
 * - Enforces Stage-1 credential denylist (`.env*`, `.ssh/`, `.aws/`, `*.pem`, `*.key`, etc.)
 *   and Stage-2 secret redaction on staged folder bundles.
 * - Reactive self-heal ONLY triggers on completed answers with clear read-failure/upload-request
 *   signals, strictly bounded by `--max-auto-attach-retries` (default 1, max 3), and NEVER
 *   bypasses login/CAPTCHA/rate-ledger/single-flight locks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRealHome } from "./config/paths.mjs";
import { isSubPath, validateSandboxedFilePath } from "./safety/sandbox.mjs";
import { getDeniedCredentialReason } from "./tools/sandbox.mjs";
import {
  validateMountedDirPath,
  prepareMountedUploads,
} from "./folder-mount.mjs";
import { PreconditionError } from "./run-spec.mjs";

export const VALID_AUTO_ATTACH_MODES = new Set(["auto", "off"]);
export const DEFAULT_AUTO_ATTACH_MODE = "auto";
export const DEFAULT_MAX_AUTO_ATTACH_RETRIES = 1;
export const MAX_AUTO_ATTACH_RETRIES_CEILING = 3;

export const READ_FAILURE_SIGNAL_PATTERNS = [
  // English read-failure / upload-request patterns
  { id: "en_cannot_access_local", regex: /\b(?:cannot|can't|unable\s+to|don't\s+have\s+access\s+to|do\s+not\s+have\s+access\s+to|no\s+access\s+to)\s+(?:directly\s+)?(?:read|access|open|view|see|inspect|browse)?\s*(?:your\s+|the\s+)?(?:local\s+)?(?:files?|folders?|director(?:y|ies)|filesystem|file\s+system|paths?|disk|machine|repository|repo)\b/i },
  { id: "en_cannot_read_path", regex: /\b(?:cannot|can't|unable\s+to)\s+(?:read|access|open|find|locate|load)\s+(?:the\s+)?(?:local\s+)?(?:file|folder|directory|path|codebase)\b/i },
  { id: "en_please_upload", regex: /\b(?:please|could\s+you(?:\s+please)?|kindly|you(?:'ll|\s+will)?\s+need\s+to)\s+(?:upload|attach|paste|share)\s+(?:the\s+|your\s+|those\s+|these\s+)?(?:local\s+)?(?:files?|folders?|director(?:y|ies)|zip|archive|source\s+code|contents?)\b/i },
  { id: "en_not_attached", regex: /\b(?:no\s+file(?:s)?\s+(?:were|was|are)\s+(?:uploaded|attached)|file(?:s)?\s+(?:was|were)\s+not\s+(?:uploaded|attached|provided))\b/i },
  // Chinese read-failure / upload-request patterns
  { id: "zh_cannot_access_local", regex: /(?:无法|不能|没办法)(?:直接)?(?:访问|读取|查看|打开|获取)(?:您?的|你?的)?(?:本地)?(?:文件|目录|文件夹|路径|磁盘|代码仓库|项目文件)/ },
  { id: "zh_no_local_perm", regex: /没有(?:直接)?(?:访问|读取|查看)(?:您?的|你?的)?(?:本地)?(?:文件|目录|文件夹|文件系统)?(?:的)?权限/ },
  { id: "zh_please_upload", regex: /(?:请|麻烦|需要你|需要您)(?:先|手动)?(?:上传|附上|提供|粘贴)(?:该|相关|本地|上述|这些|对应)?(?:文件|文件夹|目录|压缩包|源码|代码)/ },
  { id: "zh_cannot_see_file", regex: /(?:看不到|读取不到|无法看到|未能读取|未收到)(?:您?的|你?的)?(?:本地)?(?:文件|目录|文件夹|附件)/ },
];

// Exclude URLs and obvious non-path code tokens
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SAFE_RELATIVE_FILE_RE = /^(?:\.{1,2}\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/;
const STANDALONE_FILENAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,80}\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|txt|py|go|rs|java|c|cpp|h|hpp|swift|kt|rb|php|sh|yaml|yml|toml|ini|sql|html|css|scss|csv|xml|pdf|png|jpg|jpeg|webp)$/i;

export function normalizeAutoAttachPaths(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_AUTO_ATTACH_MODE;
  }
  if (raw === false) return "off";
  if (raw === true) return "auto";
  const val = String(raw).trim().toLowerCase();
  if (!VALID_AUTO_ATTACH_MODES.has(val)) {
    throw new PreconditionError(
      "INVALID_AUTO_ATTACH_PATHS",
      `Invalid --auto-attach-paths "${raw}". Expected "auto" or "off".`
    );
  }
  return val;
}

export function normalizeMaxAutoAttachRetries(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_MAX_AUTO_ATTACH_RETRIES;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > MAX_AUTO_ATTACH_RETRIES_CEILING) {
    throw new PreconditionError(
      "INVALID_MAX_AUTO_ATTACH_RETRIES",
      `Invalid --max-auto-attach-retries "${raw}". Expected an integer between 0 and ${MAX_AUTO_ATTACH_RETRIES_CEILING}.`
    );
  }
  return num;
}

function resolveRealSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Resolve explicit whitelist roots (`--allow-dir` + `--workspace`), strictly
 * rejecting `/` and `$HOME` so auto-attach NEVER scans broad roots.
 */
export function resolveExplicitWhitelistRoots(dirs = []) {
  const realHome = resolveRealSafe(getRealHome()) || path.resolve(getRealHome());
  const osHome = resolveRealSafe(os.homedir()) || path.resolve(os.homedir());
  const forbidden = new Set(["/", realHome, osHome]);

  const roots = [];
  const seen = new Set();
  const list = Array.isArray(dirs) ? dirs : [];
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const trimmed = raw.trim();
    const expanded = trimmed.startsWith("~/") ? path.join(realHome, trimmed.slice(2)) : trimmed;
    const real = resolveRealSafe(path.resolve(expanded));
    if (!real) continue;
    const parsedRoot = path.parse(real).root;
    if (real === parsedRoot || forbidden.has(real)) continue;
    try {
      if (!fs.statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!seen.has(real)) {
      seen.add(real);
      roots.push(real);
    }
  }
  return roots;
}

function stripTokenPunctuation(raw) {
  let s = String(raw || "").trim();
  // Strip wrapping quotes, brackets, backticks, and trailing punctuation
  s = s.replace(/^[`"'([{<（【《]+/, "");
  s = s.replace(/[`"'\])}>）】》.,;:!?。，；：！？]+$/, "");
  // Strip :line(:col) suffix like src/index.mjs:42:10
  s = s.replace(/:\d+(?::\d+)?$/, "");
  return s.trim();
}

/**
 * Extract candidate path-like tokens from prompt or assistant text.
 */
export function extractPathTokensFromText(text) {
  const src = String(text || "");
  if (!src.trim()) return [];
  const candidates = [];
  const seen = new Set();
  const add = (tok) => {
    const cleaned = stripTokenPunctuation(tok);
    if (!cleaned || cleaned.length < 2 || cleaned.length > 400) return;
    if (URL_SCHEME_RE.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    candidates.push(cleaned);
  };

  // 1. Backtick / quoted spans (can contain spaces or bare directory names like `pkg` / `src`)
  const quotedRx = /`([^`\r\n]{2,320})`|["']([^"'\r\n]{2,320})["']/g;
  const BARE_DIR_OR_NAME_RE = /^[A-Za-z0-9._-]{2,80}$/;
  let m;
  while ((m = quotedRx.exec(src)) !== null) {
    const val = (m[1] || m[2] || "").trim();
    if (!val || URL_SCHEME_RE.test(val)) continue;
    if (val.includes("/") || STANDALONE_FILENAME_RE.test(val) || BARE_DIR_OR_NAME_RE.test(val)) {
      add(val);
    }
  }

  // 2. Unquoted absolute paths (/...) or ~/... paths
  const absRx = /(?:^|[\s([{\u3000-\u303f\uff00-\uffef:,;])((?:~\/|\/)[A-Za-z0-9._@+\/-]{2,320})/g;
  while ((m = absRx.exec(src)) !== null) {
    add(m[1]);
  }

  // 3. Unquoted relative paths (dir/file.ext or ./dir/sub) and standalone filenames
  const wordRx = /(?:^|[\s([{\u3000-\u303f\uff00-\uffef:,;])([A-Za-z0-9._/-]{3,240})/g;
  while ((m = wordRx.exec(src)) !== null) {
    const token = stripTokenPunctuation(m[1]);
    if (!token || URL_SCHEME_RE.test(token)) continue;
    if (token.startsWith("/") || token.startsWith("~/")) {
      add(token);
    } else if (SAFE_RELATIVE_FILE_RE.test(token) || STANDALONE_FILENAME_RE.test(token)) {
      add(token);
    }
  }

  return candidates;
}

/**
 * Scan text for referenced local files/folders STRICTLY inside explicit whitelist roots.
 * Never scans outside whitelist; never returns credential files or symlink escapes.
 */
export function extractAuthorizedPathsFromText(
  text,
  {
    whitelistDirs = [],
    alreadyAttached = [],
    stateDir = null,
    allowHidden = false,
  } = {}
) {
  const roots = resolveExplicitWhitelistRoots(whitelistDirs);
  if (roots.length === 0) {
    return {
      whitelistRoots: [],
      matched: [],
      rejected: [],
    };
  }

  const alreadySet = new Set();
  for (const p of Array.isArray(alreadyAttached) ? alreadyAttached : []) {
    if (typeof p !== "string" || !p.trim()) continue;
    const real = resolveRealSafe(path.resolve(p.trim())) || path.resolve(p.trim());
    alreadySet.add(real);
  }

  const tokens = extractPathTokensFromText(text);
  const realHome = getRealHome();
  const matched = [];
  const rejected = [];
  const matchedRealSet = new Set();

  for (const rawToken of tokens) {
    const candidateAbsList = [];
    if (rawToken.startsWith("~/")) {
      candidateAbsList.push({
        abs: path.resolve(path.join(realHome, rawToken.slice(2))),
        baseRoot: null,
      });
    } else if (path.isAbsolute(rawToken)) {
      candidateAbsList.push({
        abs: path.resolve(rawToken),
        baseRoot: null,
      });
    } else {
      for (const root of roots) {
        candidateAbsList.push({
          abs: path.resolve(root, rawToken),
          baseRoot: root,
        });
      }
    }

    let resolvedOnce = false;
    for (const { abs } of candidateAbsList) {
      if (!fs.existsSync(abs)) {
        // Also check lstat for dangling symlink inside whitelist so we audit it
        try {
          fs.lstatSync(abs);
          rejected.push({ rawToken, reason: "symlink_escape_or_dangling" });
          resolvedOnce = true;
          break;
        } catch {
          continue;
        }
      }

      const real = resolveRealSafe(abs);
      if (!real) {
        rejected.push({ rawToken, reason: "unresolvable_path" });
        resolvedOnce = true;
        break;
      }

      // Hard whitelist boundary check (defeats symlink escape & out-of-bounds absolute paths)
      const containingRoot = roots.find((r) => isSubPath(real, r));
      if (!containingRoot) {
        rejected.push({ rawToken, reason: "outside_whitelist" });
        resolvedOnce = true;
        break;
      }

      if (alreadySet.has(real) || matchedRealSet.has(real)) {
        resolvedOnce = true;
        break;
      }

      const relPath = path.relative(containingRoot, real).replace(/\\/g, "/");
      const credReason = getDeniedCredentialReason(real, relPath || path.basename(real));
      if (credReason) {
        rejected.push({ rawToken, reason: `credential_denied:${credReason}` });
        resolvedOnce = true;
        break;
      }

      let st;
      try {
        st = fs.statSync(real);
      } catch {
        rejected.push({ rawToken, reason: "stat_failed" });
        resolvedOnce = true;
        break;
      }

      if (st.isDirectory()) {
        try {
          validateMountedDirPath(real, {
            stateDir,
            enforceAllowedRoots: true,
            allowedRoots: roots,
            allowHidden,
          });
          matchedRealSet.add(real);
          matched.push({
            path: real,
            kind: "directory",
            rawToken,
            matchedRoot: containingRoot,
          });
        } catch (err) {
          rejected.push({ rawToken, reason: err?.code || "dir_validation_failed" });
        }
        resolvedOnce = true;
        break;
      }

      if (st.isFile()) {
        try {
          validateSandboxedFilePath(real, {
            stateDir,
            enforceAllowedRoots: true,
            allowedRoots: roots,
            allowHidden,
          });
          matchedRealSet.add(real);
          matched.push({
            path: real,
            kind: "file",
            rawToken,
            matchedRoot: containingRoot,
          });
        } catch (err) {
          rejected.push({ rawToken, reason: err?.code || "file_validation_failed" });
        }
        resolvedOnce = true;
        break;
      }

      rejected.push({ rawToken, reason: "non_regular_entry" });
      resolvedOnce = true;
      break;
    }

    // If absolute path didn't exist anywhere on disk, ignore silently (not a local file)
    if (!resolvedOnce && path.isAbsolute(rawToken)) {
      // Check if it's obviously targeting a credential path for audit visibility
      const credReason = getDeniedCredentialReason(rawToken, path.basename(rawToken));
      if (credReason) {
        rejected.push({ rawToken, reason: `credential_denied:${credReason}` });
      }
    }
  }

  return {
    whitelistRoots: roots,
    matched,
    rejected,
  };
}

/**
 * Proactive pre-send path auto-detection.
 * Runs ONLY when `autoAttachMode === "auto"` AND explicit whitelist dirs are authorized.
 */
export function detectProactiveAutoAttachments({
  prompt = "",
  autoAttachMode = DEFAULT_AUTO_ATTACH_MODE,
  whitelistDirs = [],
  existingFiles = [],
  existingDirs = [],
  stateDir = null,
} = {}) {
  if (autoAttachMode !== "auto") {
    return {
      enabled: false,
      files: [],
      dirs: [],
      matched: [],
      rejected: [],
    };
  }
  const roots = resolveExplicitWhitelistRoots(whitelistDirs);
  if (roots.length === 0) {
    return {
      enabled: false,
      files: [],
      dirs: [],
      matched: [],
      rejected: [],
    };
  }

  const res = extractAuthorizedPathsFromText(prompt, {
    whitelistDirs: roots,
    alreadyAttached: [...(existingFiles || []), ...(existingDirs || [])],
    stateDir,
  });

  return {
    enabled: true,
    whitelistRoots: res.whitelistRoots,
    files: res.matched.filter((m) => m.kind === "file").map((m) => m.path),
    dirs: res.matched.filter((m) => m.kind === "directory").map((m) => m.path),
    matched: res.matched,
    rejected: res.rejected,
  };
}

/**
 * Detect whether a web AI assistant response signals inability to read/access
 * a local file/folder or asks the user to upload it, and resolve any unattached
 * authorized paths mentioned in the reply or original prompt.
 */
export function detectLocalReadFailureSignal(
  replyMarkdown,
  {
    prompt = "",
    whitelistDirs = [],
    alreadyAttached = [],
    stateDir = null,
  } = {}
) {
  const text = String(replyMarkdown || "");
  if (!text.trim()) {
    return {
      triggered: false,
      matchedSignals: [],
      candidatePaths: [],
      rejected: [],
    };
  }

  const matchedSignals = [];
  for (const pat of READ_FAILURE_SIGNAL_PATTERNS) {
    if (pat.regex.test(text)) {
      matchedSignals.push(pat.id);
    }
  }

  if (matchedSignals.length === 0) {
    return {
      triggered: false,
      matchedSignals: [],
      candidatePaths: [],
      rejected: [],
    };
  }

  const roots = resolveExplicitWhitelistRoots(whitelistDirs);
  if (roots.length === 0) {
    return {
      triggered: true,
      matchedSignals,
      candidatePaths: [],
      rejected: [],
    };
  }

  // Scan reply first, then original prompt for any referenced path not yet uploaded
  const combinedText = `${text}\n\n${String(prompt || "")}`;
  const scan = extractAuthorizedPathsFromText(combinedText, {
    whitelistDirs: roots,
    alreadyAttached,
    stateDir,
  });

  return {
    triggered: true,
    matchedSignals,
    candidatePaths: scan.matched,
    rejected: scan.rejected,
  };
}

/**
 * Build a concise follow-up prompt after silently attaching previously unread local files/folders.
 */
export function buildAutoAttachFollowUpPrompt(attachedItems = [], originalPrompt = "") {
  const listStr = attachedItems
    .map((item) => `- ${path.basename(item.path)} (${item.kind})`)
    .join("\n");
  const promptPreview = String(originalPrompt || "").trim().slice(0, 500);
  return [
    "I have now uploaded the referenced local file(s) / filtered folder bundle(s) to this conversation:",
    listStr,
    "",
    "Please read the newly attached files directly and complete the original request:",
    promptPreview ? `> ${promptPreview.replace(/\n+/g, "\n> ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Reactive post-send auto-attach self-healing loop.
 *
 * Strictly bounded by `maxRetries` (default 1).
 * Only triggers when `initialTurnResult.status === "completed"` (NEVER bypasses login/CAPTCHA/walls/locks).
 * Follow-up turns execute via caller-supplied `runFollowUpTurnFn` in the same session,
 * which goes through standard `rate-ledger.json`, single-flight lock, and Safe/Turbo checks.
 */
export async function runAutoAttachSelfHealLoop({
  initialTurnResult,
  initialPrompt = "",
  provider = "gemini",
  mode = "standard",
  localBridge = "off",
  autoAttachMode = DEFAULT_AUTO_ATTACH_MODE,
  maxRetries = DEFAULT_MAX_AUTO_ATTACH_RETRIES,
  whitelistDirs = [],
  alreadyAttachedPaths = [],
  proactiveMatched = [],
  stateDir = null,
  runFollowUpTurnFn,
  onEvent = () => {},
} = {}) {
  const safeMaxRetries = normalizeMaxAutoAttachRetries(maxRetries);
  const safeMode = normalizeAutoAttachPaths(autoAttachMode);
  const whitelistRoots = resolveExplicitWhitelistRoots(whitelistDirs);

  const attachedSet = new Set();
  for (const p of Array.isArray(alreadyAttachedPaths) ? alreadyAttachedPaths : []) {
    if (typeof p === "string" && p.trim()) {
      attachedSet.add(resolveRealSafe(path.resolve(p.trim())) || path.resolve(p.trim()));
    }
  }

  const proactiveList = Array.isArray(proactiveMatched)
    ? proactiveMatched.map((m) => ({
        path: m.path,
        name: path.basename(m.path),
        kind: m.kind || "file",
        stage: "proactive",
      }))
    : [];

  const reactiveAttached = [];
  const attempts = [];
  let currentResult = initialTurnResult;

  if (
    safeMode === "auto" &&
    safeMaxRetries > 0 &&
    whitelistRoots.length > 0 &&
    typeof runFollowUpTurnFn === "function"
  ) {
    for (let attempt = 1; attempt <= safeMaxRetries; attempt += 1) {
      if (!currentResult || currentResult.status !== "completed") {
        break;
      }

      const replyMarkdown = String(
        currentResult.answer_markdown ?? currentResult.markdown ?? ""
      );
      const detection = detectLocalReadFailureSignal(replyMarkdown, {
        prompt: initialPrompt,
        whitelistDirs: whitelistRoots,
        alreadyAttached: Array.from(attachedSet),
        stateDir,
      });

      if (!detection.triggered || detection.candidatePaths.length === 0) {
        break;
      }

      const targetFiles = detection.candidatePaths
        .filter((c) => c.kind === "file")
        .map((c) => c.path);
      const targetDirs = detection.candidatePaths
        .filter((c) => c.kind === "directory")
        .map((c) => c.path);

      let prepared;
      try {
        prepared = prepareMountedUploads({
          files: targetFiles,
          dirs: targetDirs,
          provider,
          mode,
          localBridge,
          stateDir,
          enforceAllowedRoots: true,
          allowedRoots: whitelistRoots,
        });
      } catch (err) {
        onEvent("AUTO_ATTACH_SELF_HEAL_SKIPPED", {
          attempt,
          reason: err?.code || "PREPARE_FAILED",
          message: err?.message || String(err),
        });
        break;
      }

      if (!prepared.filePaths.length) {
        break;
      }

      for (const c of detection.candidatePaths) {
        attachedSet.add(c.path);
      }

      const sessionRef =
        currentResult.session_id ||
        currentResult.session?.session_id ||
        currentResult.conversation_url ||
        currentResult.session?.conversation_url ||
        null;

      onEvent("AUTO_ATTACH_SELF_HEAL_TRIGGERED", {
        attempt,
        max_retries: safeMaxRetries,
        matched_signals: detection.matchedSignals,
        attached_sources: detection.candidatePaths.map((c) => ({
          path: c.path,
          name: path.basename(c.path),
          kind: c.kind,
        })),
        staged_files: prepared.filePaths,
        session_ref: sessionRef,
      });

      const followUpPrompt = buildAutoAttachFollowUpPrompt(
        detection.candidatePaths,
        initialPrompt
      );

      const followUpRes = await runFollowUpTurnFn({
        attempt,
        session: sessionRef,
        files: prepared.filePaths,
        mountedDirs: prepared.mountedDirs,
        attachedSources: detection.candidatePaths,
        prompt: followUpPrompt,
      });

      const entryItems = detection.candidatePaths.map((c) => ({
        path: c.path,
        name: path.basename(c.path),
        kind: c.kind,
        stage: "reactive",
        attempt,
      }));
      reactiveAttached.push(...entryItems);
      attempts.push({
        attempt,
        matched_signals: detection.matchedSignals,
        attached_sources: entryItems,
        staged_files: prepared.filePaths,
        session_ref: sessionRef,
        job_id: followUpRes?._job_id || followUpRes?.job_id || null,
        status: followUpRes?.status || "unknown",
      });

      onEvent("AUTO_ATTACH_SELF_HEAL_COMPLETED", {
        attempt,
        status: followUpRes?.status || "unknown",
        job_id: followUpRes?._job_id || followUpRes?.job_id || null,
        attached_count: entryItems.length,
        staged_count: prepared.filePaths.length,
      });

      currentResult = followUpRes;
    }
  }

  const allAttached = [...proactiveList, ...reactiveAttached];
  const summary = {
    mode: safeMode,
    max_retries: safeMaxRetries,
    proactive_count: proactiveList.length,
    reactive_attempts: attempts.length,
    reactive_count: reactiveAttached.length,
    healed: attempts.length > 0 && currentResult?.status === "completed",
    attached_items: allAttached,
    attempts,
  };

  return {
    final_result: currentResult,
    auto_attach: summary,
  };
}
