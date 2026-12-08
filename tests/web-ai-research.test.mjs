import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  TERMINAL_STATUSES,
  ACTIVE_STATUSES,
  ensureStateDirs,
  getStagingDir,
  cleanupStaleStaging,
  writeJsonAtomic,
  readJsonSafe,
  getJobPaths,
  writeJobState,
  readJobState,
  tryAcquireProviderLockSync,
  releaseProviderLock,
  getProviderLockPath,
  createLockHeartbeatRenewer,
  cleanStaleLocks,
  abortJobProcess,
  openCircuitBreaker,
  getCircuitBreaker,
  resetCircuitBreaker,
  saveIdempotency,
  lookupIdempotentJob,
  reapJobIfZombie,
} from "../src/lock-store.mjs";
import {
  EXIT_CODES,
  PreconditionError,
  RuntimeError,
  isCircuitBreakerError,
  normalizeRunSpec,
  validateLocalFilePath,
} from "../src/run-spec.mjs";
import {
  buildClipboardHookInitScript,
  getDomToMarkdownBrowserSource,
  computeStreamDelta,
  validateClipboardCapture,
  normalizeCitationUrl,
  mergeCitations,
  cleanExtractedMarkdown,
} from "../src/clipboard-hook.mjs";
import {
  estimateTokensCjk200kHybridV2,
  computeRunTelemetry,
  appendTelemetryLedger,
  summarizeTelemetryLedger,
} from "../src/telemetry.mjs";
import {
  GEMINI_ADAPTER,
  normalizeGeminiMode,
  classifyFilesForGeminiInputs,
} from "../src/adapters/gemini.mjs";
import { CHATGPT_ADAPTER, normalizeChatGptMode } from "../src/adapters/chatgpt.mjs";
import { buildEgoRunnerScript } from "../src/ego-runner.mjs";
import { createWebServer } from "../src/web-server.mjs";

const CLI_BIN = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));

function makeTempStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-ai-research-test-"));
  ensureStateDirs(dir);
  return dir;
}

function runCli(args, envExtra = {}) {
  const out = execFileSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      WEB_AI_RESEARCH_SKIP_ALERT: "1",
      ...envExtra,
    },
  });
  return JSON.parse(out);
}

