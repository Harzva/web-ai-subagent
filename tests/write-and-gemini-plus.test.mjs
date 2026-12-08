import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ensureStateDirs,
  getJobPaths,
  writeJobState,
  readJobState,
} from "../src/lock-store.mjs";
import { normalizeRunSpec } from "../src/run-spec.mjs";
import { validateAllAdapters } from "../src/adapters/index.mjs";
import { setSafetyMode } from "../src/safety/index.mjs";
import {
  TOOL_CALL_SCHEMA,
  NEW_FILE_SENTINEL,
  buildUnifiedDiff,
  buildWriteApprovalPreview,
  resolveWritableWorkspacePath,
  captureWorkspaceBaseline,
  computeWorkspaceChanges,
  createToolRegistry,
} from "../src/tools/index.mjs";
import { createToolLoopState, evaluateHopOutput } from "../src/tools/loop.mjs";
import {
  parkJobForApproval,
  resolveJobApproval,
} from "../src/tools/approvals.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, "..", "bin", "cli.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolFence(obj) {
  return ["```web-ai-tool-call", JSON.stringify(obj), "```"].join("\n");
}

function initGitWorkspace(ws) {
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "status.txt"), "version=2.3.0\nmode=safe\n", "utf8");
  execFileSync("git", ["add", "status.txt"], { cwd: ws });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: ws });
}

