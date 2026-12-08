/**
 * Page-scoped main-world clipboard interception (zero OS pasteboard contact),
 * consistency validation against target Turn innerText, clean DOM-to-Markdown
 * fallback, and passive external citation extraction/normalization.
 */

const INTERNAL_OR_NON_CITATION_HOSTS = new Set([
  "gemini.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "openai.com",
  "accounts.google.com",
  "auth.openai.com",
  "auth0.openai.com",
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
]);

const TRACKING_PARAM_PREFIXES = ["utm_"];
const TRACKING_PARAMS_EXACT = new Set([
  "ref",
  "ref_src",
  "fbclid",
  "gclid",
  "dclid",
  "mc_cid",
  "mc_eid",
  "si",
  "spm",
  "ved",
  "usg",
  "source",
  "feature",
  "igshid",
]);

/**
 * Returns a self-contained browser JS string safe for
 * `page.cdp("Page.addScriptToEvaluateOnNewDocument", { source })`
 * AND idempotent injection via `page.evaluate(...)`.
 *
 * Strictly page-scoped: NEVER touches BrowserContext or macOS system clipboard.
 */
export function buildClipboardHookInitScript() {
  return `(() => {
  if (window.__WEB_AI_RESEARCH_CLIP_INSTALLED__) return;
  Object.defineProperty(window, "__WEB_AI_RESEARCH_CLIP_INSTALLED__", {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false,
  });

  const ARM_TTL_MS = 15000;

  function getActiveArm() {
    const arm = window.__WEB_AI_RESEARCH_CLIP_ARMED__;
    if (!arm || !arm.nonce) return null;
    if (Date.now() - (arm.armedAt || 0) > ARM_TTL_MS) {
      window.__WEB_AI_RESEARCH_CLIP_ARMED__ = null;
      return null;
    }
    return arm;
  }

  function recordCapture(text, via, mime) {
    const arm = getActiveArm();
    if (!arm) return false;
    const str = typeof text === "string" ? text : String(text ?? "");
    if (!str.trim()) return false;
    const prev = window.__WEB_AI_RESEARCH_CLIP_CAPTURE__;
    // Prefer text/markdown over text/plain if same nonce already captured
    if (prev && prev.nonce === arm.nonce && prev.mime === "text/markdown" && mime !== "text/markdown") {
      return true;
    }
    window.__WEB_AI_RESEARCH_CLIP_CAPTURE__ = {
      nonce: arm.nonce,
      text: str,
      via,
      mime: mime || "text/plain",
      ts: Date.now(),
    };
    return true;
  }

  // 1. Intercept Clipboard.prototype.writeText
  if (typeof Clipboard !== "undefined" && Clipboard.prototype && typeof Clipboard.prototype.writeText === "function") {
    const origWriteText = Clipboard.prototype.writeText;
    Clipboard.prototype.writeText = function patchedWriteText(text) {
      if (getActiveArm()) {
        recordCapture(text, "writeText", "text/plain");
        return Promise.resolve();
      }
      return origWriteText.apply(this, arguments);
    };
  }

  // 2. Intercept Clipboard.prototype.write (unwrap ClipboardItem Blobs)
  if (typeof Clipboard !== "undefined" && Clipboard.prototype && typeof Clipboard.prototype.write === "function") {
    const origWrite = Clipboard.prototype.write;
    Clipboard.prototype.write = async function patchedWrite(items) {
      if (getActiveArm()) {
        try {
          const list = Array.isArray(items) ? items : Array.from(items || []);
          for (const item of list) {
            if (!item || typeof item.getType !== "function") continue;
            const types = Array.isArray(item.types) ? item.types : [];
            const preferred = ["text/markdown", "text/plain", "text/html"];
            let captured = false;
            for (const mime of preferred) {
              if (types.includes(mime)) {
                const blob = await item.getType(mime);
                if (blob && typeof blob.text === "function") {
                  const txt = await blob.text();
                  if (txt && txt.trim()) {
                    recordCapture(txt, "write", mime);
                    captured = true;
                    if (mime === "text/markdown" || mime === "text/plain") break;
                  }
                }
              }
            }
            if (captured) break;
          }
        } catch (err) {
          window.__WEB_AI_RESEARCH_CLIP_ERR__ = String(err);
        }
        return undefined;
      }
      return origWrite.apply(this, arguments);
    };
  }

  // 3. Intercept DataTransfer.prototype.setData + copy event + document.execCommand("copy")
  if (typeof DataTransfer !== "undefined" && DataTransfer.prototype && typeof DataTransfer.prototype.setData === "function") {
    const origSetData = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function patchedSetData(format, data) {
      if (getActiveArm()) {
        const fmt = String(format || "").toLowerCase();
        if (fmt === "text/markdown" || fmt === "text/plain" || fmt === "text") {
          recordCapture(data, "copy_event_setData", fmt === "text/markdown" ? "text/markdown" : "text/plain");
          return;
        }
      }
      return origSetData.apply(this, arguments);
    };
  }

  document.addEventListener(
    "copy",
    (e) => {
      if (!getActiveArm()) return;
      try {
        const dt = e.clipboardData;
        if (dt && typeof dt.getData === "function") {
          const md = dt.getData("text/markdown");
          const plain = dt.getData("text/plain");
          if (md && md.trim()) recordCapture(md, "copy_event", "text/markdown");
          else if (plain && plain.trim()) recordCapture(plain, "copy_event", "text/plain");
        }
        // Prevent writing to OS system pasteboard during armed capture
        e.preventDefault();
      } catch {
        // ignore
      }
    },
    false
  );

  if (typeof Document !== "undefined" && Document.prototype && typeof Document.prototype.execCommand === "function") {
    const origExecCommand = Document.prototype.execCommand;
    Document.prototype.execCommand = function patchedExecCommand(commandId) {
      if (String(commandId || "").toLowerCase() === "copy" && getActiveArm()) {
        try {
          const dt = typeof DataTransfer === "function" ? new DataTransfer() : null;
          let ev;
          if (typeof ClipboardEvent === "function" && dt) {
            ev = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: dt });
          } else {
            ev = new Event("copy", { bubbles: true, cancelable: true });
          }
          document.dispatchEvent(ev);
          const arm = getActiveArm();
          const cur = window.__WEB_AI_RESEARCH_CLIP_CAPTURE__;
          if (!cur || cur.nonce !== arm.nonce) {
            const sel = window.getSelection ? window.getSelection().toString() : "";
            if (sel && sel.trim()) {
              recordCapture(sel, "execCommand_selection", "text/plain");
            }
          }
          return true;
        } catch {
          return true;
        }
      }
      return origExecCommand.apply(this, arguments);
    };
  }

  window.__WEB_AI_RESEARCH_ARM_CLIP__ = function armClip(nonce) {
    window.__WEB_AI_RESEARCH_CLIP_CAPTURE__ = null;
    window.__WEB_AI_RESEARCH_CLIP_ERR__ = null;
    window.__WEB_AI_RESEARCH_CLIP_ARMED__ = { nonce, armedAt: Date.now() };
    return nonce;
  };

  window.__WEB_AI_RESEARCH_READ_CLIP__ = function readClip(nonce) {
    const cap = window.__WEB_AI_RESEARCH_CLIP_CAPTURE__;
    if (cap && cap.nonce === nonce) {
      return { ok: true, text: cap.text, via: cap.via, mime: cap.mime, ts: cap.ts };
    }
    return { ok: false, text: "", via: null, err: window.__WEB_AI_RESEARCH_CLIP_ERR__ || null };
  };

  window.__WEB_AI_RESEARCH_DISARM_CLIP__ = function disarmClip() {
    window.__WEB_AI_RESEARCH_CLIP_ARMED__ = null;
  };
})();`;
}

