#!/usr/bin/env node
/**
 * Clean open-source npm pack verifier for `web-ai-subagent`.
 *
 * Verifies:
 * 1. `package.json` has zero runtime dependencies (`dependencies` is `{}`).
 * 2. `npm pack --dry-run --json` succeeds and packs no junk files (.DS_Store, .env).
 * 3. Every packed file is scanned for personal local paths, personal emails,
 *    and credential/API-key patterns. Exits non-zero if ANY leak is found.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");

// Construct leak patterns dynamically so this verifier never triggers itself.
const P_USERS_MAC = ["/", "Users", "/", "mac"].join("");
const P_USERS_ROOT = ["/", "Users", "/"].join("");
const P_VOL_SANDISK = ["/", "Volumes", "/", "SanDisk"].join("");
const P_AIZA = ["A", "I", "z", "a"].join("");
const P_SK = ["s", "k", "-"].join("");
const P_GHP = ["g", "h", "p", "_"].join("");
const P_NPM = ["n", "p", "m", "_"].join("");

const FORBIDDEN_PATTERNS = [
  { id: "HARDCODED_MAC_HOME", regex: new RegExp(P_USERS_MAC.replace(/\//g, "\\/"), "i") },
  { id: "HARDCODED_USERS_PATH", regex: new RegExp(P_USERS_ROOT.replace(/\//g, "\\/")) },
  { id: "HARDCODED_EXTERNAL_VOL", regex: new RegExp(P_VOL_SANDISK.replace(/\//g, "\\/"), "i") },
  { id: "GOOGLE_API_KEY", regex: new RegExp(`${P_AIZA}[0-9A-Za-z_-]{10,}`) },
  { id: "OPENAI_STYLE_SECRET", regex: new RegExp(`(?<![A-Za-z0-9_])${P_SK}(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}`) },
  { id: "GITHUB_PAT", regex: new RegExp(`(?<![A-Za-z0-9_])${P_GHP}[A-Za-z0-9]{16,}`) },
  { id: "NPM_TOKEN", regex: new RegExp(`(?<![A-Za-z0-9_])${P_NPM}[A-Za-z0-9]{16,}`) },
];

const EMAIL_RE =
  /\b[A-Za-z0-9._%+-]{2,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,8})\b/g;
const SAFE_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "localhost",
  "users.noreply.github.com",
]);

const JUNK_FILE_RE = /(?:^|\/)(?:\.DS_Store|\.env(?:\..+)?|npm-debug\.log)$/;

function run() {
  const findings = [];
  const pkgPath = path.join(PKG_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  const depKeys = Object.keys(pkg.dependencies || {});
  if (depKeys.length > 0) {
    findings.push({
      file: "package.json",
      rule: "NON_ZERO_DEPENDENCIES",
      detail: `Expected dependencies to be {}, found: ${depKeys.join(", ")}`,
    });
  }

  let packRaw;
  try {
    packRaw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: PKG_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    process.stderr.write(`npm pack --dry-run --json failed: ${err?.stderr || err?.message}\n`);
    process.exit(1);
  }

  const packList = JSON.parse(packRaw);
  const packMeta = Array.isArray(packList) ? packList[0] : packList;
  const packedFiles = Array.isArray(packMeta?.files) ? packMeta.files : [];

  if (packedFiles.length === 0) {
    findings.push({
      file: "package.json",
      rule: "EMPTY_PACK",
      detail: "npm pack --dry-run returned 0 files.",
    });
  }

  for (const entry of packedFiles) {
    const relPath = String(entry.path || "");
    if (!relPath) continue;

    if (JUNK_FILE_RE.test(relPath)) {
      findings.push({
        file: relPath,
        rule: "FORBIDDEN_JUNK_FILE",
        detail: `Junk or secret file included in npm pack: ${relPath}`,
      });
      continue;
    }

    const absPath = path.join(PKG_ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue; // skip binary assets

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const lineNo = idx + 1;

      for (const pat of FORBIDDEN_PATTERNS) {
        if (pat.regex.test(line)) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: pat.id,
            snippet: line.trim().slice(0, 120),
          });
        }
      }

      EMAIL_RE.lastIndex = 0;
      let m;
      while ((m = EMAIL_RE.exec(line)) !== null) {
        const domain = String(m[1] || "").toLowerCase();
        if (!SAFE_EMAIL_DOMAINS.has(domain)) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "PERSONAL_EMAIL",
            snippet: m[0],
          });
        }
      }
    }
  }

  const report = {
    ok: findings.length === 0,
    package: pkg.name,
    version: pkg.version,
    dependencies_count: depKeys.length,
    packed_file_count: packedFiles.length,
    packed_size_bytes: Number(packMeta?.size || 0),
    unpacked_size_bytes: Number(packMeta?.unpackedSize || 0),
    findings_count: findings.length,
    findings,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) {
    process.exit(1);
  }
}

run();