test("v2.4 Gate 1: fs_write and fs_patch are NEVER exposed in none/readonly and exposed with risk=write in write/all", () => {
  const ws = makeTempDir("war-v24-reg-");
  try {
    const regNone = createToolRegistry({ toolsMode: "none", workspace: ws });
    assert.equal(Boolean(regNone.getTool("fs_write")), false);
    assert.equal(Boolean(regNone.getTool("fs_patch")), false);

    const regRo = createToolRegistry({ toolsMode: "readonly", workspace: ws });
    assert.equal(Boolean(regRo.getTool("fs_read")), true);
    assert.equal(Boolean(regRo.getTool("fs_write")), false);
    assert.equal(Boolean(regRo.getTool("fs_patch")), false);

    const regWrite = createToolRegistry({ toolsMode: "write", workspace: ws });
    assert.equal(Boolean(regWrite.getTool("fs_read")), true);
    assert.equal(Boolean(regWrite.getTool("fs_write")), true);
    assert.equal(Boolean(regWrite.getTool("fs_patch")), true);
    assert.equal(regWrite.getTool("fs_write").risk, "write");
    assert.equal(regWrite.getTool("fs_patch").risk, "write");

    const regAll = createToolRegistry({ toolsMode: "all", workspace: ws });
    assert.equal(Boolean(regAll.getTool("fs_write")), true);
    assert.equal(Boolean(regAll.getTool("fs_patch")), true);
    assert.equal(regAll.getTool("fs_write").risk, "write");
    assert.equal(regAll.getTool("fs_patch").risk, "write");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("v2.4 Gate 1: write sandbox blocks .env, .git/config, traversal, sibling prefix, and symlink escapes", () => {
  const parent = makeTempDir("war-v24-sandbox-");
  const ws = path.join(parent, "ws");
  const sibling = path.join(parent, "ws-secret");
  const outside = path.join(parent, "outside.txt");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(outside, "outside\n", "utf8");
  fs.symlinkSync(outside, path.join(ws, "link-file.txt"));
  fs.symlinkSync(sibling, path.join(ws, "link-dir"));

  try {
    const realWs = fs.realpathSync(ws);
    for (const badPath of [
      ".env",
      ".env.production",
      ".git/config",
      ".ssh/id_rsa",
      "keys/server.pem",
      "../outside.txt",
      "../ws-secret/pwn.txt",
      "link-file.txt",
      "link-dir/pwn.txt",
    ]) {
      assert.throws(
        () => resolveWritableWorkspacePath(realWs, badPath),
        (err) => Boolean(err && err.code),
        `Expected write sandbox rejection for ${badPath}`
      );
      assert.throws(
        () => buildWriteApprovalPreview("fs_write", { path: badPath, content: "x\n" }, realWs),
        (err) => Boolean(err && err.code),
        `buildWriteApprovalPreview must reject ${badPath}`
      );
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("v2.4 Gate 1: fs_patch missing target fails fast BEFORE parking; valid fs_write/fs_patch produce Unified Diff and park even in turbo", async () => {
  const stateDir = makeTempDir("war-v24-loop-state-");
  const ws = makeTempDir("war-v24-loop-ws-");
  try {
    ensureStateDirs(stateDir);
    setSafetyMode(stateDir, { mode: "turbo", acceptRisk: true, source: "test" });
    fs.writeFileSync(path.join(ws, "status.txt"), "version=2.3.0\n", "utf8");

    const registry = createToolRegistry({ toolsMode: "write", workspace: ws });
    const loopState = createToolLoopState({
      toolsMode: "write",
      workspace: ws,
      maxToolHops: 4,
    });

    // 1. Missing patch target -> immediate non-mutating error hop, NEVER parks WAITING_HUMAN
    const badPatchMd = makeToolFence({
      schema: TOOL_CALL_SCHEMA,
      hop_nonce: loopState.activeNonce,
      call_id: "c_bad_patch",
      tool: "fs_patch",
      args: { path: "status.txt", target: "NON_EXISTENT_LINE", replacement: "version=2.4.0" },
    });
    const badRes = await evaluateHopOutput({
      markdown: badPatchMd,
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      jobId: "war_gemini_v24_loop_1",
    });
    assert.equal(badRes.action, "continue_hop");
    assert.match(badRes.prompt || "", /PATCH_TARGET_NOT_FOUND|error/i);
    assert.equal(fs.readFileSync(path.join(ws, "status.txt"), "utf8"), "version=2.3.0\n");

    // 2. Valid fs_write for new file -> parks in require_approval with __NEW_FILE__ & Unified Diff (even in turbo!)
    const newFileMd = makeToolFence({
      schema: TOOL_CALL_SCHEMA,
      hop_nonce: loopState.activeNonce,
      call_id: "c_new_file",
      tool: "fs_write",
      args: { path: "release.md", content: "# Release v2.4.0\nReady.\n" },
    });
    const newRes = await evaluateHopOutput({
      markdown: newFileMd,
      loopState,
      registry,
      stateDir,
      provider: "gemini",
      jobId: "war_gemini_v24_loop_1",
    });
    assert.equal(newRes.action, "require_approval");
    assert.equal(newRes.pendingApproval.base_file_hashes["release.md"], NEW_FILE_SENTINEL);
    assert.match(newRes.pendingApproval.preview, /\+# Release v2\.4\.0/);
    assert.equal(fs.existsSync(path.join(ws, "release.md")), false);

    // 3. Valid fs_patch -> parks in require_approval with Unified Diff
    const loopState2 = createToolLoopState({
      toolsMode: "write",
      workspace: ws,
      maxToolHops: 4,
    });
    const goodPatchMd = makeToolFence({
      schema: TOOL_CALL_SCHEMA,
      hop_nonce: loopState2.activeNonce,
      call_id: "c_patch_ok",
      tool: "fs_patch",
      args: { path: "status.txt", target: "version=2.3.0", replacement: "version=2.4.0" },
    });
    const patchRes = await evaluateHopOutput({
      markdown: goodPatchMd,
      loopState: loopState2,
      registry,
      stateDir,
      provider: "gemini",
      jobId: "war_gemini_v24_loop_2",
    });
    assert.equal(patchRes.action, "require_approval");
    assert.match(patchRes.pendingApproval.preview, /-version=2\.3\.0/);
    assert.match(patchRes.pendingApproval.preview, /\+version=2\.4\.0/);
    assert.equal(fs.readFileSync(path.join(ws, "status.txt"), "utf8"), "version=2.3.0\n");

    // Verify deterministic diff helper directly
    const diff = buildUnifiedDiff("status.txt", "version=2.3.0\n", "version=2.4.0\n");
    assert.match(diff, /^--- a\/status\.txt/m);
    assert.match(diff, /^\+\+\+ b\/status\.txt/m);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("v2.4 Gate 1: TOCTOU __NEW_FILE__ collision fails with 409 TOCTOU_HASH_MISMATCH and real Git approve writes 0o644 + workspace_changes", async () => {
  const stateDir = makeTempDir("war-v24-git-state-");
  const ws = makeTempDir("war-v24-git-ws-");
  try {
    ensureStateDirs(stateDir);
    initGitWorkspace(ws);
    const baseline = await captureWorkspaceBaseline(ws);
    assert.equal(baseline.gitAvailable, true);
    assert.ok(baseline.head);

    const registry = createToolRegistry({ toolsMode: "write", workspace: ws });

    // Part A: __NEW_FILE__ TOCTOU collision -> 409 TOCTOU_HASH_MISMATCH
    const jobNew = "war_gemini_v24_toctou_new";
    fs.mkdirSync(getJobPaths(stateDir, jobNew).jobDir, { recursive: true });
    const now = new Date().toISOString();
    writeJobState(stateDir, jobNew, {
      job_id: jobNew,
      provider: "gemini",
      mode: "standard",
      status: "running",
      phase: "streaming",
      tools: "write",
      workspace: ws,
      workspace_baseline: baseline,
      created_at: now,
      updated_at: now,
    });
    const loopNew = createToolLoopState({
      toolsMode: "write",
      workspace: ws,
      maxToolHops: 4,
    });
    const parkNewRes = await evaluateHopOutput({
      markdown: makeToolFence({
        schema: TOOL_CALL_SCHEMA,
        hop_nonce: loopNew.activeNonce,
        call_id: "c_new_race",
        tool: "fs_write",
        args: { path: "race.txt", content: "from-model\n" },
      }),
      loopState: loopNew,
      registry,
      stateDir,
      provider: "gemini",
      jobId: jobNew,
    });
    assert.equal(parkNewRes.action, "require_approval");
    parkJobForApproval(stateDir, jobNew, parkNewRes.pendingApproval);

    // External process creates race.txt while parked -> must fail with 409 TOCTOU_HASH_MISMATCH
    fs.writeFileSync(path.join(ws, "race.txt"), "external-created\n", "utf8");
    await assert.rejects(
      () =>
        resolveJobApproval(stateDir, jobNew, "c_new_race", {
          decision: "approve",
          actor: "test",
          resumeRunner: async () => ({ ok: true }),
        }),
      (err) => err?.code === "TOCTOU_HASH_MISMATCH" && err?.httpStatus === 409
    );
    assert.equal(fs.readFileSync(path.join(ws, "race.txt"), "utf8"), "external-created\n");
    fs.unlinkSync(path.join(ws, "race.txt"));

    // Part B: Real Git workspace approve --yes writes atomically (0o644) and populates workspace_changes
    const jobPatch = "war_gemini_v24_git_patch";
    fs.mkdirSync(getJobPaths(stateDir, jobPatch).jobDir, { recursive: true });
    writeJobState(stateDir, jobPatch, {
      job_id: jobPatch,
      provider: "gemini",
      mode: "standard",
      status: "running",
      phase: "streaming",
      tools: "write",
      workspace: ws,
      workspace_baseline: baseline,
      created_at: now,
      updated_at: now,
    });
    const loopPatch = createToolLoopState({
      toolsMode: "write",
      workspace: ws,
      maxToolHops: 4,
    });
    const parkPatchRes = await evaluateHopOutput({
      markdown: makeToolFence({
        schema: TOOL_CALL_SCHEMA,
        hop_nonce: loopPatch.activeNonce,
        call_id: "c_patch_git",
        tool: "fs_patch",
        args: { path: "status.txt", target: "version=2.3.0", replacement: "version=2.4.0" },
      }),
      loopState: loopPatch,
      registry,
      stateDir,
      provider: "gemini",
      jobId: jobPatch,
    });
    assert.equal(parkPatchRes.action, "require_approval");
    parkJobForApproval(stateDir, jobPatch, parkPatchRes.pendingApproval);

    let resumedPrompt = "";
    const approved = await resolveJobApproval(stateDir, jobPatch, "c_patch_git", {
      decision: "approve",
      actor: "test",
      resumeRunner: async ({ envelope }) => {
        resumedPrompt = envelope?.prompt || "";
        return { ok: true, status: "completed" };
      },
    });
    assert.equal(approved.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, "status.txt"), "utf8"), "version=2.4.0\nmode=safe\n");
    const fileMode = fs.statSync(path.join(ws, "status.txt")).mode & 0o777;
    assert.equal(fileMode, 0o644);
    assert.ok(resumedPrompt.includes("status.txt"));

    const persisted = readJobState(stateDir, jobPatch);
    assert.ok(persisted.workspace_changes);
    assert.equal(persisted.workspace_changes.git_available, true);
    assert.ok(persisted.workspace_changes.modified.includes("status.txt"));
    assert.ok(String(persisted.workspace_changes.diff_stat || "").includes("status.txt"));

    // Also verify computeWorkspaceChanges directly for non-Git workspaces
    const nonGit = makeTempDir("war-v24-nongit-");
    try {
      const ngBase = await captureWorkspaceBaseline(nonGit);
      assert.equal(ngBase.gitAvailable, false);
      const ngChanges = await computeWorkspaceChanges(nonGit, ngBase, [
        { path: "a.txt", is_new_file: true },
        { path: "b.txt", is_new_file: false },
      ]);
      assert.equal(ngChanges.git_available, false);
      assert.deepEqual(ngChanges.created, ["a.txt"]);
      assert.deepEqual(ngChanges.modified, ["b.txt"]);
      assert.equal(ngChanges.write_count, 2);
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("v2.4 Gate 1: gemini-plus normalization, non-Gemini capability rejection (exit 2), and 3/3 adapter validation", () => {
  // 1. normalizeRunSpec: gemini-plus -> provider: "gemini" + geminiPlus: true
  const specPlus = normalizeRunSpec({
    provider: "gemini-plus",
    prompt: "hello",
    geminiTool: "image",
    geminiApps: ["@drive", "docs", "Notebook", "@skill"],
  });
  assert.equal(specPlus.provider, "gemini");
  assert.equal(specPlus.geminiPlus, true);
  assert.equal(specPlus.geminiTool, "image");
  assert.deepEqual(specPlus.geminiApps, ["drive", "docs", "notebook", "skill"]);

  // 2. Reject --gemini-tool / --gemini-app on chatgpt and deepseek
  for (const prov of ["chatgpt", "deepseek"]) {
    assert.throws(
      () => normalizeRunSpec({ provider: prov, prompt: "hello", geminiTool: "canvas" }),
      (err) => err?.code === "ERR_UNSUPPORTED_CAPABILITY" && err?.exitCode === 2
    );
    assert.throws(
      () => normalizeRunSpec({ provider: prov, prompt: "hello", geminiApps: ["drive"] }),
      (err) => err?.code === "ERR_UNSUPPORTED_CAPABILITY" && err?.exitCode === 2
    );
  }

  // CLI exit 2 check on non-Gemini --gemini-tool
  let cliExitCode = 0;
  try {
    execFileSync(process.execPath, [CLI_PATH, "submit", "--provider", "deepseek", "--gemini-tool", "image", "--prompt", "hi", "--json"], {
      stdio: "pipe",
    });
  } catch (err) {
    cliExitCode = err.status;
  }
  assert.equal(cliExitCode, 2);

  // 3. validateAllAdapters() passes 3/3 and exposes Gemini Plus selectors
  const adapterRes = validateAllAdapters();
  assert.equal(adapterRes.ok, true);
  assert.equal(adapterRes.results.length, 3);
  assert.equal(adapterRes.results.every((r) => r.ok && r.errors.length === 0), true);
});