export function stripMarkdownForComparison(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*\n?|```/g, " "))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~#>|]/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function buildComparisonGrams(normalizedText) {
  const clean = normalizedText.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (!clean) return new Set();
  const grams = new Set();
  // Word tokens (len >= 2)
  for (const w of clean.split(/\s+/)) {
    if (w.length >= 2) grams.add(w);
    // For CJK or long runs without spaces, add 3-char shingles
    if (w.length >= 6) {
      for (let i = 0; i <= w.length - 3 && grams.size < 400; i += 2) {
        grams.add(w.slice(i, i + 3));
      }
    }
  }
  if (grams.size === 0) {
    const compact = clean.replace(/\s+/g, "");
    for (let i = 0; i < compact.length; i += 1) {
      grams.add(compact[i]);
    }
  }
  return grams;
}

/**
 * Validates that clipboard-captured Markdown actually corresponds to the target
 * assistant Turn innerText (prevents capturing a small code-block Copy button
 * or a stale historical turn).
 */
export function validateClipboardCapture(capturedText, turnInnerText, opts = {}) {
  const capRaw = String(capturedText || "").trim();
  const domRaw = String(turnInnerText || "").trim();
  const minChars = opts.minChars ?? 10;

  if (!capRaw) {
    return { valid: false, reason: "empty_capture", ratio: 0, overlap: 0 };
  }

  const effectiveMin = domRaw.length > 0 ? Math.min(minChars, Math.max(2, domRaw.length)) : minChars;
  if (capRaw.length < effectiveMin) {
    return { valid: false, reason: "below_min_chars", ratio: 0, overlap: 0 };
  }

  if (!domRaw) {
    return { valid: true, reason: "ok_no_dom_reference", ratio: 1, overlap: 1 };
  }

  const normCap = stripMarkdownForComparison(capRaw);
  const normDom = stripMarkdownForComparison(domRaw);

  const ratio = normDom.length > 0 ? normCap.length / normDom.length : 1;

  // Reject tiny fragment (e.g., accidentally clicked code block Copy inside a long answer)
  if (normDom.length >= 80 && ratio < 0.35) {
    return { valid: false, reason: "ratio_too_small", ratio, overlap: 0 };
  }
  // Reject wildly huge unrelated dump
  if (normDom.length >= 40 && ratio > 4.0 && normCap.length - normDom.length > 2500) {
    return { valid: false, reason: "ratio_too_large", ratio, overlap: 0 };
  }

  // Short-reply direct containment check
  if (normDom.length < 40) {
    const contains = normCap.includes(normDom) || normDom.includes(normCap);
    return {
      valid: contains,
      reason: contains ? "ok_short_match" : "short_mismatch",
      ratio,
      overlap: contains ? 1 : 0,
    };
  }

  const domGrams = buildComparisonGrams(normDom);
  const capGrams = buildComparisonGrams(normCap);
  if (domGrams.size === 0 || capGrams.size === 0) {
    return { valid: true, reason: "ok_empty_grams", ratio, overlap: 1 };
  }

  let hits = 0;
  for (const g of domGrams) {
    if (capGrams.has(g)) hits += 1;
  }
  const overlap = hits / domGrams.size;

  // Allow >= 0.42 overlap (turnInnerText often contains extra UI labels like "Sources" / "Copy" / model badge)
  if (overlap < 0.42) {
    return { valid: false, reason: "low_content_overlap", ratio, overlap };
  }

  return { valid: true, reason: "ok", ratio, overlap };
}

/**
 * Normalizes an external http(s) URL: strips tracking parameters and rejects
 * internal/provider UI links.
 */
export function normalizeCitationUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let cleaned = rawUrl.trim().replace(/[),.;!?]+$/, "");
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  if (INTERNAL_OR_NON_CITATION_HOSTS.has(host)) return null;
  if (host.endsWith(".googleusercontent.com") && parsed.pathname.includes("/avatar")) return null;
  if ((host === "google.com" || host === "www.google.com") && parsed.pathname.startsWith("/s2/favicons")) {
    return null;
  }
  if (/\/favicon(?:\.[a-z0-9]+)?$/i.test(parsed.pathname)) return null;

  // Strip tracking query params
  const keysToDelete = [];
  for (const key of parsed.searchParams.keys()) {
    const lk = key.toLowerCase();
    if (TRACKING_PARAMS_EXACT.has(lk) || TRACKING_PARAM_PREFIXES.some((p) => lk.startsWith(p))) {
      keysToDelete.push(key);
    }
  }
  for (const k of keysToDelete) {
    parsed.searchParams.delete(k);
  }

  // Drop empty hash
  if (parsed.hash === "#") parsed.hash = "";

  // Canonicalize trailing slash only for bare root? Keep URL().toString()
  let out = parsed.toString();
  if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
    out = out.replace(/\/$/, "");
  }
  return out;
}

export function extractCitationsFromMarkdown(markdown) {
  const text = String(markdown || "");
  const results = [];

  // 1. Markdown links: [title](https://...)
  const mdLinkRe = /\[([^\]]{1,240})\]\((https?:\/\/[^\s)]+)\)/g;
  let match;
  while ((match = mdLinkRe.exec(text)) !== null) {
    const title = match[1].trim();
    const url = normalizeCitationUrl(match[2]);
    if (url) {
      results.push({ url, title, source: "markdown" });
    }
  }

  // 2. Bare URLs
  const bareUrlRe = /https?:\/\/[^\s<>"'`)\]]+/g;
  while ((match = bareUrlRe.exec(text)) !== null) {
    const url = normalizeCitationUrl(match[0]);
    if (url) {
      results.push({ url, title: "", source: "markdown_bare" });
    }
  }

  return deduplicateCitations(results);
}

