import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ensureStateDirs, getJobPaths, writeJobState } from "../src/lock-store.mjs";
import {
  extractConversationId,
  buildSessionSummary,
  listSessions,
  getSession,
  upsertSessionFromJob,
  deleteSession,
  resolveTargetSession,
} from "../src/sessions/index.mjs";
import {
  sanitizeArtifactFilename,
  ensureSafeDownloadPath,
  finalizeDownloadedFile,
  listJobDownloads,
} from "../src/artifacts/index.mjs";
import { DEEPSEEK_ADAPTER, normalizeDeepSeekMode } from "../src/adapters/deepseek.mjs";
import { getAdapter } from "../src/adapters/index.mjs";
import { computeEstimatedCostSaved, summarizeTelemetryLedger } from "../src/telemetry.mjs";
import { createWebServer } from "../src/web-server.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, "..");
const MCP_PATH = path.join(SKILL_ROOT, "bin", "mcp.mjs");

function makeTempStateDir(prefix = "war-v22-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ensureStateDirs(dir);
  return dir;
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

test("extractConversationId parses gemini, chatgpt, deepseek URLs and buildSessionSummary is deterministic", () => {
  assert.equal(
    extractConversationId("gemini", "https://gemini.google.com/app/5a2b72f90ced88e9"),
    "5a2b72f90ced88e9"
  );
  assert.equal(
    extractConversationId("chatgpt", "https://chatgpt.com/c/6b184e5e-65ac-83e8-91a2-22a6effe9745"),
    "6b184e5e-65ac-83e8-91a2-22a6effe9745"
  );
  assert.equal(
    extractConversationId("deepseek", "https://chat.deepseek.com/a/chat/s/11223344-5566-7788-99aa-bbccddeeff00"),
    "11223344-5566-7788-99aa-bbccddeeff00"
  );
  assert.equal(extractConversationId("deepseek", "https://chat.deepseek.com/"), null);

  const s1 = buildSessionSummary(
    "分析 Kubernetes HPA 自动扩缩容策略与 Pod 冷却窗口配置最佳实践",
    "Kubernetes HPA 通过 metrics-server 采集 CPU/内存指标，并支持 behavior.scaleDown.stabilizationWindowSeconds 防止抖动。"
  );
  const s2 = buildSessionSummary(
    "分析 Kubernetes HPA 自动扩缩容策略与 Pod 冷却窗口配置最佳实践",
    "Kubernetes HPA 通过 metrics-server 采集 CPU/内存指标，并支持 behavior.scaleDown.stabilizationWindowSeconds 防止抖动。"
  );
  assert.deepEqual(s1, s2);
  assert.ok(s1.title.length > 0 && s1.title.length <= 60);
  assert.ok(s1.summary.length > 0 && s1.summary.length <= 180);
  assert.ok(Array.isArray(s1.keywords) && s1.keywords.length > 0);
});

test("sessions store atomic upsert/list/get/delete + 4-tier resolveTargetSession routing and mismatch errors", () => {
  const stateDir = makeTempStateDir();
  try {
    const dsSess = upsertSessionFromJob(stateDir, {
      job_id: "war_deepseek_1",
      provider: "deepseek",
      conversation_url: "https://chat.deepseek.com/a/chat/s/ds-conv-1001",
      topic: "k8s-hpa",
      prompt: "Kubernetes HPA 自动扩缩容和 stabilizationWindowSeconds 配置方案",
      markdown: "HPA 冷却窗口通过 behavior.scaleDown 控制缩容抖动。",
    });
    assert.ok(dsSess.session_id);
    assert.equal(dsSess.conversation_id, "ds-conv-1001");
    assert.equal(dsSess.turn_count, 1);

    // Upsert same conversation increments turn_count
    const dsSess2 = upsertSessionFromJob(stateDir, {
      job_id: "war_deepseek_2",
      provider: "deepseek",
      conversation_url: "https://chat.deepseek.com/a/chat/s/ds-conv-1001",
      topic: "k8s-hpa",
      prompt: "补充一个 YAML 示例",
      markdown: "```yaml\nkind: HorizontalPodAutoscaler\n```",
    });
    assert.equal(dsSess2.session_id, dsSess.session_id);
    assert.equal(dsSess2.turn_count, 2);

    const gemSess = upsertSessionFromJob(stateDir, {
      job_id: "war_gemini_1",
      provider: "gemini",
      conversation_url: "https://gemini.google.com/app/gem999",
      topic: "rust-async",
      prompt: "Rust Tokio async runtime work-stealing scheduler internals",
      markdown: "Tokio uses a multi-threaded work-stealing runtime.",
    });

    assert.equal(listSessions(stateDir).length, 2);
    assert.equal(listSessions(stateDir, { provider: "deepseek" }).length, 1);
    assert.equal(getSession(stateDir, "war_deepseek_2").session_id, dsSess.session_id);

    // 1. Explicit session resume
    const rExplicit = resolveTargetSession(stateDir, {
      provider: "deepseek",
      session: dsSess.session_id,
      prompt: "继续",
    });
    assert.equal(rExplicit.action, "resume");
    assert.equal(rExplicit.session.session_id, dsSess.session_id);

    // Missing session -> SESSION_NOT_FOUND (exit 2)
    assert.throws(
      () => resolveTargetSession(stateDir, { provider: "deepseek", session: "sess_does_not_exist", prompt: "hi" }),
      (err) => err.code === "SESSION_NOT_FOUND" && err.exitCode === 2
    );

    // Provider mismatch -> SESSION_PROVIDER_MISMATCH (exit 2)
    assert.throws(
      () => resolveTargetSession(stateDir, { provider: "chatgpt", session: gemSess.session_id, prompt: "hi" }),
      (err) => err.code === "SESSION_PROVIDER_MISMATCH" && err.exitCode === 2
    );

    // 2. --continue-last
    const rCont = resolveTargetSession(stateDir, {
      provider: "deepseek",
      continueLast: true,
      prompt: "下一问",
    });
    assert.equal(rCont.action, "resume");
    assert.equal(rCont.session.session_id, dsSess.session_id);

    // 3. --topic exact match vs new topic
    const rTopicHit = resolveTargetSession(stateDir, {
      provider: "deepseek",
      topic: "k8s-hpa",
      prompt: "再看下指标",
    });
    assert.equal(rTopicHit.action, "resume");
    assert.equal(rTopicHit.session.session_id, dsSess.session_id);

    const rTopicNew = resolveTargetSession(stateDir, {
      provider: "deepseek",
      topic: "brand-new-topic",
      prompt: "新主题",
    });
    assert.equal(rTopicNew.action, "new");

    // 4. --route auto: high-overlap resumes, unrelated creates new
    const rAutoHit = resolveTargetSession(stateDir, {
      provider: "deepseek",
      route: "auto",
      prompt: "Kubernetes HPA stabilizationWindowSeconds 自动扩缩容抖动排查",
    });
    assert.equal(rAutoHit.action, "resume");
    assert.equal(rAutoHit.reason, "auto_route");
    assert.equal(rAutoHit.session.session_id, dsSess.session_id);

    const rAutoMiss = resolveTargetSession(stateDir, {
      provider: "deepseek",
      route: "auto",
      prompt: "法式可颂烘焙黄油折叠温度与发酵时间配方",
    });
    assert.equal(rAutoMiss.action, "new");

    // Delete removes only local index
    const del = deleteSession(stateDir, dsSess.session_id);
    assert.equal(del.deleted, true);
    assert.equal(getSession(stateDir, dsSess.session_id), null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("artifacts downloads sanitizes filenames, handles -2 collisions, rejects traversal, and finalizes non-executable 0o644 + SHA-256", () => {
  const stateDir = makeTempStateDir();
  try {
    const jobDownloadsDir = path.join(stateDir, "jobs", "war_art_1", "downloads");

    assert.equal(sanitizeArtifactFilename("../../etc/passwd?token=1"), "passwd");
    assert.equal(sanitizeArtifactFilename(".hidden-secret.env"), "hidden-secret.env");
    assert.equal(sanitizeArtifactFilename("..."), "artifact.bin");

    const p1 = ensureSafeDownloadPath(jobDownloadsDir, "../../report.csv");
    assert.equal(p1.filename, "report.csv");
    assert.ok(p1.path.startsWith(fs.realpathSync(jobDownloadsDir) + path.sep));
    fs.writeFileSync(p1.path, "name,score\ndeepseek,99\n", { mode: 0o755 });

    // Collision -> report-2.csv
    const p2 = ensureSafeDownloadPath(jobDownloadsDir, "report.csv");
    assert.equal(p2.filename, "report-2.csv");
    fs.writeFileSync(p2.path, "name,score\ngemini,98\n");

    const fin = finalizeDownloadedFile(p1.path, { source: "browser_download" });
    const expectedSha = crypto.createHash("sha256").update("name,score\ndeepseek,99\n").digest("hex");
    assert.equal(fin.sha256, expectedSha);
    assert.equal(fin.size_bytes, Buffer.byteLength("name,score\ndeepseek,99\n"));
    assert.equal(fin.kind, "data");
    // Must strip executable bits (0o644)
    const modeBits = fs.statSync(p1.path).mode & 0o777;
    assert.equal(modeBits & 0o111, 0, "downloaded artifact must never be executable");

    // Incomplete .crdownload file is excluded by listJobDownloads
    fs.writeFileSync(path.join(jobDownloadsDir, "partial.csv.crdownload"), "partial");
    const listed = listJobDownloads(jobDownloadsDir);
    assert.deepEqual(
      listed.map((x) => x.filename),
      ["report-2.csv", "report.csv"]
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("web-server sessions CRUD CSRF, safe download endpoint (200/403 traversal/403 symlink/404), and 3-way compare validation", async () => {
  const stateDir = makeTempStateDir();
  const outsideFile = path.join(os.tmpdir(), `war-escape-${Date.now()}.txt`);
  fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE", "utf8");

  const server = createWebServer({ stateDir, host: "127.0.0.1", port: 0 });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const hostHeader = `127.0.0.1:${port}`;
  const origin = `http://${hostHeader}`;
  const token = server.sessionToken;

  try {
    // Seed a session + job download + escaping symlink
    const sess = upsertSessionFromJob(stateDir, {
      job_id: "war_ds_srv_1",
      provider: "deepseek",
      conversation_url: "https://chat.deepseek.com/a/chat/s/srv-conv-1",
      topic: "srv-topic",
      prompt: "hello deepseek",
      markdown: "world",
    });

    const jobId = "war_chatgpt_dl_1";
    const paths = getJobPaths(stateDir, jobId);
    fs.mkdirSync(paths.downloadsDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "chatgpt",
      mode: "standard",
      status: "completed",
      created_at: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(paths.downloadsDir, "v22-demo.csv"), "name,score\ndeepseek,99\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(paths.downloadsDir, "escape.txt"));

    // GET /api/sessions
    const listRes = await rawHttpRequest({
      port,
      reqPath: "/api/sessions?provider=deepseek",
      headers: { Host: hostHeader },
    });
    assert.equal(listRes.status, 200);
    const listBody = JSON.parse(listRes.body);
    assert.equal(listBody.sessions.length, 1);
    assert.equal(listBody.sessions[0].session_id, sess.session_id);

    // DELETE /api/sessions/:id cross-origin -> 403
    const delEvil = await rawHttpRequest({
      port,
      method: "DELETE",
      reqPath: `/api/sessions/${sess.session_id}`,
      headers: {
        Host: hostHeader,
        Origin: "http://evil.com",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
      },
    });
    assert.equal(delEvil.status, 403);

    // DELETE /api/sessions/:id valid CSRF -> 200
    const delOk = await rawHttpRequest({
      port,
      method: "DELETE",
      reqPath: `/api/sessions/${sess.session_id}`,
      headers: {
        Host: hostHeader,
        Origin: origin,
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
      },
    });
    assert.equal(delOk.status, 200);
    assert.equal(getSession(stateDir, sess.session_id), null);

    // GET /api/jobs/:id/downloads/:filename -> 200 attachment
    const dlOk = await rawHttpRequest({
      port,
      reqPath: `/api/jobs/${jobId}/downloads/v22-demo.csv`,
      headers: { Host: hostHeader },
    });
    assert.equal(dlOk.status, 200);
    assert.match(String(dlOk.headers["content-disposition"] || ""), /attachment/i);
    assert.equal(dlOk.body, "name,score\ndeepseek,99\n");

    // Traversal attempt -> 403 or 400
    const dlTrav = await rawHttpRequest({
      port,
      reqPath: `/api/jobs/${jobId}/downloads/..%2Fstate.json`,
      headers: { Host: hostHeader },
    });
    assert.ok(dlTrav.status === 403 || dlTrav.status === 400, `expected 403/400 on traversal, got ${dlTrav.status}`);

    // Symlink escape -> 403
    const dlSymlink = await rawHttpRequest({
      port,
      reqPath: `/api/jobs/${jobId}/downloads/escape.txt`,
      headers: { Host: hostHeader },
    });
    assert.equal(dlSymlink.status, 403);

    // Missing file -> 404
    const dlMissing = await rawHttpRequest({
      port,
      reqPath: `/api/jobs/${jobId}/downloads/nonexistent.csv`,
      headers: { Host: hostHeader },
    });
    assert.equal(dlMissing.status, 404);

    // POST /api/compare rejects invalid provider (400) and empty prompt (400) cleanly
    const cmpBad = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/compare",
      headers: {
        Host: hostHeader,
        Origin: origin,
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "compare test", providers: ["gemini", "chatgpt", "unknown_ai"] }),
    });
    assert.equal(cmpBad.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
    try { fs.unlinkSync(outsideFile); } catch {}
  }
});

test("DeepSeek USD pricing, DEEPSEEK_ADAPTER contract, and bin/mcp.mjs web_ai_sessions pure JSON-RPC stdout", async () => {
  // DeepSeek R1 ($0.55/$2.19) and V3 ($0.28/$1.10)
  const r1 = computeEstimatedCostSaved({
    provider: "deepseek",
    modelLabel: "DeepSeek Reasoner (深度思考)",
    inputTokensEst: 1_000_000,
    outputTokensEst: 1_000_000,
    thinkingTokensEst: 0,
  });
  assert.equal(r1.pricing_model, "deepseek-r1");
  assert.equal(r1.input_usd, 0.55);
  assert.equal(r1.output_usd, 2.19);
  assert.equal(r1.usd, 2.74);

  const v3 = computeEstimatedCostSaved({
    provider: "deepseek",
    modelLabel: "deepseek-v3",
    inputTokensEst: 1_000_000,
    outputTokensEst: 1_000_000,
  });
  assert.equal(v3.pricing_model, "deepseek-v3");
  assert.equal(v3.input_usd, 0.28);
  assert.equal(v3.output_usd, 1.1);
  assert.equal(v3.usd, 1.38);

  // Adapter contract
  assert.equal(getAdapter("deepseek"), DEEPSEEK_ADAPTER);
  assert.equal(DEEPSEEK_ADAPTER.provider, "deepseek");
  assert.deepEqual(DEEPSEEK_ADAPTER.supportedModes, ["standard", "search"]);
  assert.equal(DEEPSEEK_ADAPTER.supportsThinkingToggle, true);
  assert.equal(normalizeDeepSeekMode({ search: true }), "search");
  assert.equal(normalizeDeepSeekMode({}), "standard");

  // Ledger rollup by_provider.deepseek + MCP web_ai_sessions pure JSON-RPC stdout
  const stateDir = makeTempStateDir();
  try {
    upsertSessionFromJob(stateDir, {
      job_id: "war_ds_mcp_1",
      provider: "deepseek",
      conversation_url: "https://chat.deepseek.com/a/chat/s/mcp-sess-1",
      topic: "mcp-topic",
      prompt: "DeepSeek MCP session check",
      markdown: "Verified.",
    });
    fs.writeFileSync(
      path.join(stateDir, "telemetry-ledger.jsonl"),
      JSON.stringify({
        ts: new Date().toISOString(),
        run_id: "war_ds_mcp_1",
        provider: "deepseek",
        model: "deepseek-r1",
        status: "completed",
        input_text_est: 1_000_000,
        output_est: 1_000_000,
        thinking_est: 0,
        total_visible_est: 2_000_000,
      }) + "\n",
      "utf8"
    );
    const sum = summarizeTelemetryLedger(stateDir);
    assert.equal(sum.all_time.by_provider.deepseek.saved_usd_est, 2.74);

    const mcpOut = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [MCP_PATH], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          WEB_AI_SUBAGENT_STATE_DIR: stateDir,
          WEB_AI_RESEARCH_STATE_DIR: stateDir,
        },
      });
      let stdout = "";
      cp.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      cp.on("error", reject);

      const reqs = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "2.2.0" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "web_ai_sessions", arguments: { provider: "deepseek" } } },
      ];
      for (const r of reqs) cp.stdin.write(`${JSON.stringify(r)}\n`);

      const timer = setTimeout(() => cp.kill("SIGTERM"), 4000);
      const check = setInterval(() => {
        const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        if (lines.length >= 3) {
          clearInterval(check);
          clearTimeout(timer);
          cp.stdin.end();
          setTimeout(() => cp.kill("SIGTERM"), 100);
        }
      }, 50);

      cp.on("close", () => {
        clearInterval(check);
        clearTimeout(timer);
        resolve(stdout);
      });
    });

    const lines = mcpOut.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.ok(lines.length >= 3, `expected >=3 JSON-RPC responses on stdout, got: ${mcpOut}`);
    const msgs = lines.map((line) => {
      const obj = JSON.parse(line);
      assert.equal(obj.jsonrpc, "2.0");
      return obj;
    });
    const toolsMsg = msgs.find((m) => m.id === 2);
    assert.ok(toolsMsg.result.tools.some((t) => t.name === "web_ai_sessions"));
    const sessMsg = msgs.find((m) => m.id === 3);
    assert.ok(sessMsg && sessMsg.result && !sessMsg.error);
    assert.match(JSON.stringify(sessMsg.result), /mcp-sess-1/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
