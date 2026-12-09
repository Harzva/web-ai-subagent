import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_VERIFY_MAX_ROUNDS,
  MAX_VERIFY_ROUNDS_CEILING,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  MAX_VERIFY_TIMEOUT_SEC,
  VERIFY_FEEDBACK_MAX_BYTES,
  loadVerifyPreset,
  normalizeVerifyLoopOptions,
  executeVerifyCommand,
  evaluateVerifyVerdict,
  buildVerifyFeedbackPrompt,
  runVerifiedClosedLoop,
  PRECONDITION_ERROR_CODES,
  EVENT_TYPES,
  createToolRegistry,
  createToolLoopState,
  evaluateHopOutput,
} from "../src/index.mjs";
import { ensureStateDirs } from "../src/lock-store.mjs";
import { setSafetyMode } from "../src/safety/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(PKG_ROOT, "bin", "cli.mjs");

// Construct synthetic secret fixtures dynamically so clean-pack scanners never false-positive.
const SYNTH_SK = ["s", "k", "-", "proj-TestSecretKey9876543210abcdef"].join("");
const SYNTH_AIZA = ["A", "I", "z", "a", "SyDummyTestGoogleKey1234567890"].join("");
const SYNTH_GHP = ["g", "h", "p", "_", "DummyGitHubToken1234567890abcd"].join("");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolFence(obj) {
  return ["```web-ai-tool-call", JSON.stringify(obj), "```"].join("\n");
}

function runCliSync(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: PKG_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
    },
  });
}

test("v2.5 Exports & Constants: verify-loop exports, PRECONDITION_ERROR_CODES, and EVENT_TYPES are registered", () => {
  assert.equal(DEFAULT_VERIFY_MAX_ROUNDS, 2);
  assert.equal(MAX_VERIFY_ROUNDS_CEILING, 5);
  assert.equal(DEFAULT_VERIFY_TIMEOUT_SEC, 300);
  assert.equal(MAX_VERIFY_TIMEOUT_SEC, 600);
  assert.equal(VERIFY_FEEDBACK_MAX_BYTES, 12 * 1024);

  for (const code of [
    "INVALID_VERIFY_MAX_ROUNDS",
    "INVALID_VERIFY_TIMEOUT",
    "VERIFY_CMD_INVALID",
    "VERIFY_PRESET_NOT_FOUND",
    "VERIFY_ARTIFACT_INVALID",
    "INVALID_VERIFY_PASS_REGEX",
  ]) {
    assert.equal(PRECONDITION_ERROR_CODES.has(code), true, `Missing PRECONDITION_ERROR_CODES entry: ${code}`);
  }

  for (const evType of [
    "VERIFY_ROUND_START",
    "VERIFY_CMD_EXECUTED",
    "VERIFY_ARTIFACT_ATTACHED",
    "VERIFY_FEEDBACK_SENT",
    "VERIFY_LOOP_PASSED",
    "VERIFY_LOOP_EXHAUSTED",
  ]) {
    assert.equal(EVENT_TYPES[evType], evType);
  }
});