export function mergeCitations(markdown, domLinks = []) {
  const fromMd = extractCitationsFromMarkdown(markdown);
  const fromDom = [];
  for (const item of Array.isArray(domLinks) ? domLinks : []) {
    if (!item) continue;
    const rawUrl = typeof item === "string" ? item : item.url || item.href;
    const url = normalizeCitationUrl(rawUrl);
    if (!url) continue;
    const title = typeof item === "object" ? String(item.title || item.text || "").trim().slice(0, 240) : "";
    fromDom.push({ url, title, source: "dom" });
  }
  return deduplicateCitations([...fromMd, ...fromDom]);
}

export function deduplicateCitations(items) {
  const byUrl = new Map();
  for (const item of items) {
    if (!item || !item.url) continue;
    const existing = byUrl.get(item.url);
    if (!existing) {
      let domain = "";
      try {
        domain = new URL(item.url).hostname.replace(/^www\./, "");
      } catch {
        domain = "";
      }
      byUrl.set(item.url, {
        url: item.url,
        title: item.title || domain,
        domain,
      });
    } else if ((!existing.title || existing.title === existing.domain) && item.title) {
      existing.title = item.title;
    }
  }
  return Array.from(byUrl.values());
}

/**
 * Removes ChatGPT/Gemini clipboard export noise such as Google favicon markdown
 * image links and trailing hard-break backslashes while preserving GFM tables
 * and fenced code blocks.
 */
