import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ensureStateDirs, getCircuitBreaker } from "../src/lock-store.mjs";
import {
  getEffectiveSafetyState,
  setSafetyMode,
  preflightSafetyCheck,
  commitSafetyReservation,
  SAFETY_ERROR_CODES,
} from "../src/safety/index.mjs";
import { resolveStateDir, writeExternalStateAnchor } from "../src/config/paths.mjs";
import {
  computeEstimatedCostSaved,
  summarizeTelemetryLedger,
} from "../src/telemetry.mjs";
import { createWebServer } from "../src/web-server.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(SKILL_ROOT, "bin", "cli.mjs");
const MCP_PATH = path.join(SKILL_ROOT, "bin", "mcp.mjs");

function makeTempStateDir(prefix = "war-safety-test-") {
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

test("Safety red-team: 5 concurrent processes racing same provider slot -> 1 wins, 4 exit 2, 0 circuit-breaker increment", async () => {
  const stateDir = makeTempStateDir();
  try {
    const safetyModUrl = `file://${path.join(SKILL_ROOT, "src", "safety", "index.mjs")}`;
    const workerCode = `
      import { preflightSafetyCheck } from ${JSON.stringify(safetyModUrl)};
      const stateDir = process.argv[1];
      const idx = process.argv[2];
      try {
        const res = preflightSafetyCheck(stateDir, {
          provider: "gemini",
          requestedSafety: "safe",
          jobId: "race_" + idx,
        });
        process.stdout.write(JSON.stringify({ ok: true, id: res.reservationId }) + "\\n");
        // Keep process alive briefly so pending entry is live while peers race
        await new Promise((r) => setTimeout(r, 1200));
        process.exit(0);
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, code: err.code, exitCode: err.exitCode }) + "\\n");
        process.exit(err.exitCode || 2);
      }
    `;

    const children = Array.from({ length: 5 }, (_, i) => {
      return new Promise((resolve) => {
        const cp = spawn(process.execPath, ["--input-type=module", "-e", workerCode, stateDir, String(i)], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        cp.stdout.on("data", (d) => { out += d.toString("utf8"); });
        cp.on("close", (code) => {
          let parsed = null;
          try { parsed = JSON.parse(out.trim()); } catch {}
          resolve({ code, parsed });
        });
      });
    });

    const results = await Promise.all(children);
    const winners = results.filter((r) => r.code === 0 && r.parsed?.ok === true);
    const losers = results.filter((r) => r.code === 2 && r.parsed?.code === SAFETY_ERROR_CODES.COOLDOWN_ACTIVE);
    assert.equal(winners.length, 1, `expected strictly 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(losers.length, 4, `expected strictly 4 exit-2 COOLDOWN_ACTIVE losers, got ${JSON.stringify(results)}`);
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Safety unified atomic ledger: 15 commits in turbo -> switch to safe (12/h) -> blocked by QUOTA_EXCEEDED (exit 2)", () => {
  const stateDir = makeTempStateDir();
  try {
    const baseMs = Date.now();
    setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true, nowMs: baseMs });

    for (let i = 0; i < 15; i += 1) {
      const ts = baseMs + i * 1000;
      const pre = preflightSafetyCheck(stateDir, {
        provider: "gemini",
        jobId: `turbo_job_${i}`,
        nowMs: ts,
      });
      assert.equal(pre.mode, "turbo");
      commitSafetyReservation(stateDir, "gemini", pre.reservationId, { nowMs: ts });
    }

    // Switch back to SAFE and jump past 45s cooldown so hourly quota (12/h) is tested cleanly
    setSafetyMode(stateDir, { mode: "safe", nowMs: baseMs + 120_000 });
    assert.throws(
      () => preflightSafetyCheck(stateDir, { provider: "gemini", jobId: "safe_after_turbo", nowMs: baseMs + 120_000 }),
      (err) => err.code === SAFETY_ERROR_CODES.QUOTA_EXCEEDED && err.exitCode === 2
    );
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI --safety turbo without --accept-risk exits immediately with code 2 (TURBO_RISK_ACK_REQUIRED)", () => {
  const stateDir = makeTempStateDir();
  try {
    const res = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "submit",
        "--provider",
        "gemini",
        "--safety",
        "turbo",
        "--prompt",
        "no risk ack",
        "--state-dir",
        stateDir,
        "--json",
      ],
      { encoding: "utf8", env: { ...process.env, WEB_AI_RESEARCH_SKIP_ALERT: "1" } }
    );
    assert.equal(res.status, 2);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED);
    assert.equal(getCircuitBreaker(stateDir, "gemini").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Hard invariant in turbo mode: symlink pointing to .ssh/id_rsa is still blocked with exit 2", () => {
  const stateDir = makeTempStateDir();
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "war-symlink-test-"));
  try {
    setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true });

    // Create a fake .ssh/id_rsa (and also test real ~/.ssh/id_rsa if present)
    const sshDir = path.join(tmpWork, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const fakeKey = path.join(sshDir, "id_rsa");
    fs.writeFileSync(fakeKey, "-----BEGIN OPENSSH PRIVATE KEY-----\n", "utf8");

    const benignSymlink = path.join(tmpWork, "innocent-notes.txt");
    fs.symlinkSync(fakeKey, benignSymlink);

    assert.throws(
      () =>
        preflightSafetyCheck(stateDir, {
          provider: "gemini",
          requestedSafety: "turbo",
          acceptRisk: true,
          files: [benignSymlink],
        }),
      (err) => err.code === SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED && err.exitCode === 2
    );

    const realSshKey = path.join(os.homedir(), ".ssh", "id_rsa");
    if (fs.existsSync(realSshKey)) {
      const realLink = path.join(tmpWork, "real-key-link.txt");
      fs.symlinkSync(realSshKey, realLink);
      assert.throws(
        () =>
          preflightSafetyCheck(stateDir, {
            provider: "gemini",
            requestedSafety: "turbo",
            acceptRisk: true,
            files: [realLink],
          }),
        (err) => err.code === SAFETY_ERROR_CODES.PATH_SANDBOX_BLOCKED && err.exitCode === 2
      );
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
});

test("Turbo lease TTL auto-expires back to safe mode cleanly", () => {
  const stateDir = makeTempStateDir();
  try {
    const t0 = 1_750_000_000_000;
    const active = setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true, ttlMs: 5_000, nowMs: t0 });
    assert.equal(active.mode, "turbo");
    assert.equal(active.turbo_remaining_ms, 5_000);

    // Before expiry -> still turbo
    const mid = getEffectiveSafetyState(stateDir, { nowMs: t0 + 2_500 });
    assert.equal(mid.mode, "turbo");
    assert.equal(mid.turbo_remaining_ms, 2_500);

    // At/after expiry -> auto-reverts to safe
    const expired = getEffectiveSafetyState(stateDir, { nowMs: t0 + 5_001 });
    assert.equal(expired.mode, "safe");
    assert.equal(expired.auto_reverted, true);
    assert.equal(expired.turbo_remaining_ms, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Unmounted external state anchor fails closed with STATE_VOLUME_UNMOUNTED (exit 2)", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "war-fake-home-"));
  const origEnv = {
    WEB_AI_HOME: process.env.WEB_AI_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    WEB_AI_SUBAGENT_STATE_DIR: process.env.WEB_AI_SUBAGENT_STATE_DIR,
    WEB_AI_RESEARCH_STATE_DIR: process.env.WEB_AI_RESEARCH_STATE_DIR,
  };
  try {
    process.env.WEB_AI_HOME = fakeHome;
    delete process.env.XDG_STATE_HOME;
    delete process.env.WEB_AI_SUBAGENT_STATE_DIR;
    delete process.env.WEB_AI_RESEARCH_STATE_DIR;

    writeExternalStateAnchor("/Volumes/__nonexistent_test_vol__/x");
    assert.throws(
      () => resolveStateDir(),
      (err) => err.code === SAFETY_ERROR_CODES.STATE_VOLUME_UNMOUNTED && err.exitCode === 2
    );
  } finally {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("API $ Saved telemetry computes exact USD math for Hydrogen/Neon/Carbon/ChatGPT and backfills legacy ledger rows", () => {
  const hydro = computeEstimatedCostSaved({
    provider: "gemini",
    modelLabel: "4 Hydrogen",
    inputTokensEst: 1_000_000,
    outputTokensEst: 1_000_000,
    thinkingTokensEst: 0,
  });
  assert.equal(hydro.pricing_model, "gemini-4-hydrogen");
  assert.equal(hydro.input_usd, 0.5);
  assert.equal(hydro.output_usd, 3.0);
  assert.equal(hydro.usd, 3.5);

  const neon = computeEstimatedCostSaved({
    provider: "gemini",
    modelLabel: "Gemini 4 Neon",
    inputTokensEst: 500_000,
    outputTokensEst: 250_000,
    thinkingTokensEst: 250_000,
  });
  assert.equal(neon.pricing_model, "gemini-4-neon");
  assert.equal(neon.input_usd, 1.0);
  assert.equal(neon.output_usd, 6.0);
  assert.equal(neon.usd, 7.0);

  const carbon = computeEstimatedCostSaved({
    provider: "gemini",
    modelLabel: "Carbon",
    inputTokensEst: 1_000_000,
    outputTokensEst: 1_000_000,
  });
  assert.equal(carbon.pricing_model, "gemini-4-carbon");
  assert.equal(carbon.usd, 17.5);

  const gpt = computeEstimatedCostSaved({
    provider: "chatgpt",
    modelLabel: "ChatGPT",
    inputTokensEst: 100_000,
    outputTokensEst: 50_000,
  });
  assert.equal(gpt.pricing_model, "chatgpt");
  assert.equal(gpt.input_usd, 0.8);
  assert.equal(gpt.output_usd, 2.0);
  assert.equal(gpt.usd, 2.8);

  // Legacy ledger row lacking saved_usd_est gets backfilled on the fly in summarizeTelemetryLedger
  const stateDir = makeTempStateDir();
  try {
    const ledgerPath = path.join(stateDir, "telemetry-ledger.jsonl");
    const todayIso = new Date().toISOString();
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({
          ts: todayIso,
          run_id: "legacy_row_1",
          provider: "gemini",
          model: "4 Neon",
          status: "completed",
          input_text_est: 100_000,
          output_est: 100_000,
          thinking_est: 0,
          total_visible_est: 200_000,
          // intentionally omit saved_usd_est to test backfill!
        }),
        JSON.stringify({
          ts: todayIso,
          run_id: "modern_row_2",
          provider: "chatgpt",
          model: "ChatGPT",
          status: "completed",
          input_text_est: 100_000,
          output_est: 50_000,
          thinking_est: 0,
          total_visible_est: 150_000,
          saved_usd_est: 2.8,
          pricing_model: "chatgpt",
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const summary = summarizeTelemetryLedger(stateDir);
    // legacy_row_1 Neon: 0.2 + 1.2 = 1.4; modern_row_2 ChatGPT: 2.8; total = 4.2
    assert.equal(summary.today.saved_usd_est, 4.2);
    assert.equal(summary.all_time.saved_usd_est, 4.2);
    assert.equal(summary.all_time.by_provider.gemini.saved_usd_est, 1.4);
    assert.equal(summary.all_time.by_provider.chatgpt.saved_usd_est, 2.8);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("summarizeTelemetryLedger outputs backward-compatible last_7d and 24-bucket hourly_24h telemetry", () => {
  const stateDir = makeTempStateDir();
  try {
    const ledgerPath = path.join(stateDir, "telemetry-ledger.jsonl");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const twoHoursAgoIso = new Date(nowMs - 2 * 3_600_000).toISOString();
    const threeDaysAgoIso = new Date(nowMs - 3 * 24 * 3_600_000).toISOString();
    const tenDaysAgoIso = new Date(nowMs - 10 * 24 * 3_600_000).toISOString();

    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({
          ts: nowIso,
          run_id: "h24_gem_now",
          provider: "gemini",
          model: "4 Neon",
          status: "completed",
          input_text_est: 100_000,
          output_est: 50_000,
          thinking_est: 0,
          total_visible_est: 150_000,
        }),
        JSON.stringify({
          ts: twoHoursAgoIso,
          run_id: "h24_gpt_2h",
          provider: "chatgpt",
          model: "ChatGPT",
          status: "completed",
          input_text_est: 50_000,
          output_est: 25_000,
          thinking_est: 0,
          total_visible_est: 75_000,
        }),
        JSON.stringify({
          ts: twoHoursAgoIso,
          run_id: "h24_ds_2h",
          provider: "deepseek",
          model: "deepseek-r1",
          status: "completed",
          input_text_est: 40_000,
          output_est: 10_000,
          thinking_est: 0,
          total_visible_est: 50_000,
        }),
        JSON.stringify({
          ts: threeDaysAgoIso,
          run_id: "w7d_gem_3d",
          provider: "gemini",
          model: "4 Hydrogen",
          status: "completed",
          input_text_est: 20_000,
          output_est: 10_000,
          thinking_est: 0,
          total_visible_est: 30_000,
        }),
        JSON.stringify({
          ts: tenDaysAgoIso,
          run_id: "old_gpt_10d",
          provider: "chatgpt",
          model: "ChatGPT",
          status: "completed",
          input_text_est: 10_000,
          output_est: 10_000,
          thinking_est: 0,
          total_visible_est: 20_000,
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const summary = summarizeTelemetryLedger(stateDir);

    // last_7d shares exact structure with today / all_time and excludes 10d-old row
    assert.deepEqual(Object.keys(summary.last_7d).sort(), Object.keys(summary.all_time).sort());
    assert.equal(summary.last_7d.runs, 4);
    assert.equal(summary.all_time.runs, 5);
    assert.ok(summary.last_7d.cost_breakdown && typeof summary.last_7d.cost_breakdown.text_output_usd === "number");
    assert.ok(summary.last_7d.tokens_est && summary.last_7d.tokens_est.total_visible_est === 305_000);
    assert.ok(summary.last_7d.io_exact && typeof summary.last_7d.io_exact.prompt_chars === "number");
    assert.equal(summary.last_7d.by_provider.gemini.runs, 2);
    assert.equal(summary.last_7d.by_provider.chatgpt.runs, 1);
    assert.equal(summary.last_7d.by_provider.deepseek.runs, 1);

    // hourly_24h has exactly 24 HH:00 buckets with provider breakdown and excludes >24h rows
    assert.ok(Array.isArray(summary.hourly_24h));
    assert.equal(summary.hourly_24h.length, 24);
    for (const bucket of summary.hourly_24h) {
      assert.match(bucket.hour_label, /^\d{2}:00$/);
      assert.equal(typeof bucket.total_runs, "number");
      assert.equal(typeof bucket.total_tokens_est, "number");
      assert.equal(typeof bucket.saved_usd_est, "number");
      assert.ok(bucket.by_provider.gemini && bucket.by_provider.chatgpt && bucket.by_provider.deepseek);
    }

    const totalHourlyRuns = summary.hourly_24h.reduce((acc, b) => acc + b.total_runs, 0);
    const totalHourlyTokens = summary.hourly_24h.reduce((acc, b) => acc + b.total_tokens_est, 0);
    assert.equal(totalHourlyRuns, 3);
    assert.equal(totalHourlyTokens, 275_000);

    const curBucket = summary.hourly_24h[23];
    assert.equal(curBucket.total_runs, 1);
    assert.equal(curBucket.by_provider.gemini.runs, 1);
    assert.equal(curBucket.by_provider.gemini.tokens_est, 150_000);
    assert.ok(curBucket.saved_usd_est > 0);

    const twoHoursBucket = summary.hourly_24h[21];
    assert.equal(twoHoursBucket.total_runs, 2);
    assert.equal(twoHoursBucket.by_provider.chatgpt.runs, 1);
    assert.equal(twoHoursBucket.by_provider.deepseek.runs, 1);
    assert.equal(twoHoursBucket.total_tokens_est, 125_000);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test(":3858 POST /api/safety enforces CSRF, requires accept_risk, unlocks turbo with TTL, and reverts to safe", async () => {
  const stateDir = makeTempStateDir();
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
    // Cross-origin POST -> 403
    const evilRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/safety",
      headers: {
        Host: hostHeader,
        Origin: "http://evil.com",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "turbo", accept_risk: true }),
    });
    assert.equal(evilRes.status, 403);

    const validHeaders = {
      Host: hostHeader,
      Origin: origin,
      Cookie: `war_sid=${token}`,
      "X-Workbench-Token": token,
      "Content-Type": "application/json",
    };

    // Missing accept_risk -> 400
    const noAckRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/safety",
      headers: validHeaders,
      body: JSON.stringify({ mode: "turbo" }),
    });
    assert.equal(noAckRes.status, 400);
    assert.equal(JSON.parse(noAckRes.body).error.code, SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED);

    // Valid turbo -> 200 with turbo_lease_expires_at
    const turboRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/safety",
      headers: validHeaders,
      body: JSON.stringify({ mode: "turbo", accept_risk: true }),
    });
    assert.equal(turboRes.status, 200);
    const turboBody = JSON.parse(turboRes.body);
    assert.equal(turboBody.mode, "turbo");
    assert.ok(turboBody.turbo_lease_expires_at);
    assert.ok(turboBody.turbo_remaining_ms > 0);

    // Revert to safe -> 200
    const safeRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/safety",
      headers: validHeaders,
      body: JSON.stringify({ mode: "safe" }),
    });
    assert.equal(safeRes.status, 200);
    assert.equal(JSON.parse(safeRes.body).mode, "safe");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("bin/mcp.mjs emits strictly valid JSON-RPC 2.0 on stdout with zero non-JSON noise", async () => {
  const stateDir = makeTempStateDir();
  try {
    const result = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [MCP_PATH], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          WEB_AI_SUBAGENT_STATE_DIR: stateDir,
          WEB_AI_RESEARCH_STATE_DIR: stateDir,
        },
      });
      let stdout = "";
      let stderr = "";
      cp.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      cp.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      cp.on("error", reject);

      const reqs = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ];
      for (const r of reqs) {
        cp.stdin.write(`${JSON.stringify(r)}\n`);
      }

      const timer = setTimeout(() => {
        cp.kill("SIGTERM");
      }, 4000);

      const checkDone = setInterval(() => {
        const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        if (lines.length >= 2) {
          clearInterval(checkDone);
          clearTimeout(timer);
          cp.stdin.end();
          setTimeout(() => cp.kill("SIGTERM"), 100);
        }
      }, 50);

      cp.on("close", () => {
        clearInterval(checkDone);
        clearTimeout(timer);
        resolve({ stdout, stderr });
      });
    });

    const lines = result.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.ok(lines.length >= 2, `expected >=2 JSON-RPC responses on stdout, got: ${result.stdout}`);
    const parsed = lines.map((line) => {
      const obj = JSON.parse(line);
      assert.equal(obj.jsonrpc, "2.0");
      return obj;
    });
    const initResp = parsed.find((m) => m.id === 1);
    const toolsResp = parsed.find((m) => m.id === 2);
    assert.ok(initResp && initResp.result, "expected initialize result");
    assert.ok(toolsResp && Array.isArray(toolsResp.result?.tools) && toolsResp.result.tools.length > 0, "expected non-empty tools/list");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
