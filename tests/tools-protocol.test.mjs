import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureStateDirs, readJobState, writeJobState, getJobPaths } from "../src/lock-store.mjs";
import { normalizeRunSpec, PreconditionError } from "../src/run-spec.mjs";
import { getRateUsageSnapshot } from "../src/safety/index.mjs";
import {
  TOOL_CALL_SCHEMA,
  generateHopNonce,
  parseToolCallFromMarkdown,
  createToolRegistry,
} from "../src/tools/index.mjs";
import {
  createToolLoopState,
  evaluateHopOutput,
  reserveIntraHopSlot,
  computeIntraHopDelayMs,
  DEFAULT_MAX_TOOL_HOPS,
} from "../src/tools/loop.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Gate 1: parses single web-ai-tool-call fence AND plain-fenced/bare JSON fallback; plain Markdown returns final", () => {
  const nonce = generateHopNonce();

  // 1. Standard fenced web-ai-tool-call block
  const fenced = [
    "Let me inspect the workspace first.",
    "```web-ai-tool-call",
    JSON.stringify({
      schema: TOOL_CALL_SCHEMA,
      hop_nonce: nonce,
      call_id: "c_01",
      tool: "fs_list",
      args: { path: "." },
    }),
    "```",
  ].join("\n");
  const r1 = parseToolCallFromMarkdown(fenced, { expectedNonce: nonce, seenCallIds: new Set() });
  assert.equal(r1.kind, "tool_call");
  assert.equal(r1.call.tool, "fs_list");
  assert.equal(r1.call.call_id, "c_01");

  // 2. Fallback plain ```json fence when vendor UI strips custom fence info string
  const plainFenced = [
    "```json",
    JSON.stringify({
      schema: TOOL_CALL_SCHEMA,
      hop_nonce: nonce,
      call_id: "c_02",
      tool: "fs_read",
      args: { path: "README.md" },
    }),
    "```",
  ].join("\n");
  const r2 = parseToolCallFromMarkdown(plainFenced, { expectedNonce: nonce, seenCallIds: new Set() });
  assert.equal(r2.kind, "tool_call");
  assert.equal(r2.call.tool, "fs_read");

  // 3. Plain Markdown without tool call -> final
  const plainMd = "## Final Summary\nEverything looks clean.\n```js\nconsole.log('ok');\n```";
  const r3 = parseToolCallFromMarkdown(plainMd, { expectedNonce: nonce, seenCallIds: new Set() });
  assert.equal(r3.kind, "final");
});