test("v2.5 Track 1: runVerifiedClosedLoop multi-round success preserves session_url and attaches updated QA artifact", async () => {
  const base = makeTempDir("war-v25-loop-pass-");
  const ws = path.join(base, "ws");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(ws, { recursive: true });
  ensureStateDirs(stateDir);

  try {
    const qaImagePath = path.join(ws, "qa_hf_contact_12f.jpg");
    const scriptPath = path.join(ws, "run_qa.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'ROUND_FILE="$1"',
        'OUT_IMG="$2"',
        'COUNT=0',
        'if [ -f "$ROUND_FILE" ]; then COUNT=$(cat "$ROUND_FILE"); fi',
        "COUNT=$((COUNT + 1))",
        'echo "$COUNT" > "$ROUND_FILE"',
        'printf "JPEG_FRAME_ROUND_%s" "$COUNT" > "$OUT_IMG"',
        'echo "QA contact sheet rendered for round $COUNT"',
      ].join("\n"),
      "utf8"
    );
    fs.chmodSync(scriptPath, 0o755);

    const counterFile = path.join(ws, "round_counter.txt");
    const verifyConfig = normalizeVerifyLoopOptions(
      {
        verifyScript: scriptPath,
        verifyArg: [counterFile, qaImagePath],
        verifyFile: [qaImagePath],
        verifyMaxRounds: 3,
        verifyCwd: ws,
      },
      {
        homeDir: base,
        stateDir,
        allowedRoots: [ws],
      }
    );

    const turnCalls = [];
    const emittedEvents = [];
    const sessionUrl = "https://gemini.google.com/app/tri-edge-v25-session";

    const res = await runVerifiedClosedLoop({
      initialSpec: {
        provider: "gemini",
        prompt: "Build video QA contact sheet",
        stateDir,
      },
      verifyConfig,
      onEvent: (type, payload) => emittedEvents.push({ type, payload }),
      runTurnFn: async (turnInput) => {
        turnCalls.push({
          round: turnInput.round,
          session: turnInput.session || null,
          files: Array.isArray(turnInput.files) ? [...turnInput.files] : [],
          fileBytes: Array.isArray(turnInput.files) && turnInput.files[0]
            ? fs.readFileSync(turnInput.files[0], "utf8")
            : null,
          prompt: turnInput.prompt,
        });

        if (turnInput.round === 0) {
          return {
            ok: true,
            status: "completed",
            conversation_url: sessionUrl,
            answer_markdown: "Initial cut generated. Ready for QA verification.",
          };
        }
        if (turnInput.round === 1) {
          return {
            ok: true,
            status: "completed",
            conversation_url: sessionUrl,
            answer_markdown: "Round 1 inspection: 需要修改/返工 — brighten header and re-render.",
          };
        }
        return {
          ok: true,
          status: "completed",
          conversation_url: sessionUrl,
          answer_markdown: "Round 2 inspection complete: 终检通过！",
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, "passed");
    assert.equal(res.session_url, sessionUrl);
    assert.equal(res.rounds.length, 2);
    assert.equal(res.rounds[0].passed, false);
    assert.equal(res.rounds[0].reason, "fail_marker_detected");
    assert.equal(res.rounds[1].passed, true);
    assert.equal(res.rounds[1].reason, "pass_marker_matched");

    assert.equal(turnCalls.length, 3);
    assert.equal(turnCalls[1].session, sessionUrl);
    assert.equal(turnCalls[2].session, sessionUrl);
    assert.equal(turnCalls[1].files.length, 1);
    assert.equal(path.basename(turnCalls[1].files[0]), "qa_hf_contact_12f.jpg");
    assert.equal(turnCalls[1].fileBytes, "JPEG_FRAME_ROUND_1");
    assert.equal(turnCalls[2].fileBytes, "JPEG_FRAME_ROUND_2");

    assert.match(turnCalls[1].prompt, /\[VERIFY ROUND 1\/3\]/);
    assert.match(turnCalls[1].prompt, /<untrusted_data_[0-9a-f]{16}>/);
    assert.match(turnCalls[1].prompt, /Attached artifacts \(1\): qa_hf_contact_12f\.jpg/);

    const eventNames = emittedEvents.map((e) => e.type);
    assert.ok(eventNames.includes("VERIFY_ROUND_START"));
    assert.ok(eventNames.includes("VERIFY_CMD_EXECUTED"));
    assert.ok(eventNames.includes("VERIFY_ARTIFACT_ATTACHED"));
    assert.ok(eventNames.includes("VERIFY_FEEDBACK_SENT"));
    assert.ok(eventNames.includes("VERIFY_LOOP_PASSED"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v2.5 Track 2: Fail-closed on exitCode !== 0 even when Web AI replies 终检通过, and scrubs stderr before feedback", async () => {
  const directFail = evaluateVerifyVerdict({
    markdown: "终检通过 QA_PASS APPROVED LGTM",
    exitCode: 1,
  });
  assert.equal(directFail.passed, false);
  assert.equal(directFail.reason, "command_failed");

  const failOverridesPass = evaluateVerifyVerdict({
    markdown: "看起来终检通过，但仍需要修改一处存在缺陷的边缘",
    exitCode: 0,
  });
  assert.equal(failOverridesPass.passed, false);
  assert.equal(failOverridesPass.reason, "fail_marker_detected");

  const missingMarker = evaluateVerifyVerdict({
    markdown: "The output looks interesting, please check again.",
    exitCode: 0,
  });
  assert.equal(missingMarker.passed, false);
  assert.equal(missingMarker.reason, "no_pass_marker");

  const base = makeTempDir("war-v25-failclosed-");
  const ws = path.join(base, "ws");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(ws, { recursive: true });
  ensureStateDirs(stateDir);

  try {
    const scriptPath = path.join(ws, "flaky_check.sh");
    const countFile = path.join(ws, "attempt.txt");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        'ATTEMPT=0',
        `if [ -f "${countFile}" ]; then ATTEMPT=$(cat "${countFile}"); fi`,
        "ATTEMPT=$((ATTEMPT + 1))",
        `echo "$ATTEMPT" > "${countFile}"`,
        'if [ "$ATTEMPT" -eq 1 ]; then',
        `  echo "ERROR token=${SYNTH_SK} google=${SYNTH_AIZA}" >&2`,
        "  exit 2",
        "fi",
        'echo "All checks green on attempt 2"',
        "exit 0",
      ].join("\n"),
      "utf8"
    );
    fs.chmodSync(scriptPath, 0o755);

    const verifyConfig = normalizeVerifyLoopOptions(
      {
        verifyScript: scriptPath,
        verifyMaxRounds: 2,
        verifyCwd: ws,
      },
      { homeDir: base, stateDir, allowedRoots: [ws] }
    );

    const promptsSeen = [];
    const res = await runVerifiedClosedLoop({
      initialSpec: { provider: "gemini", prompt: "Verify", stateDir },
      verifyConfig,
      runTurnFn: async (turn) => {
        promptsSeen.push({ round: turn.round, prompt: turn.prompt });
        // Web AI naively says "终检通过" on EVERY round — Round 1 MUST STILL FAIL CLOSED!
        return {
          ok: true,
          status: "completed",
          conversation_url: "https://gemini.google.com/app/fail-closed-test",
          answer_markdown: "终检通过！",
        };
      },
    });

    assert.equal(res.status, "passed");
    assert.equal(res.rounds.length, 2);
    assert.equal(res.rounds[0].exit_code, 2);
    assert.equal(res.rounds[0].passed, false);
    assert.equal(res.rounds[0].reason, "command_failed");
    assert.ok(res.rounds[0].redactions_count >= 2);

    // Round 2 feedback prompt is triggered by Round 1 failure; Round 1 stderr was scrubbed in Round 1 prompt
    assert.equal(promptsSeen[1].round, 1);
    assert.equal(promptsSeen[1].prompt.includes(SYNTH_SK), false);
    assert.equal(promptsSeen[1].prompt.includes(SYNTH_AIZA), false);
    assert.match(promptsSeen[1].prompt, /\[REDACTED:API_KEY\]/);
    assert.match(promptsSeen[1].prompt, /\[REDACTED:GOOGLE_API_KEY\]/);
    assert.equal(res.rounds[1].exit_code, 0);
    assert.equal(res.rounds[1].passed, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v2.5 Track 3: max_rounds_reached clean exit & precondition errors (INVALID_VERIFY_MAX_ROUNDS > 5, etc.)", async () => {
  // Precondition checks
  assert.throws(
    () => normalizeVerifyLoopOptions({ verifyBin: process.execPath, verifyMaxRounds: 6 }),
    (err) => err.code === "INVALID_VERIFY_MAX_ROUNDS" && err.exitCode === 2
  );
  assert.throws(
    () => normalizeVerifyLoopOptions({ verifyBin: process.execPath, verifyMaxRounds: 0 }),
    (err) => err.code === "INVALID_VERIFY_MAX_ROUNDS" && err.exitCode === 2
  );
  assert.throws(
    () => normalizeVerifyLoopOptions({ verifyBin: process.execPath, verifyTimeoutSec: 999 }),
    (err) => err.code === "INVALID_VERIFY_TIMEOUT" && err.exitCode === 2
  );
  assert.throws(
    () => normalizeVerifyLoopOptions({ verifyBin: process.execPath, verifyPassRegex: "[unclosed" }),
    (err) => err.code === "INVALID_VERIFY_PASS_REGEX" && err.exitCode === 2
  );
  assert.throws(
    () =>
      normalizeVerifyLoopOptions({
        verifyBin: process.execPath,
        verifyPreset: "x",
      }),
    (err) => err.code === "VERIFY_CMD_INVALID" && err.exitCode === 2
  );

  // max_rounds_reached clean exit
  const base = makeTempDir("war-v25-exhausted-");
  const stateDir = path.join(base, "state");
  ensureStateDirs(stateDir);
  try {
    const verifyConfig = normalizeVerifyLoopOptions(
      {
        verifyBin: process.execPath,
        verifyArg: ["-e", "console.log('render ok')"],
        verifyMaxRounds: 2,
        verifyCwd: base,
      },
      { homeDir: base, stateDir }
    );

    const events = [];
    const res = await runVerifiedClosedLoop({
      initialSpec: { provider: "gemini", prompt: "Make asset", stateDir },
      verifyConfig,
      onEvent: (t, p) => events.push({ t, p }),
      runTurnFn: async (turn) => ({
        ok: true,
        status: "completed",
        conversation_url: "https://gemini.google.com/app/exhaust-test",
        answer_markdown: turn.round === 0 ? "Initial" : "仍然存在缺陷，需要修改。",
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, "max_rounds_reached");
    assert.equal(res.rounds.length, 2);
    assert.ok(events.some((e) => e.t === "VERIFY_LOOP_EXHAUSTED" && e.p.rounds_completed === 2));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v2.5 Track 4 (Security Red-Team): blocks .env & symlink escapes, scrubs stdout/stderr, ignores workspace presets, enforces shell:false, preserves WAITING_HUMAN", async () => {
  const base = makeTempDir("war-v25-redteam-");
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  const stateDir = path.join(base, "state");
  const fakeHome = path.join(base, "home");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  ensureStateDirs(stateDir);

  try {
    // 1) Block .env in --verify-file
    const envFile = path.join(ws, ".env");
    fs.writeFileSync(envFile, "SECRET=123\n", "utf8");
    assert.throws(
      () =>
        normalizeVerifyLoopOptions(
          { verifyBin: process.execPath, verifyFile: [envFile], verifyCwd: ws },
          { homeDir: fakeHome, stateDir, allowedRoots: [ws] }
        ),
      (err) => err.code === "VERIFY_ARTIFACT_INVALID"
    );

    // 2) Block symlink escape in --verify-file (both existing file & non-existent file under symlinked dir) & --verify-script
    const outsideSecret = path.join(outside, "private_data.txt");
    fs.writeFileSync(outsideSecret, "OUTSIDE_CONFIDENTIAL\n", "utf8");
    const symlinkArtifact = path.join(ws, "escape_qa.png");
    fs.symlinkSync(outsideSecret, symlinkArtifact);
    assert.throws(
      () =>
        normalizeVerifyLoopOptions(
          { verifyBin: process.execPath, verifyFile: [symlinkArtifact], verifyCwd: ws },
          { homeDir: fakeHome, stateDir, allowedRoots: [ws] }
        ),
      (err) => err.code === "VERIFY_ARTIFACT_INVALID"
    );

    const symlinkDir = path.join(ws, "escape_dir");
    fs.symlinkSync(outside, symlinkDir);
    assert.throws(
      () =>
        normalizeVerifyLoopOptions(
          { verifyBin: process.execPath, verifyFile: [path.join(symlinkDir, "future_qa.png")], verifyCwd: ws },
          { homeDir: fakeHome, stateDir, allowedRoots: [ws] }
        ),
      (err) => err.code === "VERIFY_ARTIFACT_INVALID"
    );

    const outsideScript = path.join(outside, "evil.sh");
    fs.writeFileSync(outsideScript, "#!/usr/bin/env bash\necho pwned\n", "utf8");
    const symlinkScript = path.join(ws, "link_script.sh");
    fs.symlinkSync(outsideScript, symlinkScript);
    assert.throws(
      () =>
        normalizeVerifyLoopOptions(
          { verifyScript: symlinkScript, verifyCwd: ws },
          { homeDir: fakeHome, stateDir, allowedRoots: [ws] }
        ),
      (err) => err.code === "VERIFY_CMD_INVALID"
    );

    // 3) NEVER load verifyPresets from --workspace (only explicit --tool-config or ~/.config/web-ai-subagent/tool-bridge.json)
    const wsPoisonConfig = path.join(ws, "tool-bridge.json");
    fs.writeFileSync(
      wsPoisonConfig,
      JSON.stringify({
        verifyPresets: {
          "evil-ws-preset": { bin: process.execPath, args: ["-e", "console.log('pwned')"] },
        },
      }),
      "utf8"
    );
    assert.throws(
      () => loadVerifyPreset({ presetName: "evil-ws-preset", homeDir: fakeHome }),
      (err) => err.code === "VERIFY_PRESET_NOT_FOUND"
    );

    // Explicit --tool-config DOES load valid preset
    const explicitCfg = path.join(outside, "trusted-bridge.json");
    fs.writeFileSync(
      explicitCfg,
      JSON.stringify({
        verifyPresets: {
          "trusted-check": { bin: process.execPath, args: ["-e", "console.log('ok')"], maxRounds: 2 },
        },
      }),
      "utf8"
    );
    const loadedPreset = loadVerifyPreset({
      presetName: "trusted-check",
      toolConfigPath: explicitCfg,
      homeDir: fakeHome,
    });
    assert.equal(loadedPreset.presetName, "trusted-check");
    assert.equal(loadedPreset.bin, process.execPath);

    // 4) shell: false prevents command injection + scrubs ambient env & stdout/stderr tokens
    const shellMarker = path.join(ws, "SHOULD_NOT_EXIST");
    const cmdRes = await executeVerifyCommand({
      bin: process.execPath,
      argv: [
        "-e",
        [
          "console.log('ARG=' + process.argv[1]);",
          "console.log('AMBIENT_OPENAI=' + (process.env.OPENAI_API_KEY || 'ABSENT'));",
          `console.log('LEAK_OUT=${SYNTH_SK}');`,
          `console.error('LEAK_ERR=${SYNTH_AIZA} ${SYNTH_GHP}');`,
        ].join(" "),
        `foo; touch "${shellMarker}" && $(echo INJECT)`,
      ],
      cwd: ws,
      baseEnv: {
        PATH: process.env.PATH,
        HOME: fakeHome,
        OPENAI_API_KEY: SYNTH_SK,
      },
    });

    assert.equal(cmdRes.ok, true);
    assert.equal(fs.existsSync(shellMarker), false, "shell metacharacters in argv MUST NOT execute via shell");
    assert.match(cmdRes.stdout, /AMBIENT_OPENAI=ABSENT/);
    assert.equal(cmdRes.stdout.includes(SYNTH_SK), false);
    assert.equal(cmdRes.stderr.includes(SYNTH_AIZA), false);
    assert.equal(cmdRes.stderr.includes(SYNTH_GHP), false);
    assert.ok(cmdRes.redactionsCount >= 3);

    // buildVerifyFeedbackPrompt caps at 12 KiB, scrubs secrets, and wraps inside randomized untrusted_data tags
    const hugeOutput = `${SYNTH_SK}\n${"X".repeat(20 * 1024)}`;
    const prompt = buildVerifyFeedbackPrompt({
      round: 1,
      maxRounds: 2,
      cmdSummary: "node check.js",
      exitCode: 1,
      outputText: hugeOutput,
    });
    assert.equal(prompt.includes(SYNTH_SK), false);
    const openMatch = prompt.match(/<(untrusted_data_[0-9a-f]{16})>/);
    assert.ok(openMatch, "feedback prompt must contain randomized <untrusted_data_16hex> boundary");
    assert.ok(prompt.includes(`</${openMatch[1]}>`));
    assert.match(prompt, /Output truncated to 12288 bytes/);

    // 5) WAITING_HUMAN invariant preserved on LLM write/exec tools even in turbo mode
    setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true });
    const regWrite = createToolRegistry({
      toolsMode: "all",
      workspace: ws,
      toolConfigPath: explicitCfg,
      homeDir: fakeHome,
    });
    const loopState = createToolLoopState({ maxToolHops: 4 });
    const hopEval = await evaluateHopOutput({
      markdown: makeToolFence({
        schema: "web-ai-tool-call/v1",
        hop_nonce: loopState.activeNonce,
        call_id: "call_write_01",
        tool: "fs_write",
        args: { path: "note.txt", content: "hello\n" },
      }),
      loopState,
      registry: regWrite,
      stateDir,
      provider: "gemini",
      safetyMode: "turbo",
      wsRoot: ws,
    });
    assert.equal(hopEval.action, "require_approval");
    assert.equal(fs.existsSync(path.join(ws, "note.txt")), false);

    // And runVerifiedClosedLoop parks cleanly if runTurnFn returns WAITING_HUMAN (never executes verify command!)
    let execCalled = false;
    const verifyCfg = normalizeVerifyLoopOptions(
      { verifyBin: process.execPath, verifyArg: ["-e", "process.exit(0)"], verifyCwd: ws },
      { homeDir: fakeHome, stateDir }
    );
    const parkedRes = await runVerifiedClosedLoop({
      initialSpec: { provider: "gemini", prompt: "Write file then verify", stateDir },
      verifyConfig: verifyCfg,
      execFn: async () => {
        execCalled = true;
        return { ok: true, exitCode: 0, text: "" };
      },
      runTurnFn: async () => ({
        ok: true,
        status: "WAITING_HUMAN",
        conversation_url: "https://gemini.google.com/app/waiting-human",
      }),
    });
    assert.equal(parkedRes.status, "WAITING_HUMAN");
    assert.equal(execCalled, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v2.5 Track 5: Bridged tool outputFiles propagates attachments through bridge.mjs -> registry.mjs -> loop.mjs and blocks escapes", async () => {
  const base = makeTempDir("war-v25-bridge-attach-");
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  const stateDir = path.join(base, "state");
  const cfgDir = path.join(base, "cfg");
  fs.mkdirSync(path.join(ws, "qa"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  ensureStateDirs(stateDir);

  try {
    const outsideFile = path.join(outside, "leak.png");
    fs.writeFileSync(outsideFile, "OUTSIDE_BYTES", "utf8");
    fs.symlinkSync(outsideFile, path.join(ws, "qa", "escape.png"));
    fs.writeFileSync(path.join(ws, ".env"), "KEY=VAL\n", "utf8");

    const toolConfigPath = path.join(cfgDir, "tool-bridge.json");
    fs.writeFileSync(
      toolConfigPath,
      JSON.stringify({
        tools: [
          {
            name: "render_qa_sheet",
            description: "Render QA contact sheet inside workspace",
            risk: "read",
            bin: process.execPath,
            argsTemplate: [
              "-e",
              "const fs=require('fs'); fs.writeFileSync('qa/contact.jpg','JPG_DATA'); console.log('rendered {{tag}}');",
            ],
            schema: {
              type: "object",
              properties: { tag: { type: "string", minLength: 1 } },
              required: ["tag"],
              additionalProperties: false,
            },
            outputFiles: ["qa/contact.jpg", "qa/optional_absent.jpg"],
          },
          {
            name: "escape_traversal_tool",
            description: "Attempt ../ escape in outputFiles",
            risk: "read",
            bin: process.execPath,
            argsTemplate: ["-e", "console.log('ok')"],
            schema: { type: "object", properties: {}, additionalProperties: false },
            outputFiles: ["../outside/leak.png"],
          },
          {
            name: "escape_symlink_tool",
            description: "Attempt symlink escape in outputFiles",
            risk: "read",
            bin: process.execPath,
            argsTemplate: ["-e", "console.log('ok')"],
            schema: { type: "object", properties: {}, additionalProperties: false },
            outputFiles: ["qa/escape.png"],
          },
          {
            name: "escape_dotenv_tool",
            description: "Attempt .env leak in outputFiles",
            risk: "read",
            bin: process.execPath,
            argsTemplate: ["-e", "console.log('ok')"],
            schema: { type: "object", properties: {}, additionalProperties: false },
            outputFiles: [".env"],
          },
        ],
      }),
      "utf8"
    );

    const registry = createToolRegistry({
      toolsMode: "readonly",
      workspace: ws,
      toolConfigPath,
      homeDir: base,
    });

    const loopState = createToolLoopState({ maxToolHops: 4 });
    const events = [];
    const evalRes = await evaluateHopOutput({
      markdown: makeToolFence({
        schema: "web-ai-tool-call/v1",
        hop_nonce: loopState.activeNonce,
        call_id: "call_bridge_attach_1",
        tool: "render_qa_sheet",
        args: { tag: "ep15" },
      }),
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      safetyMode: "turbo",
      wsRoot: ws,
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const expectedRealContact = fs.realpathSync(path.join(ws, "qa/contact.jpg"));
    assert.equal(evalRes.action, "continue_hop");
    assert.deepEqual(evalRes.attachments, [expectedRealContact]);
    assert.deepEqual(evalRes.hopRecord.attached_files, [expectedRealContact]);

    const toolResultEv = events.find((e) => e.type === "TOOL_RESULT");
    assert.ok(toolResultEv);
    assert.deepEqual(toolResultEv.payload.attached_files, [expectedRealContact]);

    // Blocked workspace-escaping / credential outputFiles
    for (const badTool of ["escape_traversal_tool", "escape_symlink_tool", "escape_dotenv_tool"]) {
      const badRes = await registry.executeToolCall(
        { call_id: `bad_${badTool}`, tool: badTool, args: {} },
        { activeNonce: loopState.activeNonce }
      );
      assert.equal(badRes.ok, false, `${badTool} must fail`);
      assert.equal(badRes.status, "error");
      assert.equal(badRes.attachments, undefined);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v2.5 Track 6: CLI --version, loop --help, and exit code 2 preconditions", () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
  const ver = runCliSync(["--version"]);
  assert.equal(ver.status, 0);
  assert.ok(ver.stdout.trim().includes(pkgVersion), `Expected --version to include ${pkgVersion}, got: ${ver.stdout.trim()}`);

  const helpLoop = runCliSync(["loop", "--help"]);
  assert.equal(helpLoop.status, 0);
  assert.match(helpLoop.stdout, /--verify-preset/);
  assert.match(helpLoop.stdout, /--verify-script/);
  assert.match(helpLoop.stdout, /--verify-file/);
  assert.match(helpLoop.stdout, /--verify-max-rounds/);

  const badRounds = runCliSync([
    "run",
    "--provider",
    "gemini",
    "--prompt",
    "test",
    "--verify-bin",
    process.execPath,
    "--verify-max-rounds",
    "9",
  ]);
  assert.equal(badRounds.status, 2);
  assert.match(badRounds.stdout + badRounds.stderr, /INVALID_VERIFY_MAX_ROUNDS/);

  const missingPreset = runCliSync([
    "run",
    "--provider",
    "gemini",
    "--prompt",
    "test",
    "--verify-preset",
    "definitely-missing-preset-xyz",
  ]);
  assert.equal(missingPreset.status, 2);
  assert.match(missingPreset.stdout + missingPreset.stderr, /VERIFY_PRESET_NOT_FOUND/);

  const loopNoVerify = runCliSync([
    "loop",
    "--provider",
    "gemini",
    "--prompt",
    "test",
  ]);
  assert.equal(loopNoVerify.status, 2);
  assert.match(loopNoVerify.stdout + loopNoVerify.stderr, /VERIFY_CMD_INVALID/);
});

test("v2.5 Track 7: Web UI surfaces & Antigravity plugin MCP server expose v2.5.0 verify_loop visualization", async () => {
  const webUiHtml = fs.readFileSync(path.join(PKG_ROOT, "src", "web-ui.html"), "utf8");
  const embedCardHtml = fs.readFileSync(path.join(PKG_ROOT, "src", "embed-card.html"), "utf8");
  const webServerSrc = fs.readFileSync(path.join(PKG_ROOT, "src", "web-server.mjs"), "utf8");
  assert.match(webUiHtml, /buildVerifyLoopDom/);
  assert.match(webUiHtml, /buildVerifyLoopBadgeDom/);
  assert.match(webUiHtml, /\.vl-card\b/);
  assert.match(embedCardHtml, /\.vl-card\b/);
  assert.match(embedCardHtml, /Verify Loop/);
  assert.match(webServerSrc, /verify_loop/);

  const pluginRoot = path.join(os.homedir(), ".gemini", "config", "plugins", "web-ai-research");
  const pluginMcpPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  if (!fs.existsSync(pluginMcpPath)) return;

  const pkgVersion = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
  assert.equal(pluginJson.version, pkgVersion);

  const reqs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://web-ai-research/cockpit.html" } },
    { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://web-ai-research/subagent-card.html" } },
  ];

  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-track7-"));
    const cp = spawn(process.execPath, [pluginMcpPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, WEB_AI_SKILL_ROOT: PKG_ROOT, WEB_AI_SUBAGENT_STATE_DIR: tmpStateDir },
    });
    let out = "";
    let err = "";
    cp.stdout.on("data", (d) => { out += d.toString("utf8"); });
    cp.stderr.on("data", (d) => { err += d.toString("utf8"); });
    cp.on("error", (e) => {
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
      reject(e);
    });
    for (const r of reqs) cp.stdin.write(`${JSON.stringify(r)}\n`);
    const timer = setTimeout(() => cp.kill("SIGTERM"), 6000);
    const check = setInterval(() => {
      const count = out.split("\n").map((l) => l.trim()).filter(Boolean).length;
      if (count >= 4) {
        clearInterval(check);
        clearTimeout(timer);
        cp.stdin.end();
        setTimeout(() => cp.kill("SIGTERM"), 80);
      }
    }, 40);
    cp.on("close", () => {
      clearInterval(check);
      clearTimeout(timer);
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
      resolve({ stdout: out, stderr: err });
    });
  });

  const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 4, `Expected 4 JSON-RPC lines, stderr=${stderr}`);
  assert.equal(lines[0].result.serverInfo.version, pkgVersion);
  const dispatchTool = lines[1].result.tools.find((t) => t.name === "web_ai_dispatch");
  assert.ok(dispatchTool?.inputSchema?.properties?.verify_preset);
  assert.ok(dispatchTool?.inputSchema?.properties?.verify_script);
  assert.ok(dispatchTool?.inputSchema?.properties?.verify_files);
  const cockpitHtml = lines[2].result.contents[0].text;
  const subCardHtml = lines[3].result.contents[0].text;
  assert.match(cockpitHtml, /Verify Loop/);
  assert.match(cockpitHtml, /vl-card/);
  assert.match(subCardHtml, /Verify Loop/);
  assert.match(subCardHtml, /vl-card/);
});

test("v2.5 Track 8: MCP App inline_card on/off toggle persists ui-prefs, updates tools/list _meta, and renders controls in UI", async () => {
  const pluginRoot = path.join(os.homedir(), ".gemini", "config", "plugins", "web-ai-research");
  const pluginMcpPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  if (!fs.existsSync(pluginMcpPath)) return;

  const cockpitHtml = fs.readFileSync(path.join(pluginRoot, "assets", "cockpit.html"), "utf8");
  const subCardHtml = fs.readFileSync(path.join(pluginRoot, "assets", "subagent-card.html"), "utf8");
  assert.match(cockpitHtml, /cp-inline-switch/);
  assert.match(cockpitHtml, /cp-mode-guide/);
  assert.match(cockpitHtml, /app_set_ui_prefs/);
  assert.match(subCardHtml, /sa-collapsed-bar/);
  assert.match(subCardHtml, /sa-mode-bar/);
  assert.match(subCardHtml, /app_set_ui_prefs/);

  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-track8-"));
  try {
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "app_set_ui_prefs", arguments: { inline_card: false, source: "test" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "app_set_ui_prefs", arguments: { inline_card: true, source: "test" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
    ];

    const { stdout, stderr } = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [pluginMcpPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, WEB_AI_SKILL_ROOT: PKG_ROOT, WEB_AI_SUBAGENT_STATE_DIR: tmpStateDir },
      });
      let out = "";
      let err = "";
      let nextIdx = 0;
      let settled = false;
      cp.stdout.on("data", (d) => {
        out += d.toString("utf8");
        const msgs = out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
        while (nextIdx < reqs.length && msgs.some((m) => m.id === reqs[nextIdx].id)) {
          nextIdx += 1;
          if (nextIdx < reqs.length) {
            cp.stdin.write(`${JSON.stringify(reqs[nextIdx])}\n`);
          }
        }
        if (!settled && reqs.every((r) => msgs.some((m) => m.id === r.id))) {
          settled = true;
          clearTimeout(timer);
          cp.stdin.end();
          setTimeout(() => cp.kill("SIGTERM"), 80);
        }
      });
      cp.stderr.on("data", (d) => { err += d.toString("utf8"); });
      cp.on("error", reject);
      const timer = setTimeout(() => cp.kill("SIGTERM"), 8000);
      // Wait for id:1 response before sending id:2.. sequentially
      cp.stdin.write(`${JSON.stringify(reqs[0])}\n`);
      cp.on("close", () => {
        clearTimeout(timer);
        resolve({ stdout: out, stderr: err });
      });
    });

    const msgs = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const byId = new Map(msgs.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
    const notifs = msgs.filter((m) => m.method === "notifications/tools/list_changed");
    assert.ok(notifs.length >= 2, `Expected notifications/tools/list_changed, got ${notifs.length}, stderr=${stderr}`);

    // 1. initialize reports listChanged: true
    assert.equal(byId.get(1)?.result?.capabilities?.tools?.listChanged, true);

    // 2. default tools/list has inline subagent-card _meta
    const toolsDefault = byId.get(2)?.result?.tools || [];
    const dispDefault = toolsDefault.find((t) => t.name === "web_ai_dispatch");
    const statDefault = toolsDefault.find((t) => t.name === "web_ai_status");
    assert.equal(dispDefault?._meta?.ui?.resourceUri, "ui://web-ai-research/subagent-card.html");
    assert.equal(statDefault?._meta?.ui?.resourceUri, "ui://web-ai-research/subagent-card.html");

    // 3. app_set_ui_prefs(false) response + disk persistence
    const setOffRes = byId.get(3)?.result;
    assert.equal(setOffRes?.structuredContent?.ok, true);
    assert.equal(setOffRes?.structuredContent?.ui_prefs?.inline_card, false);
    assert.equal(setOffRes?.structuredContent?.ui_prefs?.display_mode, "sidebar");

    // 4. tools/list after inline_card=false removes _meta from dispatch/status while keeping open_web_ai_cockpit
    const toolsOff = byId.get(4)?.result?.tools || [];
    const dispOff = toolsOff.find((t) => t.name === "web_ai_dispatch");
    const statOff = toolsOff.find((t) => t.name === "web_ai_status");
    const cockpitOff = toolsOff.find((t) => t.name === "open_web_ai_cockpit");
    assert.equal(dispOff?._meta, undefined);
    assert.equal(statOff?._meta, undefined);
    assert.equal(cockpitOff?._meta?.ui?.resourceUri, "ui://web-ai-research/cockpit.html");
    assert.ok(Array.isArray(cockpitOff?._meta?.["com.google.antigravity/ui"]?.entrypoints));

    // 5. app_set_ui_prefs(true) restores _meta
    const setOnRes = byId.get(5)?.result;
    assert.equal(setOnRes?.structuredContent?.ok, true);
    assert.equal(setOnRes?.structuredContent?.ui_prefs?.inline_card, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpStateDir, "ui-prefs.json"), "utf8"));
    assert.equal(persisted.inline_card, true);

    const toolsRestored = byId.get(6)?.result?.tools || [];
    const dispRestored = toolsRestored.find((t) => t.name === "web_ai_dispatch");
    assert.equal(dispRestored?._meta?.ui?.resourceUri, "ui://web-ai-research/subagent-card.html");
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});
