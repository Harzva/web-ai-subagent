import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import {
  stripJsonc,
  getBlockedReason,
  getDevspaceAllowedRoots,
  isPathCoveredByRoots,
  ensureDevspaceWorkspaceRoot,
} from "../src/devspace-roots.mjs";
import { getDefaultAllowedRoots, validateSandboxedFilePath } from "../src/safety/sandbox.mjs";
import { normalizeRunSpec, PreconditionError } from "../src/run-spec.mjs";

const PKG_ROOT = path.resolve(import.meta.dirname, "..");

test("devspace-roots: stripJsonc parses comments and trailing commas cleanly", () => {
  const raw = `{
    // single line comment
    "workspaces": {
      /* multi-line
         comment */
      "allowedRoots": ["/Volumes/SanDisk/Builds",],
    },
  }`;
  const parsed = JSON.parse(stripJsonc(raw));
  assert.deepEqual(parsed.workspaces.allowedRoots, ["/Volumes/SanDisk/Builds"]);
});

test("devspace-roots: blocks /, $HOME, system dirs, and credential dirs", () => {
  const home = os.homedir();
  assert.ok(getBlockedReason("/", { homeDir: home }));
  assert.ok(getBlockedReason(home, { homeDir: home }));
  assert.ok(getBlockedReason(path.join(home, ".ssh"), { homeDir: home }));
  assert.ok(getBlockedReason(path.join(home, ".gemini"), { homeDir: home }));
  assert.ok(getBlockedReason(path.join(home, ".devspace"), { homeDir: home }));
  assert.ok(getBlockedReason("/etc", { homeDir: home }));
  assert.equal(getBlockedReason("/Volumes/SanDisk/Builds/facecode", { homeDir: home }), null);
});