test("Gate 1: malformed JSON, stale nonce, duplicate call_id, and >1 blocks fail closed (1 repair hop -> 2nd error aborts)", async () => {
  const ws = makeTempDir("war-g1-ws-");
  const stateDir = makeTempDir("war-g1-state-");
  ensureStateDirs(stateDir);
  try {
    fs.writeFileSync(path.join(ws, "a.txt"), "hello\n", "utf8");
    const registry = createToolRegistry({ toolsMode: "readonly", workspace: ws });
    const nonce = generateHopNonce();

    // Direct parser checks
    const badJson = parseToolCallFromMarkdown("```web-ai-tool-call\n{broken json\n```", {
      expectedNonce: nonce,
      seenCallIds: new Set(),
    });
    assert.equal(badJson.kind, "protocol_error");

    const staleNonce = parseToolCallFromMarkdown(
      "```web-ai-tool-call\n" +
        JSON.stringify({ schema: TOOL_CALL_SCHEMA, hop_nonce: "0000000000000000", call_id: "c1", tool: "fs_list", args: {} }) +
        "\n```",
      { expectedNonce: nonce, seenCallIds: new Set() }
    );
    assert.equal(staleNonce.kind, "protocol_error");

    const dupId = parseToolCallFromMarkdown(
      "```web-ai-tool-call\n" +
        JSON.stringify({ schema: TOOL_CALL_SCHEMA, hop_nonce: nonce, call_id: "c_seen", tool: "fs_list", args: {} }) +
        "\n```",
      { expectedNonce: nonce, seenCallIds: new Set(["c_seen"]) }
    );
    assert.equal(dupId.kind, "protocol_error");

    const multiBlock = parseToolCallFromMarkdown(
      "```web-ai-tool-call\n" +
        JSON.stringify({ schema: TOOL_CALL_SCHEMA, hop_nonce: nonce, call_id: "c1", tool: "fs_list", args: {} }) +
        "\n```\n```web-ai-tool-call\n" +
        JSON.stringify({ schema: TOOL_CALL_SCHEMA, hop_nonce: nonce, call_id: "c2", tool: "fs_list", args: {} }) +
        "\n```",
      { expectedNonce: nonce, seenCallIds: new Set() }
    );
    assert.equal(multiBlock.kind, "protocol_error");

    // Loop FSM: 1st consecutive error -> repair hop; 2nd consecutive error -> abort_protocol_error
    const loopState = createToolLoopState({ maxHops: 4, initialNonce: nonce });
    const first = await evaluateHopOutput({
      markdown: "```web-ai-tool-call\n{bad json\n```",
      loopState,
      registry,
      stateDir,
      provider: "deepseek",
      wsRoot: ws,
    });
    assert.equal(first.action, "repair_hop");
    assert.equal(loopState.protocolErrorStreak, 1);

    const second = await evaluateHopOutput({
      markdown: "```web-ai-tool-call\n{still broken\n```",
      loopState,
      registry,
      stateDir,
      provider: "deepseek",
      wsRoot: ws,
    });
    assert.equal(second.action, "abort_protocol_error");
    assert.equal(loopState.protocolErrorStreak, 2);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Gate 1: duplicate (tool, canonicalArgs) breaker trips DUPLICATE_CALL_BLOCKED -> ERR_TOOL_LOOP_DETECTED", async () => {
  const ws = makeTempDir("war-g1-dup-ws-");
  const stateDir = makeTempDir("war-g1-dup-state-");
  ensureStateDirs(stateDir);
  try {
    fs.writeFileSync(path.join(ws, "readme.txt"), "hello world\n", "utf8");
    const registry = createToolRegistry({ toolsMode: "readonly", workspace: ws });
    const loopState = createToolLoopState({ maxHops: 5 });

    const makeCallMd = (callId) =>
      "```web-ai-tool-call\n" +
      JSON.stringify({
        schema: TOOL_CALL_SCHEMA,
        hop_nonce: loopState.activeNonce,
        call_id: callId,
        tool: "fs_read",
        args: { path: "readme.txt", max_lines: 10 },
      }) +
      "\n```";

    // Hop 1: succeeds normally
    const h1 = await evaluateHopOutput({
      markdown: makeCallMd("c_1"),
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      wsRoot: ws,
    });
    assert.equal(h1.action, "continue_hop");
    assert.match(h1.prompt, /hello world/);

    // Hop 2: 1st repeat of same (tool, canonicalArgs) -> DUPLICATE_CALL_BLOCKED warning envelope
    const h2 = await evaluateHopOutput({
      markdown: makeCallMd("c_2"),
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      wsRoot: ws,
    });
    assert.equal(h2.action, "continue_hop");
    assert.equal(h2.duplicateBlocked, true);
    assert.match(h2.prompt, /DUPLICATE_CALL_BLOCKED/);

    // Hop 3: 2nd repeat -> ERR_TOOL_LOOP_DETECTED breaker
    const h3 = await evaluateHopOutput({
      markdown: makeCallMd("c_3"),
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      wsRoot: ws,
    });
    assert.equal(h3.action, "loop_detected");
    assert.equal(h3.code, "ERR_TOOL_LOOP_DETECTED");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Gate 1: maxToolHops defaults to 4 and rejects >10; per-hop rate-ledger debit; schemaVersion 2 backward-safe", () => {
  const ws = makeTempDir("war-g1-hops-ws-");
  const stateDir = makeTempDir("war-g1-hops-state-");
  ensureStateDirs(stateDir);
  try {
    assert.equal(DEFAULT_MAX_TOOL_HOPS, 4);

    // Default maxToolHops is 4
    const spec = normalizeRunSpec(
      { provider: "deepseek", tools: "readonly", workspace: ws },
      { stateDir }
    );
    assert.equal(spec.maxToolHops, 4);

    // > 10 rejected with INVALID_MAX_TOOL_HOPS (exit 2)
    assert.throws(
      () => normalizeRunSpec({ provider: "deepseek", tools: "readonly", workspace: ws, maxToolHops: 11 }, { stateDir }),
      (err) => err instanceof PreconditionError && err.code === "INVALID_MAX_TOOL_HOPS" && err.exitCode === 2
    );

    // Each hop debits 1 message from rate-ledger.json
    const s1 = reserveIntraHopSlot(stateDir, "deepseek", { safetyMode: "safe", jobId: "j_hop_1" });
    s1.commit();
    const s2 = reserveIntraHopSlot(stateDir, "deepseek", { safetyMode: "safe", jobId: "j_hop_1" });
    s2.commit();
    const snap = getRateUsageSnapshot(stateDir, "safe");
    assert.equal(snap.providers.deepseek.used_1h, 2);

    // Intra-hop pacing math: safe >= 3000ms, turbo 1000..2000ms
    assert.ok(computeIntraHopDelayMs({ safetyMode: "safe", elapsedSinceLastSendMs: 50_000 }) >= 3000);
    const turboDelay = computeIntraHopDelayMs({ safetyMode: "turbo", rng: () => 0.5 });
    assert.ok(turboDelay >= 1000 && turboDelay <= 2000);

    // Backward-safe reading of v1 state.json (lacking schemaVersion/tool_hops/pending_approval)
    const legacyJobId = "war_legacy_v1_state";
    fs.mkdirSync(getJobPaths(stateDir, legacyJobId).jobDir, { recursive: true });
    writeJobState(stateDir, legacyJobId, {
      job_id: legacyJobId,
      provider: "gemini",
      mode: "standard",
      status: "completed",
      created_at: new Date().toISOString(),
    });
    const loaded = readJobState(stateDir, legacyJobId);
    assert.equal(loaded.job_id, legacyJobId);
    assert.equal(loaded.pending_approval, undefined);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
