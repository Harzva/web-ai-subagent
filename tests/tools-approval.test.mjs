import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  ensureStateDirs,
  getJobPaths,
  writeJobState,
  readJobState,
  tryAcquireProviderLockSync,
  releaseProviderLock,
  getProviderLockPath,
  getCircuitBreaker,
  reapJobIfZombie,
} from "../src/lock-store.mjs";
import { setSafetyMode } from "../src/safety/index.mjs";
import { TOOL_CALL_SCHEMA, createToolRegistry } from "../src/tools/index.mjs";
import { createToolLoopState, evaluateHopOutput } from "../src/tools/loop.mjs";
import {
  buildPendingApprovalRecord,
  parkJobForApproval,
  resolveJobApproval,
} from "../src/tools/approvals.mjs";
import { createWebServer } from "../src/web-server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeMockWriteRegistry(wsRoot, onExecute) {
  const writeTool = {
    name: "custom_write_note",
    description: "Write a note file",
    risk: "write",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(args) {
      if (onExecute) onExecute(args);
      const target = path.join(wsRoot, args.path);
      fs.writeFileSync(target, args.content, "utf8");
      return { text: `Wrote ${args.path}` };
    },
  };
  return {
    enabled: true,
    mode: "all",
    wsRoot,
    tools: [writeTool],
    toolMap: new Map([[writeTool.name, writeTool]]),
    listToolSpecs: () => [{ name: writeTool.name, description: writeTool.description, risk: writeTool.risk, schema: writeTool.schema }],
    getTool: (name) => (name === writeTool.name ? writeTool : null),
    async executeToolCall(call) {
      const res = await writeTool.execute(call.args);
      return { ok: true, status: "ok", text: res.text, truncated: false, redactionsCount: 0, kinds: [] };
    },
  };
}