export function cleanExtractedMarkdown(markdown) {
  let text = String(markdown || "").replace(/\r\n?/g, "\n");
  // Drop standalone favicon image lines exported by ChatGPT rich cards
  text = text.replace(
    /^[ \t]*!?\[[^\]]*\]\(https?:\/\/(?:www\.)?google\.com\/s2\/favicons\?[^)\n]+\)[ \t]*$/gim,
    ""
  );
  // Drop inline favicon image links
  text = text.replace(
    /!?\[[^\]]*\]\(https?:\/\/(?:www\.)?google\.com\/s2\/favicons\?[^)\n]+\)/gi,
    ""
  );
  // Convert trailing Markdown backslash hard-breaks to clean line breaks
  text = text.replace(/\\+\n/g, "  \n");
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text;
}

/**
 * Returns browser-side function source `function domToMarkdown(rootEl)` that
 * cleanly serializes an Assistant Turn element to Markdown while ignoring
 * toolbars, copy buttons, thinking widgets, and UI chrome.
 */
export function getDomToMarkdownBrowserSource() {
  return `function domToMarkdown(root) {
  if (!root) return "";
  const SKIP_TAGS = new Set(["BUTTON", "NAV", "HEADER", "FOOTER", "SVG", "PATH", "STYLE", "SCRIPT", "NOSCRIPT", "TEXTAREA", "INPUT"]);
  const SKIP_SELECTORS = [
    ".message-actions",
    ".response-footer",
    "[data-testid='copy-turn-action-button']",
    "message-actions",
    "tts-control",
    "feedback-buttons",
    "model-thoughts",
    ".thought-container",
    ".cdk-visually-hidden",
    ".sr-only",
    ".visually-hidden",
    ".screen-reader-only",
    "[aria-hidden='true']",
  ].join(",");

  function escapeInline(str) {
    return String(str || "").replace(/\\u00a0/g, " ");
  }

  function walk(node, ctx) {
    if (!node) return "";
    if (node.nodeType === 3) {
      return escapeInline(node.nodeValue || "");
    }
    if (node.nodeType !== 1) return "";
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag)) return "";
    try {
      if (node.matches && node.matches(SKIP_SELECTORS)) return "";
      const style = window.getComputedStyle(node);
      if (style && (style.display === "none" || style.visibility === "hidden")) return "";
      const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      if (rect && rect.width <= 1 && rect.height <= 1 && style && style.overflow === "hidden") return "";
    } catch {
      // ignore
    }

    if (tag === "BR") return "\\n";
    if (tag === "HR") return "\\n---\\n\\n";

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const text = children(node, ctx).trim().replace(/\\s+/g, " ");
      return text ? "\\n" + "#".repeat(level) + " " + text + "\\n\\n" : "";
    }

    if (tag === "PRE") {
      const codeEl = node.querySelector("code");
      let lang = "";
      if (codeEl && codeEl.className) {
        const m = String(codeEl.className).match(/language-([a-z0-9_+-]+)/i);
        if (m) lang = m[1];
      }
      const code = (codeEl ? codeEl.textContent : node.textContent) || "";
      return "\\n\`\`\`" + lang + "\\n" + code.replace(/^\\n+|\\n+$/g, "") + "\\n\`\`\`\\n\\n";
    }

    if (tag === "CODE") {
      const text = (node.textContent || "").trim();
      return text ? "\`" + text.replace(/\`/g, "'") + "\`" : "";
    }

    if (tag === "A") {
      const href = node.getAttribute("href") || "";
      const text = children(node, ctx).trim().replace(/\\s+/g, " ");
      if (/^https?:\\/\\//i.test(href)) {
        return "[" + (text || href) + "](" + href + ")";
      }
      return text;
    }

    if (tag === "STRONG" || tag === "B") {
      const text = children(node, ctx).trim();
      return text ? "**" + text + "**" : "";
    }

    if (tag === "EM" || tag === "I") {
      const text = children(node, ctx).trim();
      return text ? "*" + text + "*" : "";
    }

    if (tag === "BLOCKQUOTE") {
      const inner = children(node, ctx).trim();
      if (!inner) return "";
      return "\\n" + inner.split("\\n").map((l) => "> " + l).join("\\n") + "\\n\\n";
    }

    if (tag === "UL" || tag === "OL") {
      const isOrdered = tag === "OL";
      let idx = 1;
      const lines = [];
      for (const child of node.children) {
        if (child.tagName === "LI") {
          const itemText = children(child, { depth: (ctx.depth || 0) + 1 }).trim().replace(/\\n{2,}/g, "\\n  ");
          if (itemText) {
            const indent = "  ".repeat(ctx.depth || 0);
            const prefix = isOrdered ? (idx++) + ". " : "- ";
            lines.push(indent + prefix + itemText);
          }
        }
      }
      return lines.length ? "\\n" + lines.join("\\n") + "\\n\\n" : "";
    }

    if (tag === "TABLE") {
      const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
        Array.from(tr.querySelectorAll("th, td")).map((cell) =>
          (cell.innerText || "").trim().replace(/\\s+/g, " ").replace(/\\|/g, "\\\\|")
        )
      ).filter((r) => r.length > 0);
      if (!rows.length) return "";
      const colCount = Math.max(...rows.map((r) => r.length));
      const pad = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push("");
        return "| " + copy.join(" | ") + " |";
      };
      const out = [pad(rows[0]), "| " + Array(colCount).fill("---").join(" | ") + " |"];
      for (let i = 1; i < rows.length; i += 1) out.push(pad(rows[i]));
      return "\\n" + out.join("\\n") + "\\n\\n";
    }

    if (tag === "P") {
      const text = children(node, ctx).trim();
      return text ? text + "\\n\\n" : "";
    }

    if (tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") {
      const inner = children(node, ctx);
      return inner;
    }

    return children(node, ctx);
  }

  function children(node, ctx) {
    let acc = "";
    for (const child of node.childNodes) {
      acc += walk(child, ctx);
    }
    return acc;
  }

  return walk(root, { depth: 0 })
    .replace(/[ \\t]+\\n/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
}`;
}

/**
 * Computes incremental streaming delta between consecutive DOM text snapshots.
 * Returns { kind: "none" } | { kind: "delta", delta, replaceFrom } | { kind: "snapshot", text }.
 */
export function computeStreamDelta(prevText, nextText) {
  const prev = String(prevText || "");
  const next = String(nextText || "");
  if (!next || next === prev) return { kind: "none" };
  if (!prev) return { kind: "delta", delta: next, replaceFrom: 0 };
  if (next.startsWith(prev)) {
    return { kind: "delta", delta: next.slice(prev.length), replaceFrom: prev.length };
  }
  let lcp = 0;
  const minLen = Math.min(prev.length, next.length);
  while (lcp < minLen && prev.charCodeAt(lcp) === next.charCodeAt(lcp)) lcp += 1;
  if (lcp >= Math.max(0, prev.length - 12) && next.length >= lcp) {
    return { kind: "delta", delta: next.slice(lcp), replaceFrom: lcp };
  }
  return { kind: "snapshot", text: next };
}
