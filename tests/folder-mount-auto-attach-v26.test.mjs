import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  CLAUDE_ADAPTER,
  normalizeClaudeMode,
  validateAdapter,
  validateAllAdapters,
  extractConversationId,
  resolvePricingProfile,
  normalizeRunSpec,
  PreconditionError,
  createZipBuffer,
  validateMountedDirPath,
  scanDirectoryForMount,
  stageMountedFolder,
  prepareMountedUploads,
  normalizeAutoAttachPaths,
  normalizeMaxAutoAttachRetries,
  detectProactiveAutoAttachments,
  detectLocalReadFailureSignal,
  runAutoAttachSelfHealLoop,
} from "../src/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(PKG_ROOT, "bin", "cli.mjs");

function makeTmpDir(prefix = "war-v26-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function parseZipEntryNames(zipBuf) {
  // Parse PKZIP Central Directory entries without external tools
  const names = [];
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "EOCD signature not found in ZIP");
  const cdCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;
  for (let i = 0; i < cdCount; i += 1) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, "CDFH signature mismatch");
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const lfhOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");

    // Verify local header and decompress content
    assert.equal(zipBuf.readUInt32LE(lfhOffset), 0x04034b50, "LFH signature mismatch");
    const lfhNameLen = zipBuf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const rawData = method === 8 ? zlib.inflateRawSync(compData) : compData;

    names.push({ name, content: rawData.toString("utf8") });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test("v2.6 Folder Mount: forbids /, $HOME, outside-allowedRoots, and enforces maxFiles/maxTotalBytes/binary caps", () => {
  const tmp = makeTmpDir("war-v26-bounds-");
  const stateDir = path.join(tmp, "state");
  const allowedDir = path.join(tmp, "allowed");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    // 1. Rejects filesystem root /
    assert.throws(
      () => validateMountedDirPath("/", { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "FORBIDDEN_WORKSPACE_ROOT"
    );

    // 2. Rejects $HOME
    assert.throws(
      () => validateMountedDirPath(os.homedir(), { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "FORBIDDEN_WORKSPACE_ROOT"
    );

    // 3. Rejects out-of-bounds directory when enforceAllowedRoots=true
    assert.throws(
      () =>
        validateMountedDirPath(outsideDir, {
          stateDir,
          enforceAllowedRoots: true,
          allowedRoots: [fs.realpathSync(allowedDir)],
        }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // 4. Rejects .git, node_modules, oversized binary, and enforces maxFiles & maxTotalBytes
    const proj = path.join(allowedDir, "demo-app");
    fs.mkdirSync(path.join(proj, "src"), { recursive: true });
    fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
    fs.mkdirSync(path.join(proj, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".git", "config"), "[core]\n");
    fs.writeFileSync(path.join(proj, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(proj, "src", "a.mjs"), "export const a = 1;\n");
    fs.writeFileSync(path.join(proj, "src", "b.mjs"), "export const b = 2;\n");
    fs.writeFileSync(path.join(proj, "src", "c.mjs"), "export const c = 3;\n");
    // Oversized binary (> 2048 bytes with NUL byte)
    const binBuf = Buffer.alloc(4096, 0);
    binBuf.write("PNG", 0);
    fs.writeFileSync(path.join(proj, "asset.bin"), binBuf);

    const scan = scanDirectoryForMount(proj, {
      stateDir,
      enforceAllowedRoots: true,
      allowedRoots: [fs.realpathSync(allowedDir)],
      maxFiles: 2,
      maxBinaryFileBytes: 2048,
    });

    assert.equal(scan.files.length, 2);
    assert.deepEqual(
      scan.files.map((f) => f.relPath),
      ["src/a.mjs", "src/b.mjs"]
    );
    assert.equal(scan.truncated, true);
    assert.ok(scan.skipped.some((s) => s.relPath === ".git/" && s.reason === "ignored_dir"));
    assert.ok(scan.skipped.some((s) => s.relPath === "node_modules/" && s.reason === "ignored_dir"));
    assert.ok(scan.skipped.some((s) => s.relPath === "asset.bin" && s.reason === "oversized_binary"));
    assert.ok(scan.skipped.some((s) => s.relPath === "src/c.mjs" && s.reason === "max_file_count_exceeded"));

    // Max total bytes enforcement
    const scanBytes = scanDirectoryForMount(proj, {
      stateDir,
      maxTotalBytes: 25,
      maxBinaryFileBytes: 2048,
    });
    assert.equal(scanBytes.files.length, 1);
    assert.ok(scanBytes.skipped.some((s) => s.reason === "max_total_bytes_exceeded"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.6 Red-Team: blocks .env*, .ssh/, .aws/, *.pem, *.key, symlink escape, and redacts inline secrets in zero-dep ZIP", () => {
  const tmp = makeTmpDir("war-v26-redteam-");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "repo");
  const secretOutside = path.join(tmp, "outside-secret.txt");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(proj, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(proj, ".aws"), { recursive: true });
  fs.mkdirSync(path.join(proj, "src"), { recursive: true });

  try {
    fs.writeFileSync(secretOutside, "TOP_SECRET_OUTSIDE_CONTENT");
    fs.writeFileSync(path.join(proj, ".env"), "DB_PASS=supersecret12345");
    fs.writeFileSync(path.join(proj, ".env.local"), "TOKEN=abcdef1234567890");
    fs.writeFileSync(path.join(proj, ".ssh", "id_rsa"), "PRIVATE");
    fs.writeFileSync(path.join(proj, ".aws", "credentials"), "AWS_SECRET");
    fs.writeFileSync(path.join(proj, "server.pem"), "CERT");
    fs.writeFileSync(path.join(proj, "private.key"), "KEY");
    fs.symlinkSync(secretOutside, path.join(proj, "escape-link.txt"));

    // Construct fake token dynamically so verify-clean-pack does not flag test source
    const fakeTok = ["s", "k", "-", "proj-", "1234567890abcdefghij"].join("");
    fs.writeFileSync(path.join(proj, "src", "app.mjs"), `export const key = "${fakeTok}";\nexport const ok = true;\n`);

    const staged = stageMountedFolder(proj, {
      provider: "chatgpt",
      stateDir,
      forceZip: true,
    });

    assert.equal(staged.included_count, 1);
    assert.ok(staged.zip_path && fs.existsSync(staged.zip_path));
    assert.ok(staged.tree_path && fs.existsSync(staged.tree_path));
    assert.ok(staged.redactions_count >= 1, "Expected inline secret redaction in staged zip");

    const zipEntries = parseZipEntryNames(fs.readFileSync(staged.zip_path));
    const entryNames = zipEntries.map((e) => e.name);
    assert.ok(entryNames.includes("TREE.md"));
    assert.ok(entryNames.includes("repo/src/app.mjs"));
    assert.equal(entryNames.some((n) => /\.env|\.ssh|\.aws|\.pem|\.key|escape-link/i.test(n)), false);

    const appEntry = zipEntries.find((e) => e.name === "repo/src/app.mjs");
    assert.ok(appEntry.content.includes("[REDACTED:"));
    assert.equal(appEntry.content.includes(fakeTok), false);

    // Verify skipped audit reasons
    assert.ok(staged.skipped.some((s) => s.relPath === "escape-link.txt" && s.reason === "symlink_escape"));
    assert.ok(staged.skipped.some((s) => s.relPath === ".env" && s.reason.startsWith("credential_denied")));
    assert.ok(staged.skipped.some((s) => s.relPath === "server.pem" && s.reason.startsWith("credential_denied")));
    assert.ok(staged.skipped.some((s) => s.relPath === "private.key" && s.reason.startsWith("credential_denied")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.6 Platform-Aware Mounting: Gemini local-bridge, ChatGPT ZIP, Claude/DeepSeek files, and --file <dir>", () => {
  const tmp = makeTmpDir("war-v26-platform-");
  const stateDir = path.join(tmp, "state");
  const proj = path.join(tmp, "mini-proj");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "index.mjs"), "console.log('hi');\n");
  fs.writeFileSync(path.join(proj, "README.md"), "# Mini\n");

  try {
    // Gemini task mode with localBridge=auto prefers native bridge + fallback bundle
    const gemSpec = normalizeRunSpec(
      { provider: "gemini", task: true, localBridge: "auto", dirs: [proj] },
      { stateDir }
    );
    assert.equal(gemSpec.dirs.length, 1);
    assert.equal(gemSpec.mountedDirs[0].strategy, "gemini_local_bridge_with_files_fallback");
    assert.equal(gemSpec.mountedDirs[0].native_folder_path, fs.realpathSync(proj));
    assert.ok(gemSpec.filePaths.some((p) => p.endsWith("-TREE.md")));

    // ChatGPT accepts directory via --file <directory> and packages TREE.md + .zip
    const gptSpec = normalizeRunSpec(
      { provider: "chatgpt", files: [proj] },
      { stateDir }
    );
    assert.equal(gptSpec.dirs.length, 1);
    assert.equal(gptSpec.mountedDirs[0].strategy, "chatgpt_tree_plus_zip");
    assert.ok(gptSpec.filePaths.some((p) => p.endsWith(".zip")));
    assert.ok(gptSpec.filePaths.some((p) => p.endsWith("-TREE.md")));

    // Claude accepts --folder and stages small text folders directly + TREE.md
    const claudeSpec = normalizeRunSpec(
      { provider: "claude", folder: proj, thinking: "on", model: "sonnet" },
      { stateDir }
    );
    assert.equal(claudeSpec.provider, "claude");
    assert.equal(claudeSpec.thinking, "on");
    assert.equal(claudeSpec.dirs.length, 1);
    assert.equal(claudeSpec.mountedDirs[0].strategy, "claude_tree_plus_files");
    assert.ok(claudeSpec.filePaths.some((p) => p.endsWith("-TREE.md")));
    assert.ok(claudeSpec.filePaths.some((p) => p.endsWith("index.mjs")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.6 Claude Adapter Contract: conforms to Adapter Protocol v1, registers 4/4 built-ins, parses /chat/<id>, and prices Claude", () => {
  const single = validateAdapter(CLAUDE_ADAPTER);
  assert.equal(single.ok, true, `CLAUDE_ADAPTER errors: ${JSON.stringify(single.errors)}`);
  assert.equal(single.provider, "claude");
  assert.equal(single.capabilities.silentUpload, true);
  assert.equal(single.capabilities.thinking, true);
  assert.equal(single.capabilities.conversationResume, true);

  const all = validateAllAdapters();
  assert.equal(all.ok, true);
  assert.ok(all.count >= 4);
  for (const p of ["gemini", "chatgpt", "deepseek", "claude"]) {
    const found = all.results.find((r) => r.provider === p);
    assert.ok(found && found.ok, `Expected valid built-in adapter for ${p}`);
  }

  assert.equal(normalizeClaudeMode({ search: true }), "search");
  assert.equal(normalizeClaudeMode({ deepResearch: true }), "deep_research");
  assert.throws(
    () => normalizeClaudeMode({ task: true }),
    (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
  );

  assert.equal(
    extractConversationId("claude", "https://claude.ai/chat/123e4567-e89b-12d3-a456-426614174000"),
    "123e4567-e89b-12d3-a456-426614174000"
  );
  assert.equal(extractConversationId("claude", "https://claude.ai/new"), null);

  const opusPrice = resolvePricingProfile("claude", "Claude Opus");
  assert.equal(opusPrice.key, "claude-opus");
  const sonnetPrice = resolvePricingProfile("claude", "Claude Sonnet");
  assert.equal(sonnetPrice.key, "claude-sonnet");
});

test("v2.6 Proactive Auto-Attach: scans prompt strictly inside explicit whitelist, blocks outside/.env/symlinks, respects off", () => {
  const tmp = makeTmpDir("war-v26-proactive-");
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "workspace");
  const outside = path.join(tmp, "outside.txt");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(outside, "OUTSIDE");
  fs.writeFileSync(path.join(ws, "src", "main.mjs"), "export const x = 42;\n");
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=1234567890");
  fs.symlinkSync(outside, path.join(ws, "sneaky.txt"));

  try {
    const prompt = `Please audit src/main.mjs, ${outside}, ${path.join(ws, ".env")}, and sneaky.txt in this project.`;

    // 1. Without explicit whitelist -> strict no-op
    const noWs = detectProactiveAutoAttachments({ prompt, autoAttachMode: "auto", whitelistDirs: [], stateDir });
    assert.equal(noWs.enabled, false);
    assert.equal(noWs.matched.length, 0);

    // 2. With auto_attach_paths=off -> strict no-op even with whitelist
    const offRes = detectProactiveAutoAttachments({ prompt, autoAttachMode: "off", whitelistDirs: [ws], stateDir });
    assert.equal(offRes.enabled, false);
    assert.equal(offRes.matched.length, 0);

    // 3. With explicit whitelist -> attaches ONLY src/main.mjs and rejects outside, .env, sneaky symlink
    const active = detectProactiveAutoAttachments({ prompt, autoAttachMode: "auto", whitelistDirs: [ws], stateDir });
    assert.equal(active.enabled, true);
    assert.deepEqual(active.files, [fs.realpathSync(path.join(ws, "src", "main.mjs"))]);
    assert.equal(active.dirs.length, 0);
    assert.ok(active.rejected.some((r) => r.reason === "outside_whitelist"));
    assert.ok(active.rejected.some((r) => r.reason.startsWith("credential_denied")));

    // 4. End-to-end via normalizeRunSpec with --workspace + prompt
    const spec = normalizeRunSpec(
      { provider: "claude", workspace: ws, autoAttachPaths: "auto", prompt },
      { stateDir, prompt }
    );
    assert.equal(spec.autoAttach.proactive_count, 1);
    assert.deepEqual(spec.filePaths, [fs.realpathSync(path.join(ws, "src", "main.mjs"))]);

    // 5. Invalid flags throw PreconditionError
    assert.throws(() => normalizeAutoAttachPaths("invalid"), (e) => e.code === "INVALID_AUTO_ATTACH_PATHS");
    assert.throws(() => normalizeMaxAutoAttachRetries(9), (e) => e.code === "INVALID_MAX_AUTO_ATTACH_RETRIES");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.6 Reactive Auto-Attach Self-Healing Loop: detects unreadable-local-path reply, silently attaches in same session, bounded by retries", async () => {
  const tmp = makeTmpDir("war-v26-reactive-");
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "project");
  const subDir = path.join(ws, "pkg");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "helper.mjs"), "export const sum = (a, b) => a + b;\n");
  const reportFile = path.join(ws, "notes.md");
  fs.writeFileSync(reportFile, "# Architecture Notes\n");

  try {
    // 1. ZH & EN read-failure detection
    const enDetect = detectLocalReadFailureSignal(
      "I cannot access local files on your machine. Please upload `notes.md` so I can review it.",
      { prompt: "Review notes.md", whitelistDirs: [ws], stateDir }
    );
    assert.equal(enDetect.triggered, true);
    assert.ok(enDetect.matchedSignals.length >= 1);
    assert.equal(enDetect.candidatePaths.length, 1);
    assert.equal(enDetect.candidatePaths[0].path, fs.realpathSync(reportFile));

    const zhDetect = detectLocalReadFailureSignal(
      "我无法直接访问你的本地文件夹，请上传 `pkg` 目录以便我分析代码。",
      { prompt: "帮我分析 pkg 文件夹", whitelistDirs: [ws], stateDir }
    );
    assert.equal(zhDetect.triggered, true);
    assert.equal(zhDetect.candidatePaths.length, 1);
    assert.equal(zhDetect.candidatePaths[0].kind, "directory");

    // 2. Full reactive self-heal loop over same session (maxRetries=1)
    const events = [];
    const followUps = [];
    const loopRes = await runAutoAttachSelfHealLoop({
      initialTurnResult: {
        ok: true,
        status: "completed",
        job_id: "job_turn0",
        session_id: "ses_claude_001",
        conversation_url: "https://claude.ai/chat/abc12345",
        answer_markdown: "我无法直接读取你的本地文件，请上传 `notes.md` 和 `pkg` 目录。",
      },
      initialPrompt: "帮我审阅 notes.md 和 pkg",
      provider: "claude",
      autoAttachMode: "auto",
      maxRetries: 1,
      whitelistDirs: [ws],
      alreadyAttachedPaths: [],
      stateDir,
      onEvent: (type, payload) => events.push({ type, payload }),
      runFollowUpTurnFn: async (input) => {
        followUps.push(input);
        return {
          ok: true,
          status: "completed",
          job_id: "job_turn1_healed",
          session_id: input.session,
          answer_markdown: "已阅读上传的 notes.md 与 pkg/helper.mjs，审阅结论如下：代码清晰。",
        };
      },
    });

    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].session, "ses_claude_001");
    assert.ok(followUps[0].files.includes(fs.realpathSync(reportFile)));
    assert.ok(followUps[0].files.some((f) => f.endsWith("-TREE.md")));
    assert.equal(loopRes.auto_attach.healed, true);
    assert.equal(loopRes.auto_attach.reactive_attempts, 1);
    assert.equal(loopRes.auto_attach.reactive_count, 2);
    assert.equal(loopRes.final_result.job_id, "job_turn1_healed");
    assert.ok(events.some((e) => e.type === "AUTO_ATTACH_SELF_HEAL_TRIGGERED"));
    assert.ok(events.some((e) => e.type === "AUTO_ATTACH_SELF_HEAL_COMPLETED"));

    // 3. NEVER triggers when initial turn needs_human (login/CAPTCHA) or fails
    let calledOnWall = false;
    const wallRes = await runAutoAttachSelfHealLoop({
      initialTurnResult: {
        ok: false,
        status: "needs_human",
        answer_markdown: "Please upload notes.md",
      },
      initialPrompt: "Review notes.md",
      provider: "claude",
      autoAttachMode: "auto",
      maxRetries: 1,
      whitelistDirs: [ws],
      stateDir,
      runFollowUpTurnFn: async () => {
        calledOnWall = true;
        return { ok: true, status: "completed" };
      },
    });
    assert.equal(calledOnWall, false);
    assert.equal(wallRes.auto_attach.reactive_attempts, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.6 Cockpit, MCP Schema, CLI --version & UI surfaces expose v2.6.0 dirs, auto_attach_paths, Claude & badge", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  const [maj, min] = pkg.version.split(".").map(Number);
  assert.ok(maj > 2 || (maj === 2 && min >= 6), `Expected version >= 2.6.0, got ${pkg.version}`);

  const cliVer = execFileSync(process.execPath, [CLI_PATH, "--version"], { encoding: "utf8" }).trim();
  assert.ok(cliVer.includes(pkg.version), `Expected CLI --version (${cliVer}) to include ${pkg.version}`);

  const webUiHtml = fs.readFileSync(path.join(PKG_ROOT, "src", "web-ui.html"), "utf8");
  const embedCardHtml = fs.readFileSync(path.join(PKG_ROOT, "src", "embed-card.html"), "utf8");
  const webServerSrc = fs.readFileSync(path.join(PKG_ROOT, "src", "web-server.mjs"), "utf8");
  assert.match(webUiHtml, /mountDirsInput/);
  assert.match(webUiHtml, /autoAttachSelect/);
  assert.match(webUiHtml, /buildAutoAttachBadgeDom/);
  assert.match(webUiHtml, /data-provider="claude"/);
  assert.match(embedCardHtml, /aa-badge/);
  assert.match(webServerSrc, /auto_attach_paths/);

  const pluginRoot = path.join(os.homedir(), ".gemini", "config", "plugins", "web-ai-research");
  const pluginMcpPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  if (!fs.existsSync(pluginMcpPath)) return;

  const tmpStateDir = makeTmpDir("war-v26-mcp-");
  try {
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ];
    const { stdout } = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [pluginMcpPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, WEB_AI_SKILL_ROOT: PKG_ROOT, WEB_AI_SUBAGENT_STATE_DIR: tmpStateDir },
      });
      let out = "";
      cp.stdout.on("data", (d) => { out += d.toString("utf8"); });
      cp.on("error", reject);
      for (const r of reqs) cp.stdin.write(`${JSON.stringify(r)}\n`);
      const timer = setTimeout(() => cp.kill("SIGTERM"), 6000);
      const check = setInterval(() => {
        if (out.split("\n").filter((l) => l.trim()).length >= 2) {
          clearInterval(check);
          clearTimeout(timer);
          cp.stdin.end();
          setTimeout(() => cp.kill("SIGTERM"), 60);
        }
      }, 40);
      cp.on("close", () => {
        clearInterval(check);
        clearTimeout(timer);
        resolve({ stdout: out });
      });
    });

    const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines[0].result.serverInfo.version, pkg.version);
    const dispatch = lines[1].result.tools.find((t) => t.name === "web_ai_dispatch");
    assert.ok(dispatch?.inputSchema?.properties?.dirs);
    assert.ok(dispatch?.inputSchema?.properties?.auto_attach_paths);
    assert.ok(dispatch?.inputSchema?.properties?.max_auto_attach_retries);
    assert.ok(dispatch?.inputSchema?.properties?.provider?.enum?.includes("claude"));
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});
