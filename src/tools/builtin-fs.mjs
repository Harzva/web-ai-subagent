/**
 * Layer 1 — Workspace Read-Only Built-In Tools (`fs_list`, `fs_read`, `fs_grep`).
 * Zero runtime dependencies. All tools are `risk: "read"` and strictly confined to `wsRoot`.
 */

import fs from "node:fs";
import path from "node:path";
import {
  ToolSandboxError,
  resolveWorkspacePath,
  assertReadableWorkspaceFile,
  isDeniedCredentialPath,
  readBoundedTextFile,
} from "./sandbox.mjs";
import { redactSecrets } from "./redactor.mjs";

const SKIPPED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
]);

function isUnsafeRegexPattern(pattern) {
  const s = String(pattern || "");
  if (s.length > 120) return "Regex pattern exceeds 120-character safety limit.";
  // Reject backreferences (\1 .. \9)
  if (/\\[1-9]/.test(s)) return "Regex backreferences are disallowed (ReDoS protection).";
  // Reject nested quantifiers such as (a+)+, (\w*)*, ([^x]+){2,}, (a|aa)+
  if (/\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)\s*(?:[+*?]|\{\d+)/.test(s)) {
    return "Nested quantifiers in regex are disallowed (ReDoS protection).";
  }
  if (/\([^)]*\|[^)]*\)\s*(?:[+*]|\{\d+)/.test(s)) {
    return "Quantified alternation groups in regex are disallowed (ReDoS protection).";
  }
  if (/[+*]\s*[+*]/.test(s)) {
    return "Adjacent quantifiers in regex are disallowed (ReDoS protection).";
  }
  if (/\(\?[<=!]/.test(s)) {
    return "Lookaround assertions in regex are disallowed (ReDoS protection).";
  }
  return null;
}

/**
 * Create the 3 built-in workspace read-only tools bound to an already-validated `wsRoot`.
 */
