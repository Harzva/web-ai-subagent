import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ADAPTER_SCHEMA_VERSION,
  validateAdapter,
  defineAdapter,
  validateAllAdapters,
  loadExternalAdapters,
  ADAPTERS,
} from "../src/adapters/index.mjs";
import { TEMPLATE_ADAPTER } from "../src/adapters/template.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(SKILL_ROOT, "bin", "cli.mjs");

test("ADAPTER_SCHEMA_VERSION is 1.0, validateAllAdapters passes 3/3 built-ins, and TEMPLATE_ADAPTER passes validateAdapter", () => {
  assert.equal(ADAPTER_SCHEMA_VERSION, "1.0");

  const report = validateAllAdapters();
  assert.equal(report.ok, true);
  assert.ok(report.results.length >= 3);
  for (const name of ["gemini", "chatgpt", "deepseek"]) {
    const entry = report.results.find((r) => r.provider === name);
    assert.ok(entry, `expected built-in adapter ${name}`);
    assert.equal(entry.ok, true, `built-in ${name} errors: ${JSON.stringify(entry.errors)}`);
    assert.deepEqual(entry.errors, []);
  }

  const tplCheck = validateAdapter(TEMPLATE_ADAPTER);
  assert.equal(tplCheck.ok, true, `TEMPLATE_ADAPTER errors: ${JSON.stringify(tplCheck.errors)}`);
  assert.equal(tplCheck.schemaVersion, "1.0");
  assert.deepEqual(tplCheck.errors, []);
});

test("validateAdapter rejects invalid provider slug, missing required slots, invalid regex, and hardcoded personal paths", () => {
  // Invalid provider slug
  const badSlug = validateAdapter({
    ...TEMPLATE_ADAPTER,
    provider: "Bad Provider!",
  });
  assert.equal(badSlug.ok, false);
  assert.ok(badSlug.errors.some((e) => /provider/i.test(e)));

  // Missing required selector slots
  const missingSlots = validateAdapter({
    ...TEMPLATE_ADAPTER,
    provider: "valid_slug",
    selectors: {
      composer: [{ id: "c1", tier: 1, css: "textarea" }],
    },
  });
  assert.equal(missingSlots.ok, false);
  assert.ok(missingSlots.errors.some((e) => /sendBtn|stopBtn|turnContainer/i.test(e)));

  // Invalid regex in conversationUrlRegex
  const badRegex = validateAdapter({
    ...TEMPLATE_ADAPTER,
    provider: "valid_slug",
    conversationUrlRegex: "[unclosed-group",
  });
  assert.equal(badRegex.ok, false);
  assert.ok(badRegex.errors.some((e) => /regex|conversationUrlRegex/i.test(e)));

  // Hardcoded local personal path leak
  const leakedPath = validateAdapter({
    ...TEMPLATE_ADAPTER,
    provider: "valid_slug",
    displayName: "Leaked " + "/Users/" + "alice/secret",
  });
  assert.equal(leakedPath.ok, false);
  assert.ok(leakedPath.errors.some((e) => /path|hardcoded|personal|local/i.test(e)));

  // defineAdapter throws on invalid spec
  assert.throws(() => defineAdapter({ provider: "INVALID!", url: "http://insecure.example.com" }));
});

test("loadExternalAdapters loads a valid custom .mjs adapter and cleanly skips an invalid .mjs file", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-ext-adapters-"));
  const customProvider = `mock_kimi_${Date.now().toString(36)}`;
  const contractUrl = `file://${path.join(SKILL_ROOT, "src", "adapters", "contract.mjs")}`;

  try {
    const validFile = path.join(tmpDir, `${customProvider}.mjs`);
    fs.writeFileSync(
      validFile,
      `
      import { defineAdapter } from ${JSON.stringify(contractUrl)};
      export default defineAdapter({
        provider: ${JSON.stringify(customProvider)},
        displayName: "Mock Community Agent",
        url: "https://example.com/chat",
        supportedModes: ["standard"],
        timing: { defaultTimeoutSec: 120 },
        selectors: {
          composer: [{ id: "m.c", tier: 1, css: "textarea" }],
          sendBtn: [{ id: "m.s", tier: 1, css: "button.send" }],
          stopBtn: [{ id: "m.st", tier: 1, css: "button.stop" }],
          turnContainer: [{ id: "m.tc", tier: 1, css: ".assistant" }],
          turnContent: [{ id: "m.tco", tier: 1, css: ".markdown" }],
          actionBar: [{ id: "m.ab", tier: 1, css: ".actions" }],
          copyBtn: [{ id: "m.cp", tier: 1, css: "button.copy" }],
        },
      });
      `,
      "utf8"
    );

    const invalidFile = path.join(tmpDir, "broken-adapter.mjs");
    fs.writeFileSync(
      invalidFile,
      `export default { provider: "BROKEN!", url: "http://not-https.local", selectors: {} };\n`,
      "utf8"
    );

    const res = await loadExternalAdapters({ dir: tmpDir });
    assert.ok(res.loaded.some((x) => (typeof x === "string" ? x === customProvider : x.provider === customProvider)));
    assert.ok(res.skipped.length >= 1, `expected broken-adapter.mjs in skipped, got ${JSON.stringify(res)}`);
    assert.ok(ADAPTERS[customProvider], "expected custom adapter registered into ADAPTERS");
  } finally {
    delete ADAPTERS[customProvider];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI adapters list --json and adapters validate work for built-ins, template.mjs (exit 0), and invalid file (exit 2)", () => {
  const listRes = spawnSync(process.execPath, [CLI_PATH, "adapters", "list", "--json"], {
    encoding: "utf8",
  });
  assert.equal(listRes.status, 0, listRes.stderr);
  const listJson = JSON.parse(listRes.stdout);
  assert.equal(listJson.ok, true);
  assert.ok(listJson.adapters.some((a) => a.provider === "gemini" && a.valid === true));
  assert.ok(listJson.adapters.some((a) => a.provider === "chatgpt" && a.valid === true));
  assert.ok(listJson.adapters.some((a) => a.provider === "deepseek" && a.valid === true));

  const valTplRes = spawnSync(
    process.execPath,
    [CLI_PATH, "adapters", "validate", path.join(SKILL_ROOT, "src", "adapters", "template.mjs"), "--json"],
    { encoding: "utf8" }
  );
  assert.equal(valTplRes.status, 0, valTplRes.stderr);
  const valTplJson = JSON.parse(valTplRes.stdout);
  assert.equal(valTplJson.ok, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "war-bad-cli-adapter-"));
  try {
    const badPath = path.join(tmpDir, "bad.mjs");
    fs.writeFileSync(badPath, `export default { provider: "BAD SLUG", selectors: {} };\n`, "utf8");
    const valBadRes = spawnSync(process.execPath, [CLI_PATH, "adapters", "validate", badPath, "--json"], {
      encoding: "utf8",
    });
    assert.equal(valBadRes.status, 2);
    const valBadJson = JSON.parse(valBadRes.stdout);
    assert.equal(valBadJson.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