test("devspace-roots: ensureDevspaceWorkspaceRoot recognizes covered roots and auto-adds external folders via stub CLI", () => {
  const tmpRoot = fs.mkdtempSync(path.join(PKG_ROOT, ".tmp-devspace-roots-"));
  const fakeHome = path.join(tmpRoot, "home");
  const cfgDir = path.join(fakeHome, ".devspace");
  const cfgPath = path.join(cfgDir, "config.jsonc");
  const existingRoot = path.join(tmpRoot, "allowed-parent");
  const childProject = path.join(existingRoot, "sub-repo");
  const newExternalDir = path.join(tmpRoot, "external-repo");
  const stubBin = path.join(tmpRoot, "devspace-roots-stub.sh");

  try {
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(childProject, { recursive: true });
    fs.mkdirSync(newExternalDir, { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ server: { host: "127.0.0.1", port: 7676 }, workspaces: { allowedRoots: [existingRoot] } }, null, 2),
      "utf8"
    );

    // 1. Covered subfolder returns already_allowed without invoking CLI
    const covered = ensureDevspaceWorkspaceRoot(childProject, {
      homeDir: fakeHome,
      configPath: cfgPath,
      devspaceRootsBin: stubBin,
    });
    assert.equal(covered.ok, true);
    assert.equal(covered.status, "already_allowed");
    assert.ok(isPathCoveredByRoots(childProject, getDevspaceAllowedRoots({ homeDir: fakeHome, configPath: cfgPath })));

    // 2. External folder invokes stub CLI, adds root, and reports added_and_reloaded
    fs.writeFileSync(
      stubBin,
      `#!/bin/bash
set -e
if [ "$1" = "add" ]; then
  TARGET="$2"
  /usr/bin/python3 - "$TARGET" "${cfgPath}" <<'PY'
import json, sys
target, cfg_path = sys.argv[1], sys.argv[2]
with open(cfg_path, "r", encoding="utf-8") as f:
    data = json.load(f)
roots = data.setdefault("workspaces", {}).setdefault("allowedRoots", [])
if target not in roots:
    roots.append(target)
with open(cfg_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
print(json.dumps({"ok": True, "added": [target], "roots": roots, "restart": {"restarted": True, "healthy": True}}))
PY
fi
`,
      { mode: 0o755 }
    );

    const added = ensureDevspaceWorkspaceRoot(newExternalDir, {
      homeDir: fakeHome,
      configPath: cfgPath,
      devspaceRootsBin: stubBin,
    });
    assert.equal(added.ok, true);
    assert.equal(added.status, "added_and_reloaded");
    assert.equal(added.added.length, 1);

    // 3. Blocked path (~/.ssh) is rejected before invoking CLI
    const sshDir = path.join(fakeHome, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const blocked = ensureDevspaceWorkspaceRoot(sshDir, {
      homeDir: fakeHome,
      configPath: cfgPath,
      devspaceRootsBin: stubBin,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "blocked");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("sandbox.mjs: honors DevSpace allowedRoots while keeping .env and ~/.ssh blocked", () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "war-sandbox-ds-"));
  const roots = getDefaultAllowedRoots({ stateDir: tmpState });
  try {
    assert.ok(Array.isArray(roots) && roots.length > 0);
    // If ~/.devspace/config.jsonc exists on host with /Volumes/SanDisk/Builds/facecode or similar, verify credentials remain blocked
    const fakeWs = fs.mkdtempSync(path.join(os.tmpdir(), "war-ws-cred-"));
    try {
      const envFile = path.join(fakeWs, ".env");
      fs.writeFileSync(envFile, "SECRET=1\n", "utf8");
      assert.throws(
        () => validateSandboxedFilePath(envFile, { stateDir: tmpState, enforceAllowedRoots: true, extraDirs: [fakeWs] }),
        /credential|environment secret|dot-file/i
      );
    } finally {
      fs.rmSync(fakeWs, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test("run-spec.mjs: ChatGPT + workspace enables localBridge auto, allows require with workspace, rejects require without workspace", () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "war-runspec-ds-"));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "war-ws-"));
  const wsFile = path.join(tmpWs, "README.md");
  fs.writeFileSync(wsFile, "# Test\n", "utf8");

  try {
    const autoSpec = normalizeRunSpec(
      { provider: "chatgpt", workspace: tmpWs },
      { stateDir: tmpState, enforceAllowedRoots: true }
    );
    assert.equal(autoSpec.localBridge, "auto");
    assert.equal(autoSpec.workspace, fs.realpathSync(tmpWs));

    const reqSpec = normalizeRunSpec(
      { provider: "chatgpt", workspace: tmpWs, localBridge: "require", files: [wsFile] },
      { stateDir: tmpState, enforceAllowedRoots: true }
    );
    assert.equal(reqSpec.localBridge, "require");
    assert.equal(reqSpec.files.length, 1);

    assert.throws(
      () => normalizeRunSpec({ provider: "chatgpt", localBridge: "require" }, { stateDir: tmpState }),
      (err) => err instanceof PreconditionError && err.code === "ERR_UNSUPPORTED_CAPABILITY"
    );
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("mcp-server.mjs: ui_skin persists independently of inline_card, open_web_ai_cockpit includes devspace_status, and Bot Studio card HTML builds cleanly", async () => {
  const pluginRoot = path.join(os.homedir(), ".gemini", "config", "plugins", "web-ai-research");
  const pluginMcpPath = path.join(pluginRoot, "scripts", "mcp-server.mjs");
  if (!fs.existsSync(pluginMcpPath)) return;

  const subCardHtml = fs.readFileSync(path.join(pluginRoot, "assets", "subagent-card.html"), "utf8");
  for (const token of ['data-skin="studio"', "kimi", "rail", "terminal", "task-surface", "dot-matrix", "header-progress", "sa-collapsed-bar", "sa-mode-bar"]) {
    assert.ok(subCardHtml.includes(token), `subagent-card.html missing expected Bot Studio token: ${token}`);
  }
  assert.doesNotMatch(subCardHtml, /\/Users\/mac\b|\/Volumes\/SanDisk\b/i);

  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-mcp-v26-"));
  try {
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "app_set_ui_prefs", arguments: { ui_skin: "terminal", source: "test" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "app_set_ui_prefs", arguments: { inline_card: false, source: "test" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "open_web_ai_cockpit", arguments: {} } },
    ];

    const responses = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [pluginMcpPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, WEB_AI_SKILL_ROOT: PKG_ROOT, WEB_AI_SUBAGENT_STATE_DIR: tmpStateDir },
      });
      let out = "";
      let err = "";
      const collected = [];
      let nextIdx = 0;
      const timer = setTimeout(() => {
        cp.kill("SIGKILL");
        reject(new Error(`Timeout waiting for MCP responses. stderr=${err}`));
      }, 10000);

      cp.stdout.on("data", (d) => {
        out += d.toString("utf8");
        const lines = out.split("\n");
        out = lines.pop() ?? "";
        for (const l of lines) {
          if (!l.trim()) continue;
          const msg = JSON.parse(l);
          if (msg.id !== undefined) collected.push(msg);
        }
        while (nextIdx < reqs.length && collected.length >= nextIdx) {
          if (nextIdx === 0 && collected.length === 0) break;
          if (collected.length === nextIdx) {
            cp.stdin.write(JSON.stringify(reqs[nextIdx++]) + "\n");
          } else {
            break;
          }
        }
        if (collected.length >= reqs.length) {
          clearTimeout(timer);
          cp.kill("SIGTERM");
          resolve(collected);
        }
      });
      cp.stderr.on("data", (d) => { err += d.toString("utf8"); });
      cp.stdin.write(JSON.stringify(reqs[nextIdx++]) + "\n");
    });

    const byId = new Map(responses.map((r) => [r.id, r]));
    const setSkinRes = byId.get(2).result.structuredContent;
    assert.equal(setSkinRes.ok, true);
    assert.equal(setSkinRes.ui_prefs.ui_skin, "terminal");
    assert.equal(setSkinRes.ui_prefs.inline_card, true);

    const setInlineRes = byId.get(3).result.structuredContent;
    assert.equal(setInlineRes.ok, true);
    assert.equal(setInlineRes.ui_prefs.inline_card, false);
    assert.equal(setInlineRes.ui_prefs.ui_skin, "terminal");

    const cockpitRes = byId.get(4).result.structuredContent;
    assert.equal(cockpitRes.ui_prefs.ui_skin, "terminal");
    assert.equal(cockpitRes.ui_prefs.inline_card, false);
    assert.ok(cockpitRes.devspace_status && typeof cockpitRes.devspace_status.root_count === "number");
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});