test("per-provider single-flight lock allows gemini+chatgpt concurrently, blocks duplicate provider, and self-heals dead-PID lock", () => {
  const stateDir = makeTempStateDir();
  try {
    const gemLock = tryAcquireProviderLockSync(stateDir, "gemini", "job_gem_1");
    assert.equal(gemLock.acquired, true);

    // Same provider blocked while live PID holds it
    const gemLock2 = tryAcquireProviderLockSync(stateDir, "gemini", "job_gem_2");
    assert.equal(gemLock2.acquired, false);
    assert.equal(gemLock2.holder.job_id, "job_gem_1");

    // Different provider (chatgpt) succeeds concurrently!
    const gptLock = tryAcquireProviderLockSync(stateDir, "chatgpt", "job_gpt_1");
    assert.equal(gptLock.acquired, true);

    gemLock.release();
    gptLock.release();

    // Dead-PID lock self-healing: plant a lock owned by a non-existent PID
    const lockPath = getProviderLockPath(stateDir, "gemini");
    writeJsonAtomic(lockPath, {
      provider: "gemini",
      job_id: "job_dead_pid",
      pid: 9999999,
      process_start_time: "Mon Jan 1 00:00:00 2020",
      acquired_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });

    const healed = tryAcquireProviderLockSync(stateDir, "gemini", "job_gem_healed");
    assert.equal(healed.acquired, true);
    assert.equal(healed.reapedPrevious, true);
    assert.equal(readJsonSafe(lockPath).job_id, "job_gem_healed");

    // Wrong job_id cannot release someone else's lock
    assert.equal(releaseProviderLock(stateDir, "gemini", "wrong_job"), false);
    assert.equal(fs.existsSync(lockPath), true);

    // Owner releases cleanly
    assert.equal(healed.release(), true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("lazy zombie-worker reaping transitions dead-PID and stale-heartbeat jobs to failed_worker_crashed and cleans lock", () => {
  const stateDir = makeTempStateDir();
  try {
    // Case 1: Dead worker PID
    const jobId1 = "war_gemini_deadpid";
    const paths1 = getJobPaths(stateDir, jobId1);
    fs.mkdirSync(paths1.jobDir, { recursive: true });
    writeJobState(stateDir, jobId1, {
      job_id: jobId1,
      provider: "gemini",
      mode: "standard",
      status: "streaming",
      phase: "streaming",
      worker_pid: 9999998,
      created_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });
    const lockPath = getProviderLockPath(stateDir, "gemini");
    writeJsonAtomic(lockPath, {
      provider: "gemini",
      job_id: jobId1,
      pid: 9999998,
      acquired_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });

    const reaped1 = reapJobIfZombie(stateDir, jobId1);
    assert.equal(reaped1.status, "failed_worker_crashed");
    assert.equal(reaped1.error.code, "WORKER_CRASHED");
    assert.equal(fs.existsSync(lockPath), false);

    // Case 2: Alive PID (current process) but heartbeat > 60s stale
    const jobId2 = "war_chatgpt_stalehb";
    const paths2 = getJobPaths(stateDir, jobId2);
    fs.mkdirSync(paths2.jobDir, { recursive: true });
    const oldTs = new Date(Date.now() - 95_000).toISOString();
    writeJobState(stateDir, jobId2, {
      job_id: jobId2,
      provider: "chatgpt",
      mode: "search",
      status: "streaming",
      phase: "streaming",
      worker_pid: process.pid,
      created_at: oldTs,
      heartbeat_at: oldTs,
    });

    const reaped2 = reapJobIfZombie(stateDir, jobId2, { staleMs: 60_000 });
    assert.equal(reaped2.status, "failed_worker_crashed");
    assert.match(reaped2.error.message, /stale/i);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("idempotency index reuses active/completed jobs and ignores crashed jobs", () => {
  const stateDir = makeTempStateDir();
  try {
    const jobId = "war_gemini_idem1";
    const paths = getJobPaths(stateDir, jobId);
    fs.mkdirSync(paths.jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "gemini",
      mode: "deep_research",
      status: "completed",
      phase: "completed",
      created_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    });
    saveIdempotency(stateDir, "watchlist:raycast:2026-12-08", jobId);

    const hit = lookupIdempotentJob(stateDir, "watchlist:raycast:2026-12-08");
    assert.ok(hit);
    assert.equal(hit.reused, true);
    assert.equal(hit.job_id, jobId);

    // If job failed_worker_crashed, idempotency lookup returns null so caller can retry cleanly
    const jobId2 = "war_gemini_idem_crashed";
    fs.mkdirSync(getJobPaths(stateDir, jobId2).jobDir, { recursive: true });
    writeJobState(stateDir, jobId2, {
      job_id: jobId2,
      provider: "gemini",
      mode: "standard",
      status: "failed_worker_crashed",
      created_at: new Date().toISOString(),
    });
    saveIdempotency(stateDir, "key-crashed", jobId2);
    assert.equal(lookupIdempotentJob(stateDir, "key-crashed"), null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("circuit breaker open -> CLI submit blocked_by_circuit -> CLI resume clears cleanly", () => {
  const stateDir = makeTempStateDir();
  try {
    openCircuitBreaker(stateDir, "gemini", {
      reason: "captcha_cloudflare",
      jobId: "war_gemini_orig",
    });
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "OPEN");
    assert.equal(getCircuitBreaker(stateDir, "chatgpt").state, "CLOSED");

    const blocked = runCli([
      "submit",
      "--provider",
      "gemini",
      "--prompt",
      "test prompt while open",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "blocked_by_circuit");
    assert.equal(blocked.reused, false);
    assert.ok(blocked.job_id);

    // ChatGPT is unaffected by Gemini circuit breaker!
    const gptSubmit = runCli([
      "submit",
      "--provider",
      "chatgpt",
      "--search",
      "--prompt",
      "test chatgpt unaffected",
      "--idempotency-key",
      "gpt-key-1",
      "--no-spawn",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(gptSubmit.ok, true);
    assert.equal(gptSubmit.status, "queued");
    assert.equal(gptSubmit.mode, "search");
    assert.equal(gptSubmit.reused, false);

    // Re-submitting same idempotency key reuses job without opening new tab
    const gptReplay = runCli([
      "submit",
      "--provider",
      "chatgpt",
      "--search",
      "--prompt",
      "test chatgpt unaffected",
      "--idempotency-key",
      "gpt-key-1",
      "--no-spawn",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(gptReplay.ok, true);
    assert.equal(gptReplay.reused, true);
    assert.equal(gptReplay.job_id, gptSubmit.job_id);

    // Resume clears Gemini circuit breaker
    const resumed = runCli(["resume", "--provider", "gemini", "--state-dir", stateDir, "--json"]);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.previous_state, "OPEN");
    assert.equal(resumed.state, "CLOSED");
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("clipboard hook intercepts writeText & write(ClipboardItem) in main-world memory with nonce and zero OS pasteboard calls", async () => {
  const src = buildClipboardHookInitScript();
  assert.doesNotMatch(src, /pbpaste|pbcopy/);

  let nativeWriteTextCalled = 0;
  let nativeWriteCalled = 0;

  class FakeClipboard {}
  FakeClipboard.prototype.writeText = async () => {
    nativeWriteTextCalled += 1;
  };
  FakeClipboard.prototype.write = async () => {
    nativeWriteCalled += 1;
  };

  class FakeDataTransfer {
    setData() {}
  }

  const sandbox = {
    window: {},
    document: { addEventListener() {} },
    Document: { prototype: { execCommand: () => true } },
    Clipboard: FakeClipboard,
    DataTransfer: FakeDataTransfer,
    Date,
    Promise,
    Object,
    Array,
    String,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox);

  const clip = new FakeClipboard();
  // Unarmed call passes through
  await clip.writeText("user manual copy");
  assert.equal(nativeWriteTextCalled, 1);

  // Armed writeText is intercepted in page memory; native method is NOT called
  sandbox.__WEB_AI_RESEARCH_ARM_CLIP__("n1");
  await clip.writeText("# Research Report\nHello world");
  assert.equal(nativeWriteTextCalled, 1);
  const res1 = sandbox.__WEB_AI_RESEARCH_READ_CLIP__("n1");
  assert.equal(res1.ok, true);
  assert.equal(res1.via, "writeText");
  assert.match(res1.text, /# Research Report/);

  // Armed ClipboardItem write unwraps text/markdown Blob without calling native write
  sandbox.__WEB_AI_RESEARCH_ARM_CLIP__("n2");
  const fakeItem = {
    types: ["text/markdown", "text/plain"],
    async getType(mime) {
      return {
        async text() {
          return mime === "text/markdown" ? "## Markdown Title\n- item 1" : "plain";
        },
      };
    },
  };
  await clip.write([fakeItem]);
  assert.equal(nativeWriteCalled, 0);
  const res2 = sandbox.__WEB_AI_RESEARCH_READ_CLIP__("n2");
  assert.equal(res2.ok, true);
  assert.equal(res2.via, "write");
  assert.equal(res2.mime, "text/markdown");
  assert.match(res2.text, /## Markdown Title/);

  // Wrong nonce returns ok:false
  assert.equal(sandbox.__WEB_AI_RESEARCH_READ_CLIP__("wrong_nonce").ok, false);
});

test("validateClipboardCapture detects code-block misfires and accepts valid markdown", () => {
  const turnText =
    "Raycast viral launch videos consistently open with a 2-second keyboard shortcut demo, followed by clean motion typography and zero fluff narration. Key hooks include instant speed comparison and developer workflow transformation.";
  const validMd =
    "## Raycast Viral Launch Patterns\n\nRaycast viral launch videos consistently open with a **2-second keyboard shortcut demo**, followed by clean motion typography and zero fluff narration.\n\n- Key hooks include instant speed comparison and developer workflow transformation.";
  const codeBlockMisfire = "npm install @raycast/api";
  const unrelatedTurn = "Here is a recipe for sourdough bread with flour, water, salt, and wild yeast starter fermented overnight.";

  const okRes = validateClipboardCapture(validMd, turnText);
  assert.equal(okRes.valid, true);

  const misfireRes = validateClipboardCapture(codeBlockMisfire, turnText);
  assert.equal(misfireRes.valid, false);
  assert.equal(misfireRes.reason, "ratio_too_small");

  const unrelatedRes = validateClipboardCapture(unrelatedTurn, turnText);
  assert.equal(unrelatedRes.valid, false);
  assert.equal(unrelatedRes.reason, "low_content_overlap");
});

test("citation URL normalization strips tracking params, filters internal links, and deduplicates", () => {
  assert.equal(
    normalizeCitationUrl("https://www.raycast.com/blog/launch?utm_source=chatgpt&utm_medium=web&ref=home&id=42"),
    "https://www.raycast.com/blog/launch?id=42"
  );
  assert.equal(normalizeCitationUrl("https://gemini.google.com/app/123"), null);
  assert.equal(normalizeCitationUrl("https://chatgpt.com/c/abc"), null);
  assert.equal(normalizeCitationUrl("http://127.0.0.1:3847/api"), null);

  const md =
    "Check [Raycast Blog](https://www.raycast.com/blog/launch?utm_source=gemini) and https://youtube.com/watch?v=abc123&si=trackme";
  const domLinks = [
    { url: "https://www.raycast.com/blog/launch?ref=sidebar", title: "Raycast" },
    { url: "https://github.com/raycast/extensions?fbclid=xyz", title: "Raycast Extensions" },
    { url: "https://chatgpt.com/g/g-123", title: "Internal" },
  ];
  const merged = mergeCitations(md, domLinks);
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((c) => c.url),
    [
      "https://www.raycast.com/blog/launch",
      "https://youtube.com/watch?v=abc123",
      "https://github.com/raycast/extensions",
    ]
  );
  assert.equal(merged[0].title, "Raycast Blog");
});

test("adapters and generated ego-runner script enforce safety invariants (no playwright, no bringToFront)", () => {
  assert.equal(normalizeGeminiMode({ deepResearch: true }), "deep_research");
  assert.equal(normalizeChatGptMode({ search: true }), "search");
  assert.ok(GEMINI_ADAPTER.selectors.composer.length >= 2);
  assert.ok(GEMINI_ADAPTER.selectors.modelPickerBtn.length >= 2);
  assert.ok(GEMINI_ADAPTER.selectors.modelMenuItem.length >= 2);
  assert.ok(Array.isArray(GEMINI_ADAPTER.modelAliases.neon));
  assert.ok(GEMINI_ADAPTER.modelAliases.neon.includes("4 neon"));
  assert.ok(CHATGPT_ADAPTER.selectors.composer.length >= 2);

  const domSource = getDomToMarkdownBrowserSource();
  assert.match(domSource, /\.cdk-visually-hidden/);
  assert.match(domSource, /\.sr-only/);

  const script = buildEgoRunnerScript("/tmp/fake-config.json");
  assert.doesNotMatch(script, /playwright/);
  assert.doesNotMatch(script, /bringToFront/);
  assert.match(script, /selectRequestedModel/);
  assert.match(script, /COMPOSER_DRAFT_CLEARED/);
  assert.match(script, /GEMINI_SUBMIT_RECOVERY_START/);
  assert.match(script, /\.cdk-visually-hidden/);
  assert.match(script, /Gemini\\s\*说/);
  assert.match(script, /TEXT_DELTA/);
  assert.match(script, /TEXT_SNAPSHOT/);
  assert.match(script, /THINKING_DELTA/);
  assert.match(script, /SUBMIT_FAILED/);
  assert.match(script, /Emulation\.setFocusEmulationEnabled/);
  assert.match(script, /Page\.setWebLifecycleState/);
  assert.match(script, /Page\.addScriptToEvaluateOnNewDocument/);
  assert.match(script, /task\.finish\(\{\s*keep:\s*\[\]\s*\}\)/);
});

test("computeStreamDelta computes incremental appends, trailing edits, and rewrite snapshots", () => {
  assert.deepEqual(computeStreamDelta("", ""), { kind: "none" });
  assert.deepEqual(computeStreamDelta("abc", "abc"), { kind: "none" });
  assert.deepEqual(computeStreamDelta("", "Hello"), { kind: "delta", delta: "Hello", replaceFrom: 0 });
  assert.deepEqual(computeStreamDelta("Hello", "Hello world!"), { kind: "delta", delta: " world!", replaceFrom: 5 });
  assert.deepEqual(computeStreamDelta("Hello.", "Hello, world!"), { kind: "delta", delta: ", world!", replaceFrom: 5 });
  assert.deepEqual(computeStreamDelta("Completely different initial sentence", "Rewritten response text"), {
    kind: "snapshot",
    text: "Rewritten response text",
  });
});

test("CLI watch replays events.jsonl as NDJSON and exits cleanly on terminal job", () => {
  const stateDir = makeTempStateDir();
  try {
    const jobId = "war_gemini_watch_test";
    const paths = getJobPaths(stateDir, jobId);
    fs.mkdirSync(paths.jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "gemini",
      mode: "standard",
      status: "completed",
      phase: "completed",
      created_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    });
    fs.writeFileSync(
      paths.eventsPath,
      [
        JSON.stringify({ ts: "2026-12-09T01:00:00.000Z", type: "JOB_CREATED", provider: "gemini" }),
        JSON.stringify({ ts: "2026-12-09T01:00:02.000Z", type: "TEXT_DELTA", seq: 1, delta: "你好" }),
        JSON.stringify({ ts: "2026-12-09T01:00:03.000Z", type: "COMPLETED", chars: 2 }),
      ].join("\n") + "\n",
      "utf8"
    );
    const out = execFileSync(process.execPath, [CLI_BIN, "watch", jobId, "--state-dir", stateDir], {
      encoding: "utf8",
    });
    const parsed = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].type, "JOB_CREATED");
    assert.equal(parsed[1].type, "TEXT_DELTA");
    assert.equal(parsed[1].delta, "你好");
    assert.equal(parsed[2].type, "COMPLETED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI doctor, status, result, and list return expected JSON contracts", () => {
  const stateDir = makeTempStateDir();
  try {
    const doc = runCli(["doctor", "--state-dir", stateDir, "--json"]);
    assert.equal(typeof doc.ok, "boolean");
    assert.equal(doc.state_dir.writable, true);
    assert.equal(typeof doc.ego_browser.executable, "boolean");
    assert.equal(typeof doc.ego_handoff_alert.executable, "boolean");
    assert.equal(doc.circuit_breakers.gemini.state, "CLOSED");
    assert.equal(doc.circuit_breakers.chatgpt.state, "CLOSED");

    const sub = runCli([
      "submit",
      "--provider",
      "gemini",
      "--model",
      "neon",
      "--deep-research",
      "--prompt",
      "Analyze Raycast hooks",
      "--meta-json",
      '{"watchlist_id":"wl_1"}',
      "--no-spawn",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(sub.ok, true);
    assert.equal(sub.mode, "deep_research");
    assert.equal(sub.model, "neon");

    const st = runCli(["status", sub.job_id, "--state-dir", stateDir, "--json"]);
    assert.equal(st.ok, true);
    assert.equal(st.job_id, sub.job_id);
    assert.equal(st.model, "neon");
    assert.equal(st.status, "queued");
    assert.deepEqual(st.meta, { watchlist_id: "wl_1" });

    // Simulate completed job artifact & verify `result <jobId>`
    const paths = getJobPaths(stateDir, sub.job_id);
    writeJsonAtomic(paths.resultPath, {
      ok: true,
      job_id: sub.job_id,
      provider: "gemini",
      mode: "deep_research",
      status: "completed",
      extraction_mode: "clipboard_hook",
      markdown: "# Report\nDone",
      citations: [{ url: "https://www.raycast.com", title: "Raycast", domain: "raycast.com" }],
      elapsed_sec: 12.3,
      completed_at: new Date().toISOString(),
      artifacts: {
        markdown_path: paths.markdownPath,
        result_path: paths.resultPath,
        events_path: paths.eventsPath,
      },
    });
    writeJobState(stateDir, sub.job_id, {
      ...readJsonSafe(paths.statePath),
      status: "completed",
      phase: "completed",
      extraction_mode: "clipboard_hook",
      completed_at: new Date().toISOString(),
    });

    const res = runCli(["result", sub.job_id, "--state-dir", stateDir, "--json"]);
    assert.equal(res.ok, true);
    assert.equal(res.extraction_mode, "clipboard_hook");
    assert.equal(res.citations.length, 1);
    assert.match(res.markdown, /# Report/);

    const listed = runCli(["list", "--limit", "5", "--state-dir", stateDir, "--json"]);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 1);
    assert.equal(listed.jobs[0].job_id, sub.job_id);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 2 Gate 1: Run-Spec, Sandbox, Gemini Input Classification, Lock/Abort,
// and Web Workbench Security & Streaming Red-Team Suite
// ============================================================================

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function startTestServer(stateDir, opts = {}) {
  const server = createWebServer({ stateDir, host: "127.0.0.1", port: 0, ...opts });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    server,
    port,
    token: server.sessionToken,
    origin: `http://127.0.0.1:${port}`,
    hostHeader: `127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("normalizeRunSpec enforces mutual exclusions and provider capability gates", () => {
  const stateDir = makeTempStateDir();
  try {
    // --task + --deep-research mutually exclusive
    assert.throws(
      () => normalizeRunSpec({ provider: "gemini", task: true, deepResearch: true }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY" && err.exitCode === 2
    );

    // --task + --search mutually exclusive
    assert.throws(
      () => normalizeRunSpec({ provider: "gemini", task: true, search: true }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );

    // --task on chatgpt rejected
    assert.throws(
      () => normalizeRunSpec({ provider: "chatgpt", task: true }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );

    // --thinking on chatgpt rejected
    assert.throws(
      () => normalizeRunSpec({ provider: "chatgpt", thinking: "high" }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );

    // --local-bridge require on non-task rejected
    assert.throws(
      () => normalizeRunSpec({ provider: "gemini", localBridge: "require" }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );
    assert.throws(
      () => normalizeRunSpec({ provider: "gemini", deepResearch: true, localBridge: "require" }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );

    // Valid Gemini task spec defaults
    const spec = normalizeRunSpec(
      { provider: "gemini", task: true, thinking: "高", model: "hydrogen", source: "workbench" },
      { stateDir }
    );
    assert.equal(spec.mode, "task");
    assert.equal(spec.task, true);
    assert.equal(spec.thinking, "high");
    assert.equal(spec.localBridge, "auto");
    assert.equal(spec.onApproval, "park");
    assert.equal(spec.profile.stabilizeTicks, 10);
    assert.equal(spec.profile.hardTimeoutSec, 1200);

    // Non-TTY CLI defaults onApproval to abort
    const cliSpec = normalizeRunSpec({ provider: "gemini", task: true, localBridge: "require" }, { stateDir, isTTY: false });
    assert.equal(cliSpec.localBridge, "require");
    assert.equal(cliSpec.onApproval, "abort");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI submit fails fast with exit code 2 on PreconditionError without creating job or touching circuit breaker", () => {
  const stateDir = makeTempStateDir();
  try {
    const res = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "submit",
        "--provider",
        "chatgpt",
        "--task",
        "--prompt",
        "invalid combo",
        "--state-dir",
        stateDir,
        "--json",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, WEB_AI_RESEARCH_SKIP_ALERT: "1" },
      }
    );
    assert.equal(res.status, EXIT_CODES.PRECONDITION_ERROR);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "ERR_UNSUPPORTED_CAPABILITY");
    assert.equal(parsed.error.category, "PRECONDITION_ERROR");
    assert.equal(getCircuitBreaker(stateDir, "chatgpt").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("validateLocalFilePath rejects sensitive paths, dot-entries, directories, oversized files, and out-of-root files", () => {
  const stateDir = makeTempStateDir();
  const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-allowed-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-outside-"));
  try {
    // Rejects /etc/hosts
    assert.throws(
      () => validateLocalFilePath("/etc/hosts", { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // Rejects ~/Library (probe an existing file under ~/Library if available)
    const libPrefDir = path.join(os.homedir(), "Library", "Preferences");
    if (fs.existsSync(libPrefDir)) {
      const sample = fs.readdirSync(libPrefDir).find((f) => {
        try {
          return fs.statSync(path.join(libPrefDir, f)).isFile();
        } catch {
          return false;
        }
      });
      if (sample) {
        assert.throws(
          () => validateLocalFilePath(`~/Library/Preferences/${sample}`, { stateDir }),
          (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
        );
      }
    }

    // Rejects ~/.ssh/id_rsa (whether existing or missing) and dot-entries (.ssh / .env)
    assert.throws(
      () => validateLocalFilePath("~/.ssh/id_rsa", { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );
    const dotSshDir = path.join(allowedDir, ".ssh");
    fs.mkdirSync(dotSshDir, { recursive: true });
    const fakeKey = path.join(dotSshDir, "id_rsa");
    fs.writeFileSync(fakeKey, "PRIVATE KEY", "utf8");
    assert.throws(
      () => validateLocalFilePath(fakeKey, { stateDir, enforceAllowedRoots: true, allowedRoots: [fs.realpathSync(allowedDir)] }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );
    const dotEnv = path.join(allowedDir, ".env");
    fs.writeFileSync(dotEnv, "SECRET=1", "utf8");
    assert.throws(
      () => validateLocalFilePath(dotEnv, { stateDir, enforceAllowedRoots: true, allowedRoots: [fs.realpathSync(allowedDir)] }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // Rejects directories
    assert.throws(
      () => validateLocalFilePath(allowedDir, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // Rejects oversized files
    const bigFile = path.join(allowedDir, "big.bin");
    fs.writeFileSync(bigFile, Buffer.alloc(64, 0x41));
    assert.throws(
      () => validateLocalFilePath(bigFile, { stateDir, maxFileBytes: 32 }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // Rejects files outside allowedRoots when enforceAllowedRoots=true
    const outsideFile = path.join(outsideDir, "note.txt");
    fs.writeFileSync(outsideFile, "outside", "utf8");
    assert.throws(
      () =>
        validateLocalFilePath(outsideFile, {
          stateDir,
          enforceAllowedRoots: true,
          allowedRoots: [fs.realpathSync(allowedDir)],
        }),
      (err) => err instanceof PreconditionError && err.code === "ERR_FILE_INVALID"
    );

    // Accepts valid file in allowedRoots
    const okFile = path.join(allowedDir, "sample.txt");
    fs.writeFileSync(okFile, "hello world", "utf8");
    const validRes = validateLocalFilePath(okFile, {
      stateDir,
      enforceAllowedRoots: true,
      allowedRoots: [fs.realpathSync(allowedDir)],
    });
    assert.equal(validRes.name, "sample.txt");
    assert.equal(validRes.size, 11);
    assert.equal(validRes.staged, false);

    // Accepts valid file in staging even with strict allowedRoots
    const stagedDir = path.join(getStagingDir(stateDir), "upl_test_1");
    fs.mkdirSync(stagedDir, { recursive: true });
    const stagedFile = path.join(stagedDir, "diagram.png");
    fs.writeFileSync(stagedFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const stagedRes = validateLocalFilePath(stagedFile, {
      stateDir,
      enforceAllowedRoots: true,
      allowedRoots: [fs.realpathSync(allowedDir)],
    });
    assert.equal(stagedRes.staged, true);
    assert.equal(stagedRes.name, "diagram.png");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(allowedDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("classifyFilesForGeminiInputs routes media vs doc/code/zip dynamically and falls back to chooser", () => {
  const descriptors = [
    { index: 0, accept: "image/*,video/*", multiple: true },
    { index: 1, accept: ".txt,.pdf,.mjs,.zip,text/*,application/pdf", multiple: true },
  ];

  const plan = classifyFilesForGeminiInputs(
    ["/tmp/a.png", "/tmp/b.mjs", "/tmp/c.txt", "/tmp/d.zip", "/tmp/e.jpg"],
    descriptors
  );
  assert.deepEqual(plan, [
    { inputIndex: 0, paths: ["/tmp/a.png", "/tmp/e.jpg"] },
    { inputIndex: 1, paths: ["/tmp/b.mjs", "/tmp/c.txt", "/tmp/d.zip"] },
  ]);

  // Single-file input (multiple: false) splits files into separate entries
  const singlePlan = classifyFilesForGeminiInputs(
    ["/tmp/1.png", "/tmp/2.png"],
    [{ index: 0, accept: "image/*", multiple: false }]
  );
  assert.deepEqual(singlePlan, [
    { inputIndex: 0, paths: ["/tmp/1.png"] },
    { inputIndex: 0, paths: ["/tmp/2.png"] },
  ]);

  // No matching descriptor -> chooser fallback
  const fallbackNoInputs = classifyFilesForGeminiInputs(["/tmp/a.png", "/tmp/b.zip"], []);
  assert.deepEqual(fallbackNoInputs, [{ fallbackChooser: true, paths: ["/tmp/a.png", "/tmp/b.zip"] }]);

  // Media-only input with doc file -> doc file routes to chooser fallback
  const partialFallback = classifyFilesForGeminiInputs(
    ["/tmp/a.png", "/tmp/b.zip"],
    [{ index: 0, accept: "image/*", multiple: true }]
  );
  assert.deepEqual(partialFallback, [
    { inputIndex: 0, paths: ["/tmp/a.png"] },
    { fallbackChooser: true, paths: ["/tmp/b.zip"] },
  ]);
});

test("normalizeGeminiMode supports task mode and enforces mutual exclusions", () => {
  assert.equal(normalizeGeminiMode({ task: true }), "task");
  assert.equal(normalizeGeminiMode({ mode: "task" }), "task");
  assert.ok(GEMINI_ADAPTER.supportedModes.includes("task"));
  assert.ok(Array.isArray(GEMINI_ADAPTER.thinkingAliases.low));
  assert.ok(Array.isArray(GEMINI_ADAPTER.thinkingAliases.high));
  assert.ok(GEMINI_ADAPTER.selectors.taskModeBtn.length >= 1);
  assert.ok(GEMINI_ADAPTER.selectors.fileInput.length >= 2);
  assert.ok(CHATGPT_ADAPTER.selectors.fileInput.length >= 1);
  assert.throws(
    () => normalizeGeminiMode({ task: true, deepResearch: true }),
    (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
  );
  assert.throws(
    () => normalizeGeminiMode({ task: true, search: true }),
    (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
  );
});

test("createLockHeartbeatRenewer throttles atomic 5s renewals and stops cleanly", () => {
  const stateDir = makeTempStateDir();
  try {
    const lock = tryAcquireProviderLockSync(stateDir, "gemini", "job_hb_1", { source: "workbench" });
    assert.equal(lock.acquired, true);
    const lockPath = getProviderLockPath(stateDir, "gemini");
    assert.equal(readJsonSafe(lockPath).source, "workbench");

    const renewer = createLockHeartbeatRenewer(stateDir, "gemini", "job_hb_1", {
      source: "workbench",
      intervalMs: 5000,
    });

    // First renew succeeds atomically
    assert.equal(renewer.renew(), true);
    const afterFirst = readJsonSafe(lockPath);
    assert.equal(afterFirst.job_id, "job_hb_1");
    assert.equal(afterFirst.source, "workbench");
    assert.equal(afterFirst.pid, process.pid);

    // Immediate second renew within 5s window is throttled
    assert.equal(renewer.renew(), false);

    // Force renew bypasses 5s throttle
    assert.equal(renewer.renew(true), true);

    // After stop(), renew returns false even with force
    renewer.stop();
    assert.equal(renewer.renew(true), false);

    lock.release();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("stale lock reaping cleans dead PID locks, protects live PID locks, and cleans unreferenced staging", () => {
  const stateDir = makeTempStateDir();
  try {
    // 1. Live PID with >30s old heartbeat is NOT reaped
    const liveLockPath = getProviderLockPath(stateDir, "gemini");
    writeJsonAtomic(liveLockPath, {
      provider: "gemini",
      job_id: "job_live",
      source: "cli",
      pid: process.pid,
      acquired_at: new Date(Date.now() - 120_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 90_000).toISOString(),
    });
    const blocked = tryAcquireProviderLockSync(stateDir, "gemini", "job_other");
    assert.equal(blocked.acquired, false);
    assert.equal(cleanStaleLocks(stateDir).removed_count, 0);

    // 2. Dead PID with >30s old heartbeat IS reaped by cleanStaleLocks
    const deadLockPath = getProviderLockPath(stateDir, "chatgpt");
    writeJsonAtomic(deadLockPath, {
      provider: "chatgpt",
      job_id: "job_dead",
      source: "cli",
      pid: 9999997,
      acquired_at: new Date(Date.now() - 120_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 90_000).toISOString(),
    });
    const cleaned = cleanStaleLocks(stateDir);
    assert.equal(cleaned.removed_count, 1);
    assert.deepEqual(cleaned.removed, ["chatgpt"]);
    assert.equal(fs.existsSync(deadLockPath), false);

    // 3. cleanupStaleStaging skips active waiting_human job uploads and deletes unreferenced ones
    const stagingDir = getStagingDir(stateDir);
    const activeUploadDir = path.join(stagingDir, "upl_active_keep");
    const staleUploadDir = path.join(stagingDir, "upl_stale_drop");
    fs.mkdirSync(activeUploadDir, { recursive: true });
    fs.mkdirSync(staleUploadDir, { recursive: true });
    const activeFile = path.join(activeUploadDir, "keep.txt");
    fs.writeFileSync(activeFile, "keep", "utf8");
    fs.writeFileSync(path.join(staleUploadDir, "drop.txt"), "drop", "utf8");

    const jobId = "war_gemini_waiting";
    fs.mkdirSync(getJobPaths(stateDir, jobId).jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "gemini",
      mode: "task",
      status: "waiting_human",
      files: [activeFile],
      created_at: new Date().toISOString(),
    });
    assert.ok(ACTIVE_STATUSES.has("waiting_human"));
    assert.ok(TERMINAL_STATUSES.has("aborted"));
    assert.ok(TERMINAL_STATUSES.has("failed_precondition"));

    const stClean = cleanupStaleStaging(stateDir, 0);
    assert.deepEqual(stClean.removed, ["upl_stale_drop"]);
    assert.deepEqual(stClean.skipped, ["upl_active_keep"]);
    assert.equal(fs.existsSync(activeFile), true);
    assert.equal(fs.existsSync(staleUploadDir), false);

    releaseProviderLock(stateDir, "gemini", "job_live");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PreconditionError and abortJobProcess never increment or open circuit breaker", async () => {
  const stateDir = makeTempStateDir();
  try {
    // Error classification invariants
    assert.equal(isCircuitBreakerError(new PreconditionError("ERR_BRIDGE_UNPAIRED", "unpaired")), false);
    assert.equal(isCircuitBreakerError("ERR_THINKING_UNSUPPORTED"), false);
    assert.equal(isCircuitBreakerError("ERR_UPLOAD_TIMEOUT"), false);
    assert.equal(isCircuitBreakerError("ABORTED_APPROVAL_TIMEOUT"), false);
    assert.equal(isCircuitBreakerError("USER_ABORT"), false);
    assert.equal(isCircuitBreakerError(new RuntimeError("AUTH_REQUIRED", "login")), true);
    assert.equal(isCircuitBreakerError("RISK_BLOCKED"), true);

    // Abort an active job -> marks aborted, releases lock, appends JOB_ABORTED, circuit breaker stays CLOSED
    const jobId = "war_gemini_abort_test";
    const paths = getJobPaths(stateDir, jobId);
    fs.mkdirSync(paths.jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "gemini",
      mode: "task",
      status: "streaming",
      phase: "streaming",
      worker_pid: 9999996,
      created_at: new Date().toISOString(),
    });
    const lock = tryAcquireProviderLockSync(stateDir, "gemini", jobId);
    assert.equal(lock.acquired, true);

    const aborted = await abortJobProcess(stateDir, jobId, { waitMs: 50 });
    assert.equal(aborted.ok, true);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.lock_released, true);
    assert.equal(fs.existsSync(getProviderLockPath(stateDir, "gemini")), false);
    assert.equal(readJobState(stateDir, jobId).status, "aborted");
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "CLOSED");
    const eventsRaw = fs.readFileSync(paths.eventsPath, "utf8");
    assert.match(eventsRaw, /JOB_ABORTED/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server Host header validation: evil.com -> 403, localhost -> 302, canonical 127.0.0.1 -> 200 with security headers", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    // Evil Host on GET / -> 403
    const evilRoot = await rawHttpRequest({
      port: srv.port,
      reqPath: "/",
      headers: { Host: "evil.com" },
    });
    assert.equal(evilRoot.status, 403);

    // Evil Host on GET /api/doctor -> 403
    const evilApi = await rawHttpRequest({
      port: srv.port,
      reqPath: "/api/doctor",
      headers: { Host: "evil.com" },
    });
    assert.equal(evilApi.status, 403);

    // localhost:<port> on GET / -> 302 redirect to canonical 127.0.0.1:<port>/
    const localhostRes = await rawHttpRequest({
      port: srv.port,
      reqPath: "/",
      headers: { Host: `localhost:${srv.port}` },
    });
    assert.equal(localhostRes.status, 302);
    assert.equal(localhostRes.headers.location, `http://127.0.0.1:${srv.port}/`);

    // Cross-site Sec-Fetch-Site on GET / -> 403
    const crossSite = await rawHttpRequest({
      port: srv.port,
      reqPath: "/",
      headers: { Host: srv.hostHeader, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    // Canonical GET / -> 200 with HttpOnly SameSite=Strict cookie, X-Frame-Options, CSP, no-store, and meta token
    const okRoot = await rawHttpRequest({
      port: srv.port,
      reqPath: "/",
      headers: { Host: srv.hostHeader, "Sec-Fetch-Site": "none" },
    });
    assert.equal(okRoot.status, 200);
    assert.equal(okRoot.headers["x-frame-options"], "DENY");
    assert.match(String(okRoot.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.equal(okRoot.headers["cache-control"], "no-store");
    const setCookie = Array.isArray(okRoot.headers["set-cookie"])
      ? okRoot.headers["set-cookie"].join("; ")
      : String(okRoot.headers["set-cookie"] || "");
    assert.match(setCookie, new RegExp(`war_sid=${srv.token}`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(okRoot.body, new RegExp(`<meta name="x-workbench-token" content="${srv.token}"\\s*/?>`));
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server POST routes enforce Origin, war_sid Cookie, and X-Workbench-Token (401/403)", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    const payload = JSON.stringify({ provider: "gemini" });

    // Missing Origin -> 403
    const noOrigin = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/resume",
      headers: {
        Host: srv.hostHeader,
        Cookie: `war_sid=${srv.token}`,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    assert.equal(noOrigin.status, 403);

    // Wrong Origin -> 403
    const badOrigin = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/resume",
      headers: {
        Host: srv.hostHeader,
        Origin: "http://evil.com",
        Cookie: `war_sid=${srv.token}`,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    assert.equal(badOrigin.status, 403);

    // Missing Cookie -> 401
    const noCookie = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/resume",
      headers: {
        Host: srv.hostHeader,
        Origin: srv.origin,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    assert.equal(noCookie.status, 401);

    // Missing X-Workbench-Token -> 401
    const noToken = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/resume",
      headers: {
        Host: srv.hostHeader,
        Origin: srv.origin,
        Cookie: `war_sid=${srv.token}`,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    assert.equal(noToken.status, 401);

    // All three valid -> 200
    const okRes = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/resume",
      headers: {
        Host: srv.hostHeader,
        Origin: srv.origin,
        Cookie: `war_sid=${srv.token}`,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    assert.equal(okRes.status, 200);
    assert.equal(JSON.parse(okRes.body).ok, true);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server POST /api/uploads streams binary with exact SHA-256 match and sanitizes filename", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    const binaryBuf = crypto.randomBytes(8192);
    const expectedSha = crypto.createHash("sha256").update(binaryBuf).digest("hex");

    const res = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/uploads",
      headers: {
        Host: srv.hostHeader,
        Origin: srv.origin,
        Cookie: `war_sid=${srv.token}`,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("../../测试 sample.png"),
      },
      body: binaryBuf,
    });
    assert.equal(res.status, 201);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.filename, "测试 sample.png");
    assert.equal(parsed.size, binaryBuf.length);
    assert.equal(parsed.sha256, expectedSha);
    assert.ok(fs.existsSync(parsed.path));
    assert.equal(Buffer.compare(fs.readFileSync(parsed.path), binaryBuf), 0);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server POST /api/uploads exceeding limit returns clean HTTP 413 with zero staging leftover", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir, { maxUploadBytes: 1024 });
  try {
    // Case A: Declared Content-Length > limit
    const bigBuf = Buffer.alloc(4096, 0x7a);
    const resDeclared = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/uploads",
      headers: {
        Host: srv.hostHeader,
        Origin: srv.origin,
        Cookie: `war_sid=${srv.token}`,
        "X-Workbench-Token": srv.token,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bigBuf.length),
        "X-File-Name": "too-big.bin",
      },
      body: bigBuf,
    });
    assert.equal(resDeclared.status, 413);
    assert.equal(JSON.parse(resDeclared.body).error.code, "PAYLOAD_TOO_LARGE");

    // Case B: Chunked transfer (no Content-Length) exceeding limit mid-stream
    const resChunked = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          method: "POST",
          path: "/api/uploads",
          headers: {
            Host: srv.hostHeader,
            Origin: srv.origin,
            Cookie: `war_sid=${srv.token}`,
            "X-Workbench-Token": srv.token,
            "Content-Type": "application/octet-stream",
            "Transfer-Encoding": "chunked",
            "X-File-Name": "chunked-big.bin",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
          });
        }
      );
      req.on("error", (err) => {
        // Ignore EPIPE/ECONNRESET if server destroyed socket after sending complete 413 response
        if (err && (err.code === "EPIPE" || err.code === "ECONNRESET")) return;
        reject(err);
      });
      req.write(Buffer.alloc(700, 0x61));
      setTimeout(() => {
        if (!req.destroyed) {
          req.write(Buffer.alloc(700, 0x62));
          req.end();
        }
      }, 20);
    });
    assert.equal(resChunked.status, 413);
    assert.equal(JSON.parse(resChunked.body).error.code, "PAYLOAD_TOO_LARGE");

    // Give fs close handler a moment and verify zero leftover staging entries
    await new Promise((r) => setTimeout(r, 80));
    const stagingEntries = fs.readdirSync(getStagingDir(stateDir));
    assert.deepEqual(stagingEntries, []);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server POST /api/jobs rejects disallowed paths (403) and invalid capability combos (400) before spawning CLI", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    const baseHeaders = {
      Host: srv.hostHeader,
      Origin: srv.origin,
      Cookie: `war_sid=${srv.token}`,
      "X-Workbench-Token": srv.token,
      "Content-Type": "application/json",
    };

    // Disallowed file path -> 403
    const forbiddenPathRes = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/jobs",
      headers: baseHeaders,
      body: JSON.stringify({
        provider: "gemini",
        prompt: "inspect hosts",
        files: ["/etc/hosts"],
      }),
    });
    assert.equal(forbiddenPathRes.status, 403);
    assert.equal(JSON.parse(forbiddenPathRes.body).error.code, "ERR_FILE_INVALID");

    // Invalid capability (--task on chatgpt) -> 400
    const badCapRes = await rawHttpRequest({
      port: srv.port,
      method: "POST",
      reqPath: "/api/jobs",
      headers: baseHeaders,
      body: JSON.stringify({
        provider: "chatgpt",
        task: true,
        prompt: "invalid task",
      }),
    });
    assert.equal(badCapRes.status, 400);
    assert.equal(JSON.parse(badCapRes.body).error.code, "ERR_UNSUPPORTED_CAPABILITY");
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server SSE enforces war_sid cookie, replays from Last-Event-ID without duplicates, and disconnect never kills running job", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    // 1. Terminal job with 3 events -> test Last-Event-ID replay
    const doneJobId = "war_gemini_sse_replay";
    const donePaths = getJobPaths(stateDir, doneJobId);
    fs.mkdirSync(donePaths.jobDir, { recursive: true });
    writeJobState(stateDir, doneJobId, {
      job_id: doneJobId,
      provider: "gemini",
      mode: "task",
      status: "completed",
      phase: "completed",
      created_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    });
    fs.writeFileSync(
      donePaths.eventsPath,
      [
        JSON.stringify({ ts: "2026-12-09T01:00:00Z", type: "JOB_CREATED" }),
        JSON.stringify({ ts: "2026-12-09T01:00:01Z", type: "THINKING_VERIFIED", active: "low" }),
        JSON.stringify({ ts: "2026-12-09T01:00:02Z", type: "TEXT_DELTA", delta: "hello" }),
      ].join("\n") + "\n",
      "utf8"
    );

    // Missing cookie -> 401
    const noCookieSse = await rawHttpRequest({
      port: srv.port,
      reqPath: `/api/jobs/${doneJobId}/stream`,
      headers: { Host: srv.hostHeader },
    });
    assert.equal(noCookieSse.status, 401);

    // Replay with Last-Event-ID: 1 -> skips event #1, receives #2 and #3 + done
    const replaySse = await rawHttpRequest({
      port: srv.port,
      reqPath: `/api/jobs/${doneJobId}/stream`,
      headers: {
        Host: srv.hostHeader,
        Cookie: `war_sid=${srv.token}`,
        "Last-Event-ID": "1",
      },
    });
    assert.equal(replaySse.status, 200);
    assert.doesNotMatch(replaySse.body, /JOB_CREATED/);
    assert.match(replaySse.body, /id: 2\nevent: job_event[\s\S]*THINKING_VERIFIED/);
    assert.match(replaySse.body, /id: 3\nevent: job_event[\s\S]*TEXT_DELTA/);
    assert.match(replaySse.body, /event: done/);

    // 2. Active running job: connect SSE, receive initial event, abruptly destroy socket -> job remains streaming & lock intact!
    const activeJobId = "war_gemini_sse_active";
    const activePaths = getJobPaths(stateDir, activeJobId);
    fs.mkdirSync(activePaths.jobDir, { recursive: true });
    writeJobState(stateDir, activeJobId, {
      job_id: activeJobId,
      provider: "gemini",
      mode: "task",
      status: "streaming",
      phase: "streaming",
      worker_pid: process.pid,
      created_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
    });
    fs.writeFileSync(
      activePaths.eventsPath,
      JSON.stringify({ ts: new Date().toISOString(), type: "TEXT_DELTA", delta: "chunk1" }) + "\n",
      "utf8"
    );
    const lock = tryAcquireProviderLockSync(stateDir, "gemini", activeJobId);
    assert.equal(lock.acquired, true);

    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          method: "GET",
          path: `/api/jobs/${activeJobId}/stream`,
          headers: {
            Host: srv.hostHeader,
            Cookie: `war_sid=${srv.token}`,
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once("data", (chunk) => {
            assert.match(chunk.toString("utf8"), /chunk1/);
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", (err) => {
        if (err && err.code === "ECONNRESET") return;
        reject(err);
      });
      req.end();
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(readJobState(stateDir, activeJobId).status, "streaming");
    assert.equal(fs.existsSync(getProviderLockPath(stateDir, "gemini")), true);
    lock.release();
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("cleanExtractedMarkdown & normalizeCitationUrl strip Google favicon noise and normalize backslash hard breaks", () => {
  const dirty = [
    "## **GPT-6.3 Astra**\\",
    "尚未正式发布",
    "",
    "[image](https://www.google.com/s2/favicons?domain=https://openai.com\\&sz=32)",
    "",
    "| 能力 | 提升 |",
    "| --- | --- |",
    "| 速度 | 提升 30% |",
    "",
    "参考 [TestingCatalog](https://www.testingcatalog.com/test/?utm_source=chatgpt.com)",
  ].join("\n");

  const cleaned = cleanExtractedMarkdown(dirty);
  assert.doesNotMatch(cleaned, /google\.com\/s2\/favicons/i);
  assert.doesNotMatch(cleaned, /\\\n/);
  assert.match(cleaned, /\| 能力 \| 提升 \|/);

  assert.equal(normalizeCitationUrl("https://www.google.com/s2/favicons?domain=openai.com&sz=32"), null);
  assert.equal(normalizeCitationUrl("https://example.com/favicon.ico"), null);

  const cits = mergeCitations(cleaned, [
    { url: "https://www.google.com/s2/favicons?domain=openai.com&sz=32", title: "image" },
    { url: "https://www.testingcatalog.com/test/?utm_source=chatgpt.com", title: "TestingCatalog" },
  ]);
  assert.equal(cits.length, 1);
  assert.equal(cits[0].url, "https://www.testingcatalog.com/test/");
});

test("DevSpace telemetry estimator (cjk_200k_hybrid_v2) separates exact I/O from estimated tokens, opaque thinking=null, binary exclusions & degraded status", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-tel-test-"));
  try {
    const cjk100 = "测试".repeat(50); // 100 CJK chars -> ~78 tokens (not 145!)
    const est100 = estimateTokensCjk200kHybridV2(cjk100);
    assert.ok(est100 >= 70 && est100 <= 88, `Expected ~78 tokens for 100 CJK chars, got ${est100}`);

    const txtPath = path.join(tmpDir, "note.txt");
    const pngPath = path.join(tmpDir, "pic.png");
    fs.writeFileSync(txtPath, "hello world code", "utf8");
    fs.writeFileSync(pngPath, Buffer.alloc(4096, 1));

    const tel = computeRunTelemetry({
      bootId: "boot-test-1",
      state: {
        job_id: "war_gemini_tel1",
        provider: "gemini",
        mode: "search",
        thinking: "high",
        status: "completed",
        search_quota_warning: true,
        extraction_mode: "clipboard_hook",
        files: [txtPath, pngPath],
        created_at: "2026-12-09T03:00:00.000Z",
        completed_at: "2026-12-09T03:00:25.000Z",
      },
      prompt: "请总结附件",
      markdown: "| Col1 | Col2 |\n| --- | --- |\n| A | B |",
      events: [
        { ts: "2026-12-09T03:00:04.000Z", type: "UPLOAD_READY", file_count: 2, files: ["note.txt", "pic.png"] },
        { ts: "2026-12-09T03:00:06.000Z", type: "PROMPT_SUBMITTED" },
        { ts: "2026-12-09T03:00:10.000Z", type: "TEXT_DELTA", delta: "| Col1" },
        { ts: "2026-12-09T03:00:22.000Z", type: "STABILITY_GATE_PASSED" },
        { ts: "2026-12-09T03:00:24.000Z", type: "RICH_RENDER_CAPTURED", file: "turn-render.png", rich_visual_count: 1, detected_visuals: ["svg"] },
      ],
      citations: [{ url: "https://example.com", title: "Example", domain: "example.com" }],
      debugImages: ["turn-render.png"],
    });

    assert.equal(tel.status, "degraded");
    assert.ok(tel.alerts.includes("SEARCH_QUOTA_ZERO"));
    assert.ok(tel.alerts.includes("OPAQUE_THINKING"));
    assert.ok(tel.alerts.includes("BINARY_ATTACHMENT_UNPARSED"));
    assert.equal(tel.io_exact.thinking_chars, null);
    assert.equal(tel.tokens_est.thinking_est, null);
    assert.equal(tel.tokens_est.is_estimated, true);
    assert.ok(tel.tokens_est.exclusions.includes("binary_attachments"));
    assert.ok(tel.tokens_est.exclusions.includes("opaque_thinking"));
    assert.equal(tel.io_exact.attachments.target_count, 2);
    assert.equal(tel.io_exact.attachments.parsed_text_chars, 16);
    assert.equal(tel.fidelity.has_gfm_table, true);
    assert.equal(tel.fidelity.recommend_rich_view, true);
    assert.equal(tel.timing_ms.ttft_first_answer_ms, 4000);
    assert.equal(tel.timing_ms.stream_ms, 12000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("telemetry-ledger.jsonl aggregation handles null/missing fields without NaN", () => {
  const stateDir = makeTempStateDir();
  try {
    appendTelemetryLedger(stateDir, {
      run_id: "war_gemini_l1",
      provider: "gemini",
      mode: "standard",
      status: "completed",
      io_exact: { prompt_chars: 10, prompt_bytes: 20, attachments: { target_count: 0, total_bytes: 0 }, answer_chars: 100, answer_bytes: 200, thinking_chars: null, citation_count: 0, exact_chars_per_sec: null },
      timing_ms: { ttft_first_answer_ms: null, stream_ms: null, total_ms: 5000 },
      tokens_est: { input_text_est: 8, thinking_est: null, output_est: 75, total_visible_est: 83, est_tokens_per_sec: null },
    });
    appendTelemetryLedger(stateDir, {
      run_id: "war_chatgpt_l2",
      provider: "chatgpt",
      mode: "search",
      status: "completed",
      io_exact: { prompt_chars: 20, prompt_bytes: 30, attachments: { target_count: 1, total_bytes: 1024 }, answer_chars: 300, answer_bytes: 500, thinking_chars: null, citation_count: 3, exact_chars_per_sec: 30 },
      timing_ms: { ttft_first_answer_ms: 2000, stream_ms: 10000, total_ms: 15000 },
      tokens_est: { input_text_est: 15, thinking_est: null, output_est: 220, total_visible_est: 235, est_tokens_per_sec: 22 },
    });

    const summary = summarizeTelemetryLedger(stateDir);
    assert.equal(summary.all_time.runs, 2);
    assert.equal(summary.all_time.tokens_est.total_visible_est, 318);
    assert.equal(summary.all_time.timing_avg_ms.ttft_ms, 2000); // null skipped from denominator!
    assert.equal(summary.all_time.timing_avg_ms.total_ms, 10000);
    assert.equal(summary.all_time.speed_avg.exact_chars_per_sec, 30);
    assert.equal(Number.isNaN(summary.all_time.timing_avg_ms.ttft_ms), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server /embed/card mints scoped embed_token with frame-ancestors while / keeps X-Frame-Options DENY", async () => {
  const stateDir = makeTempStateDir();
  const srv = await startTestServer(stateDir);
  try {
    const job1 = "war_gemini_embed_ok";
    const job2 = "war_chatgpt_embed_other";
    for (const id of [job1, job2]) {
      const p = getJobPaths(stateDir, id);
      fs.mkdirSync(p.debugDir, { recursive: true });
      fs.writeFileSync(p.promptPath, "hello", "utf8");
      fs.writeFileSync(p.markdownPath, "world", "utf8");
      writeJobState(stateDir, id, {
        job_id: id,
        provider: id.includes("chatgpt") ? "chatgpt" : "gemini",
        mode: "standard",
        status: "completed",
        phase: "completed",
        created_at: new Date().toISOString(),
        completed_at: new Date().toISOString(),
      });
    }

    const embedRes = await rawHttpRequest({
      port: srv.port,
      reqPath: `/embed/card?jobs=${job1}`,
      headers: { Host: srv.hostHeader },
    });
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers["x-frame-options"], undefined);
    assert.match(String(embedRes.headers["content-security-policy"]), /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\*/);
    const tokenMatch = embedRes.body.match(/<meta name="x-embed-token" content="([^"]+)"/);
    assert.ok(tokenMatch && tokenMatch[1]);
    const embedToken = tokenMatch[1];

    // Scoped embed_token allows SSE stream for job1 without war_sid cookie
    const okStream = await rawHttpRequest({
      port: srv.port,
      reqPath: `/api/jobs/${job1}/stream?embed_token=${embedToken}`,
      headers: { Host: srv.hostHeader, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(okStream.status, 200);
    assert.match(okStream.body, /event: done/);

    // Scoped embed_token MUST reject SSE stream for unscoped job2
    const deniedStream = await rawHttpRequest({
      port: srv.port,
      reqPath: `/api/jobs/${job2}/stream?embed_token=${embedToken}`,
      headers: { Host: srv.hostHeader, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(deniedStream.status, 401);

    // /api/stats/summary returns boot_id + today/all_time
    const statsRes = await rawHttpRequest({
      port: srv.port,
      reqPath: "/api/stats/summary",
      headers: { Host: srv.hostHeader },
    });
    assert.equal(statsRes.status, 200);
    const statsJson = JSON.parse(statsRes.body);
    assert.equal(statsJson.ok, true);
    assert.ok(statsJson.boot_id);
    assert.ok(statsJson.today);
    assert.ok(statsJson.all_time);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("MCP App server speaks JSON-RPC 2.0, declares SEP-1865 ui:// resources & app-only tools, and serves zero-CDN HTML < 10 MiB", async (t) => {
  const { spawn } = await import("node:child_process");
  const stateDir = makeTempStateDir();
  const serverScript = path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugins",
    "web-ai-research",
    "scripts",
    "mcp-server.mjs"
  );
  if (!fs.existsSync(serverScript)) {
    fs.rmSync(stateDir, { recursive: true, force: true });
    t.skip("Optional local MCP App plugin is not installed in this environment");
    return;
  }

  const proc = spawn(process.execPath, [serverScript], {
    env: { ...process.env, WEB_AI_RESEARCH_STATE_DIR: stateDir },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let buf = "";
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (l.trim()) responses.push(JSON.parse(l));
    }
  });

  const rpc = (id, method, params = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  };

  try {
    rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    rpc(2, "tools/list", {});
    rpc(3, "resources/list", {});
    rpc(4, "resources/read", { uri: "ui://web-ai-research/subagent-card.html" });
    rpc(5, "resources/read", { uri: "ui://web-ai-research/cockpit.html" });
    rpc(6, "tools/call", { name: "open_web_ai_cockpit", arguments: {} });

    const deadline = Date.now() + 5000;
    while (responses.length < 6 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(responses.length, 6, `Expected 6 JSON-RPC responses, got ${responses.length}`);

    const byId = new Map(responses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, "web-ai-research");

    const tools = byId.get(2).result.tools;
    const dispatchTool = tools.find((t) => t.name === "web_ai_dispatch");
    const cockpitTool = tools.find((t) => t.name === "open_web_ai_cockpit");
    const syncTool = tools.find((t) => t.name === "sync_run_delta");
    assert.equal(dispatchTool._meta.ui.resourceUri, "ui://web-ai-research/subagent-card.html");
    assert.equal(cockpitTool._meta.ui.resourceUri, "ui://web-ai-research/cockpit.html");
    assert.equal(cockpitTool._meta["com.google.antigravity/ui"].entrypoints.length, 2);
    assert.deepEqual(syncTool._meta.ui.visibility, ["app"]);

    const resList = byId.get(3).result.resources;
    assert.equal(resList.length, 2);
    assert.equal(resList[0].mimeType, "text/html;profile=mcp-app");

    for (const rid of [4, 5]) {
      const content = byId.get(rid).result.contents[0];
      assert.equal(content.mimeType, "text/html;profile=mcp-app");
      assert.ok(content.text.length > 5000 && content.text.length < 10 * 1024 * 1024);
      assert.doesNotMatch(content.text, /<script[^>]+src=["']https?:\/\//i);
      assert.doesNotMatch(content.text, /<link[^>]+href=["']https?:\/\//i);
    }

    const callRes = byId.get(6).result;
    assert.equal(callRes.structuredContent.kind, "cockpit_overview");
    assert.ok(callRes.structuredContent.boot_id);
  } finally {
    proc.kill("SIGTERM");
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