test("Gate 3: risk=write parks in WAITING_HUMAN even under turbo mode and immediately releases provider lock so Job B runs unblocked", async () => {
  const stateDir = makeTempDir("war-g3-park-state-");
  const ws = makeTempDir("war-g3-park-ws-");
  ensureStateDirs(stateDir);
  try {
    setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true });
    fs.writeFileSync(path.join(ws, "draft.txt"), "v1\n", "utf8");

    const jobA = "war_deepseek_jobA";
    fs.mkdirSync(getJobPaths(stateDir, jobA).jobDir, { recursive: true });
    writeJobState(stateDir, jobA, {
      job_id: jobA,
      provider: "deepseek",
      mode: "standard",
      status: "streaming",
      workspace: ws,
      created_at: new Date().toISOString(),
    });

    const lockA = tryAcquireProviderLockSync(stateDir, "deepseek", jobA);
    assert.equal(lockA.acquired, true);

    const executed = [];
    const registry = makeMockWriteRegistry(ws, (a) => executed.push(a));
    const loopState = createToolLoopState({ maxHops: 4 });

    const writeCallMd =
      "```web-ai-tool-call\n" +
      JSON.stringify({
        schema: TOOL_CALL_SCHEMA,
        hop_nonce: loopState.activeNonce,
        call_id: "call_w1",
        tool: "custom_write_note",
        args: { path: "draft.txt", content: "v2\n" },
      }) +
      "\n```";

    const decision = await evaluateHopOutput({
      markdown: writeCallMd,
      loopState,
      registry,
      stateDir,
      provider: "deepseek",
      safetyMode: "turbo",
      wsRoot: ws,
    });
    assert.equal(decision.action, "require_approval");
    assert.equal(executed.length, 0, "write tool MUST NOT execute before human approval even in turbo");

    // Park & immediately release lock (0s hold)
    parkJobForApproval(stateDir, jobA, decision.pendingApproval, {
      conversation_url: "https://chat.deepseek.com/a/chat/s/convA",
    });
    releaseProviderLock(stateDir, "deepseek", jobA);
    assert.equal(fs.existsSync(getProviderLockPath(stateDir, "deepseek")), false);

    // Concurrent Job B acquires the same provider lock immediately unblocked!
    const lockB = tryAcquireProviderLockSync(stateDir, "deepseek", "war_deepseek_jobB");
    assert.equal(lockB.acquired, true);
    lockB.release();

    assert.equal(readJobState(stateDir, jobA).status, "waiting_human");
    assert.equal(getCircuitBreaker(stateDir, "deepseek").state, "CLOSED");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Gate 3: resolveJobApproval handles approve (resumes), deny (denied_by_human), abort (0 cloud sends), TOCTOU hash mismatch, and 409 double-approve", async () => {
  const stateDir = makeTempDir("war-g3-cas-state-");
  const ws = makeTempDir("war-g3-cas-ws-");
  ensureStateDirs(stateDir);

  function setupParkedJob(jobId, callId, filename, initialContent) {
    fs.writeFileSync(path.join(ws, filename), initialContent, "utf8");
    fs.mkdirSync(getJobPaths(stateDir, jobId).jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "deepseek",
      mode: "standard",
      status: "streaming",
      workspace: ws,
      conversation_url: `https://chat.deepseek.com/a/chat/s/${jobId}`,
      created_at: new Date().toISOString(),
    });
    const pending = buildPendingApprovalRecord({
      call: {
        call_id: callId,
        tool: "custom_write_note",
        args: { path: filename, content: "approved-content\n" },
      },
      toolSpec: { risk: "write" },
      wsRoot: ws,
    });
    parkJobForApproval(stateDir, jobId, pending);
    return pending;
  }

  try {
    // 1. --yes (approve) -> executes tool, calls resumeRunner, and 2nd approve fails with 409 APPROVAL_CONFLICT
    setupParkedJob("war_ds_approve", "c_app", "a.txt", "orig-a\n");
    const resumedPrompts = [];
    const registry1 = makeMockWriteRegistry(ws);
    const appRes = await resolveJobApproval(stateDir, "war_ds_approve", "c_app", {
      decision: "approve",
      actor: "cli",
      registry: registry1,
      resumeRunner: async ({ envelope }) => {
        resumedPrompts.push(envelope.prompt);
        return { ok: true, status: "completed" };
      },
    });
    assert.equal(appRes.ok, true);
    assert.equal(appRes.decision, "approve");
    assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "approved-content\n");
    assert.equal(resumedPrompts.length, 1);

    // Double-approve -> 409 APPROVAL_CONFLICT
    await assert.rejects(
      () =>
        resolveJobApproval(stateDir, "war_ds_approve", "c_app", {
          decision: "approve",
          registry: registry1,
          resumeRunner: async () => ({ ok: true }),
        }),
      (err) => err.code === "APPROVAL_CONFLICT" && err.httpStatus === 409
    );

    // 2. --no (deny) -> does NOT execute tool, sends denied_by_human envelope to resumeRunner
    setupParkedJob("war_ds_deny", "c_den", "b.txt", "orig-b\n");
    const denyPrompts = [];
    const registry2 = makeMockWriteRegistry(ws);
    const denyRes = await resolveJobApproval(stateDir, "war_ds_deny", "c_den", {
      decision: "deny",
      actor: "cli",
      registry: registry2,
      resumeRunner: async ({ envelope }) => {
        denyPrompts.push(envelope.prompt);
        return { ok: true, status: "completed" };
      },
    });
    assert.equal(denyRes.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, "b.txt"), "utf8"), "orig-b\n");
    assert.equal(denyPrompts.length, 1);
    assert.match(denyPrompts[0], /denied_by_human/);

    // 3. --abort -> ABORTED_BY_HUMAN with ZERO cloud sends
    setupParkedJob("war_ds_abort", "c_abt", "c.txt", "orig-c\n");
    let abortCloudCalls = 0;
    const abortRes = await resolveJobApproval(stateDir, "war_ds_abort", "c_abt", {
      decision: "abort",
      actor: "cli",
      resumeRunner: async () => {
        abortCloudCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(abortRes.ok, true);
    assert.equal(abortCloudCalls, 0);
    assert.equal(readJobState(stateDir, "war_ds_abort").status, "aborted");

    // 4. TOCTOU file mutation -> TOCTOU_HASH_MISMATCH (409), tool NOT executed
    setupParkedJob("war_ds_toctou", "c_toc", "d.txt", "orig-d\n");
    fs.writeFileSync(path.join(ws, "d.txt"), "TAMPERED_BETWEEN_PARK_AND_APPROVE\n", "utf8");
    const toctouExecuted = [];
    const registry4 = makeMockWriteRegistry(ws, (a) => toctouExecuted.push(a));
    await assert.rejects(
      () =>
        resolveJobApproval(stateDir, "war_ds_toctou", "c_toc", {
          decision: "approve",
          registry: registry4,
          resumeRunner: async () => ({ ok: true }),
        }),
      (err) => err.code === "TOCTOU_HASH_MISMATCH" && err.exitCode === 2
    );
    assert.equal(toctouExecuted.length, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Gate 3: :3858 POST /api/jobs/:id/approvals/:callId enforces 403 CSRF/Origin/Host/Sec-Fetch-Site, 415 non-JSON, 200 valid, 409 double", async () => {
  const stateDir = makeTempDir("war-g3-http-state-");
  const ws = makeTempDir("war-g3-http-ws-");
  ensureStateDirs(stateDir);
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
    const jobId = "war_http_approval_1";
    const callId = "call_http_1";
    fs.writeFileSync(path.join(ws, "x.txt"), "orig\n", "utf8");
    fs.mkdirSync(getJobPaths(stateDir, jobId).jobDir, { recursive: true });
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "deepseek",
      mode: "standard",
      status: "streaming",
      workspace: ws,
      created_at: new Date().toISOString(),
    });
    const pending = buildPendingApprovalRecord({
      call: {
        call_id: callId,
        tool: "custom_write_note",
        args: { path: "x.txt", content: "new\n" },
      },
      toolSpec: { risk: "write" },
      wsRoot: ws,
    });
    parkJobForApproval(stateDir, jobId, pending);

    const reqPath = `/api/jobs/${jobId}/approvals/${callId}`;
    const validBody = JSON.stringify({ decision: "abort" });

    // Invalid Host -> 403
    const badHost = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: "evil.com",
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.equal(badHost.status, 403);

    // Invalid Origin -> 403
    const badOrigin = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: "http://evil.com",
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.equal(badOrigin.status, 403);

    // Non-same-origin Sec-Fetch-Site -> 403
    const badSfs = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: origin,
        "Sec-Fetch-Site": "cross-site",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.equal(badSfs.status, 403);

    // Missing CSRF token -> 401/403
    const noCsrf = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.ok(noCsrf.status === 401 || noCsrf.status === 403);

    // Non-JSON Content-Type -> 415
    const nonJson = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "X-WebAI-CSRF": token,
        "Content-Type": "text/plain",
      },
      body: validBody,
    });
    assert.equal(nonJson.status, 415);

    // Valid abort with X-WebAI-CSRF alias -> 200
    const okRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "X-WebAI-CSRF": token,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.equal(okRes.status, 200);
    assert.equal(JSON.parse(okRes.body).ok, true);

    // Double submit -> 409 Conflict
    const dblRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath,
      headers: {
        Host: hostHeader,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie: `war_sid=${token}`,
        "X-Workbench-Token": token,
        "Content-Type": "application/json",
      },
      body: validBody,
    });
    assert.equal(dblRes.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("reapJobIfZombie never reaps a parked waiting_human approval job as failed_worker_crashed", () => {
  const stateDir = makeTempDir("war-reap-waiting-");
  const ws = makeTempDir("war-reap-ws-");
  try {
    ensureStateDirs(stateDir);
    fs.writeFileSync(path.join(ws, "target.txt"), "initial\n", "utf8");
    const jobId = "war_gemini_reap_waiting_01";
    const { jobDir } = getJobPaths(stateDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const createdAt = new Date(Date.now() - 120_000).toISOString();
    writeJobState(stateDir, jobId, {
      job_id: jobId,
      provider: "gemini",
      mode: "standard",
      status: "running",
      phase: "streaming",
      worker_pid: null,
      created_at: createdAt,
      updated_at: createdAt,
      heartbeat_at: createdAt,
      tools: "all",
      workspace: ws,
    });

    const record = buildPendingApprovalRecord({
      call: { call_id: "c_wait", tool: "custom_write", args: { path: "target.txt" } },
      toolSpec: { risk: "write" },
      wsRoot: ws,
      preview: "write target.txt",
    });
    parkJobForApproval(stateDir, jobId, record);

    // Even 120s later with null/exited worker_pid, reapJobIfZombie must preserve waiting_human
    const afterReap = reapJobIfZombie(stateDir, jobId, { nowMs: Date.now() + 120_000 });
    assert.equal(afterReap.status, "waiting_human");
    assert.equal(afterReap.pending_approval?.call_id, "c_wait");
    assert.equal(readJobState(stateDir, jobId).status, "waiting_human");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