export function createBuiltinFsTools({ wsRoot } = {}) {
  if (!wsRoot) return [];

  const fsListTool = {
    name: "fs_list",
    description: "List files and subdirectories inside the workspace (skips .git, node_modules, symlinks, and credential files).",
    risk: "read",
    schema: {
      additionalProperties: false,
      properties: {
        path: { type: "string", default: ".", maxLength: 512, allowLeadingDash: false },
        max_depth: { type: "integer", default: 2, min: 1, max: 5 },
        max_entries: { type: "integer", default: 120, min: 1, max: 300 },
      },
    },
    async execute(args) {
      const target = resolveWorkspacePath(wsRoot, args.path || ".");
      const st = fs.statSync(target.realPath);
      if (!st.isDirectory()) {
        throw new ToolSandboxError("NOT_A_DIRECTORY", `Path is not a directory: ${target.relPath}`);
      }

      const maxDepth = args.max_depth ?? 2;
      const maxEntries = args.max_entries ?? 120;
      const lines = [];
      let truncated = false;

      function walk(dirReal, relPrefix, depth) {
        if (lines.length >= maxEntries) {
          truncated = true;
          return;
        }
        let entries;
        try {
          entries = fs.readdirSync(dirReal, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
          if (lines.length >= maxEntries) {
            truncated = true;
            return;
          }
          if (entry.isSymbolicLink()) continue; // Never follow symlinks during recursive walk
          const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const childReal = path.join(dirReal, entry.name);

          if (entry.isDirectory()) {
            if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
            if (isDeniedCredentialPath(childReal, childRel)) continue;
            lines.push(`${childRel}/`);
            if (depth < maxDepth) {
              walk(childReal, childRel, depth + 1);
            }
          } else if (entry.isFile()) {
            if (isDeniedCredentialPath(childReal, childRel)) continue;
            let size = 0;
            try {
              size = fs.statSync(childReal).size;
            } catch {
              size = 0;
            }
            lines.push(`${childRel} (${size} B)`);
          }
        }
      }

      const basePrefix = target.relPath === "." ? "" : target.relPath;
      walk(target.realPath, basePrefix, 1);

      const header = `Workspace listing for "${target.relPath}" (${lines.length} entries${truncated ? ", truncated" : ""}):`;
      return {
        text: lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n(empty)`,
        truncated,
        redactionsCount: 0,
        kinds: [],
      };
    },
  };

  const fsReadTool = {
    name: "fs_read",
    description: "Read a bounded line range from a text file inside the workspace (credential files blocked, secrets redacted).",
    risk: "read",
    schema: {
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 512, allowLeadingDash: false },
        start_line: { type: "integer", default: 1, min: 1, max: 100000 },
        max_lines: { type: "integer", default: 150, min: 1, max: 300 },
      },
    },
    async execute(args) {
      const { realPath, relPath } = assertReadableWorkspaceFile(wsRoot, args.path);
      const res = readBoundedTextFile(realPath, {
        startLine: args.start_line ?? 1,
        maxLines: args.max_lines ?? 150,
        maxBytes: 15_000,
      });
      const scrubbed = redactSecrets(res.text);
      const numbered = scrubbed.text
        .split("\n")
        .map((line, i) => `${res.startLine + i}: ${line}`)
        .join("\n");
      const header = `File: ${relPath} (lines ${res.startLine}-${res.endLine}, size=${res.fileSize}B${res.truncated ? ", truncated" : ""})`;
      return {
        text: `${header}\n${numbered}`,
        truncated: res.truncated,
        redactionsCount: scrubbed.redactionsCount,
        kinds: scrubbed.kinds,
      };
    },
  };

  const fsGrepTool = {
    name: "fs_grep",
    description: "Search text files in the workspace (literal substring by default; optional ReDoS-guarded regex; 2s cutoff).",
    risk: "read",
    schema: {
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, allowLeadingDash: false },
        path: { type: "string", default: ".", maxLength: 512, allowLeadingDash: false },
        is_regex: { type: "boolean", default: false },
        case_sensitive: { type: "boolean", default: false },
        max_matches: { type: "integer", default: 40, min: 1, max: 100 },
      },
    },
    async execute(args) {
      const target = resolveWorkspacePath(wsRoot, args.path || ".");
      const isRegex = Boolean(args.is_regex);
      const caseSensitive = Boolean(args.case_sensitive);
      const maxMatches = args.max_matches ?? 40;
      const maxFiles = 500;
      const deadlineMs = Date.now() + 2000;

      let matcher;
      if (isRegex) {
        const unsafeReason = isUnsafeRegexPattern(args.query);
        if (unsafeReason) {
          throw new ToolSandboxError("UNSAFE_REGEX", unsafeReason);
        }
        try {
          const rx = new RegExp(args.query, caseSensitive ? "" : "i");
          matcher = (line) => rx.test(line);
        } catch (err) {
          throw new ToolSandboxError("INVALID_REGEX", `Invalid regex: ${err?.message || String(err)}`);
        }
      } else {
        const needle = caseSensitive ? args.query : args.query.toLowerCase();
        matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
      }

      const matches = [];
      let scannedFiles = 0;
      let timedOut = false;
      let truncated = false;
      let totalRedactions = 0;
      const allKinds = new Set();

      function scanFile(fileReal, rel) {
        if (Date.now() >= deadlineMs) {
          timedOut = true;
          return;
        }
        if (scannedFiles >= maxFiles || matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        if (isDeniedCredentialPath(fileReal, rel)) return;
        scannedFiles += 1;

        let readRes;
        try {
          readRes = readBoundedTextFile(fileReal, {
            startLine: 1,
            maxLines: 2000,
            maxBytes: 128 * 1024,
          });
        } catch {
          return; // Skip binaries, FIFOs, unreadable files
        }

        const lines = readRes.text.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          if (Date.now() >= deadlineMs) {
            timedOut = true;
            return;
          }
          if (matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          const line = lines[i];
          if (matcher(line)) {
            const snippet = line.length > 300 ? `${line.slice(0, 300)}...` : line;
            const scrubbed = redactSecrets(snippet);
            totalRedactions += scrubbed.redactionsCount;
            for (const k of scrubbed.kinds) allKinds.add(k);
            matches.push(`${rel}:${i + 1}: ${scrubbed.text}`);
          }
        }
      }

      function walk(dirReal, relPrefix) {
        if (Date.now() >= deadlineMs) {
          timedOut = true;
          return;
        }
        if (scannedFiles >= maxFiles || matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        let entries;
        try {
          entries = fs.readdirSync(dirReal, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
          if (Date.now() >= deadlineMs) {
            timedOut = true;
            return;
          }
          if (scannedFiles >= maxFiles || matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          if (entry.isSymbolicLink()) continue; // Skip symlinks during walk
          const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const childReal = path.join(dirReal, entry.name);

          if (entry.isDirectory()) {
            if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
            if (isDeniedCredentialPath(childReal, childRel)) continue;
            walk(childReal, childRel);
          } else if (entry.isFile()) {
            scanFile(childReal, childRel);
          }
        }
      }

      const rootStat = fs.statSync(target.realPath);
      if (rootStat.isFile()) {
        scanFile(target.realPath, target.relPath);
      } else if (rootStat.isDirectory()) {
        walk(target.realPath, target.relPath === "." ? "" : target.relPath);
      }

      const statusBits = [`${matches.length} matches`, `${scannedFiles} files scanned`];
      if (timedOut) statusBits.push("2000ms wall-clock cutoff reached");
      if (truncated) statusBits.push("truncated");
      const header = `fs_grep("${args.query}") in "${target.relPath}" (${statusBits.join(", ")}):`;
      return {
        text: matches.length > 0 ? `${header}\n${matches.join("\n")}` : `${header}\n(no matches)`,
        truncated: truncated || timedOut,
        redactionsCount: totalRedactions,
        kinds: Array.from(allKinds),
      };
    },
  };

  return [fsListTool, fsReadTool, fsGrepTool];
}
