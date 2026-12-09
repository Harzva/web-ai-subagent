#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import * as lockStore from "../src/lock-store.mjs";
import {
  VALID_PROVIDERS,
  TERMINAL_STATUSES,
  ACTIVE_STATUSES,
  getRealHome,
  resolveStateDir,
  ensureStateDirs,
  generateJobId,
  getJobPaths,
  writeJobState,
  writeTextAtomic,
  readJsonSafe,
  appendEvent,
  patchJobState,
  reapJobIfZombie,
  lookupIdempotentJob,
  saveIdempotency,
  getCircuitBreaker,
  resetCircuitBreaker,
  inspectLocks,
  releaseProviderLock,
  listJobs,
  computeElapsedSec,
} from "../src/lock-store.mjs";
import {
  EXIT_CODES,
  PreconditionError,
  normalizeRunSpec,
  getDefaultAllowedRoots,
} from "../src/run-spec.mjs";
import {
  VALID_DRIVER_KINDS,
  DRIVER_ERROR_CODES,
  normalizeDriverOptions,
} from "../src/drivers/types.mjs";
import {
  VALID_SAFETY_MODES,
  SAFETY_ERROR_CODES,
  TURBO_RISK_ACKNOWLEDGEMENT_TEXT,
} from "../src/safety/types.mjs";
import {
  computeRunTelemetry,
  summarizeTelemetryLedger,
  syncLiteLlmPricingCache,
  getPricingMeta,
} from "../src/telemetry.mjs";
import {
  resolveEgoBrowserBin,
  resolveHandoffAlertBin,
  runResearchJob,
} from "../src/ego-runner.mjs";
import {
  normalizeVerifyLoopOptions,
  runVerifiedClosedLoop,
} from "../src/verify-loop.mjs";
import {
  runAutoAttachSelfHealLoop,
  resolveExplicitWhitelistRoots,
} from "../src/auto-attach.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_PATH = path.resolve(__dirname, "../package.json");

const BOOLEAN_FLAGS = new Set([
  "deep-research",
  "search",
  "task",
  "allow-degraded",
  "accept-risk",
  "headless",
  "continue-last",
  "no-download-artifacts",
  "all",
  "yes",
  "no",
  "abort",
  "clean",
  "json",
  "stream",
  "stream-text",
  "help",
  "version",
  "no-spawn",
  "wechat-alert",
]);

const REPEATABLE_FLAGS = new Set([
  "file",
  "dir",
  "folder",
  "allow-dir",
  "skill",
  "allow-skill",
  "gemini-app",
  "verify-arg",
  "verify-file",
]);
const VALID_ROUTE_MODES = new Set(["new", "auto"]);
const VALID_GEMINI_TOOLS = new Set(["canvas", "image", "video", "music"]);
const VALID_GEMINI_APPS = new Set([
  "skill",
  "drive",
  "docs",
  "sheets",
  "gmail",
  "calendar",
  "keep",
  "tasks",
  "photos",
  "notebook",
  "workspace",
]);

function readPackageMeta() {
  try {
    const raw = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
    return {
      name: raw.name || "web-ai-subagent",
      version: raw.version || "2.5.0",
    };
  } catch {
    return { name: "web-ai-subagent", version: "2.5.0" };
  }
}

function formatUsdEst(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return "~$0.00 est.";
  if (n < 0.01) return `~$${n.toFixed(4)} est.`;
  return `~$${n.toFixed(2)} est.`;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function fail(code, message, extra = {}, exitCode = EXIT_CODES.RUNTIME_ERROR) {
  printJson({
    ok: false,
    error: { code, message },
    ...extra,
  });
  process.exit(exitCode);
}

function failPrecondition(err) {
  printJson({
    ok: false,
    error: {
      code: err?.code || "ERR_UNSUPPORTED_CAPABILITY",
      message: err?.message || String(err),
      category: "PRECONDITION_ERROR",
    },
  });
  process.exit(EXIT_CODES.PRECONDITION_ERROR);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {
    file: [],
    dir: [],
    folder: [],
    "allow-dir": [],
    skill: [],
    "allow-skill": [],
    "gemini-app": [],
    "verify-arg": [],
    "verify-file": [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (REPEATABLE_FLAGS.has(key)) {
          if (!Array.isArray(flags[key])) flags[key] = [];
          flags[key].push(val);
        } else if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = val !== "false" && val !== "0";
        } else {
          flags[key] = val;
        }
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (REPEATABLE_FLAGS.has(key)) {
          if (!Array.isArray(flags[key])) flags[key] = [];
          if (next !== undefined && !next.startsWith("--")) {
            flags[key].push(next);
            i += 1;
          } else if (key === "file" || key === "verify-file") {
            flags[key].push("");
          }
        } else if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || "help", positionals: positionals.slice(1), flags };
}

function printHelp() {
  const pkg = readPackageMeta();
  const help = `${pkg.name} v${pkg.version} — Use logged-in Claude, Gemini, ChatGPT & DeepSeek web subscriptions as zero-API-cost local AI subagents
(CLI aliases: web-ai-subagent | web-ai-research | MCP: web-ai-subagent-mcp)

Usage:
  web-ai-subagent submit --provider <gemini|gemini-plus|chatgpt|deepseek|claude> [--model <name>]
                         [--task | --deep-research | --search]
                         [--thinking <on|low|medium|high|off>]
                         [--gemini-tool <canvas|image|video|music>] [--gemini-app <csv>]
                         [--tools <none|readonly|write|all|csv>] [--workspace <dir>]
                         [--skill <dir>]... [--allow-skill <csv>]...
                         [--max-tool-hops <1..10>] [--tool-config <path>]
                         [--session <ref> | --continue-last] [--topic <key>] [--route <new|auto>]
                         [--no-download-artifacts]
                         [--driver <auto|ego|cdp>] [--cdp-url <url>] [--headless]
                         [--safety <safe|turbo>] [--accept-risk]
                         [--file <path|dir>]... [--dir <dir>]... [--folder <dir>]... [--allow-dir <dir>]...
                         [--auto-attach-paths <auto|off>] [--max-auto-attach-retries <0..3>]
                         [--local-bridge <auto|require|off>]
                         [--on-approval <park|abort>] [--allow-degraded]
                         (--prompt <text> | --prompt-file <path>)
                         [--idempotency-key <key>] [--timeout-sec <n>] [--meta-json <json>]
                         [--state-dir <dir>] [--json]

  web-ai-subagent run --job-id <id> [--stream | --stream-text] [--state-dir <dir>] [--json]
  web-ai-subagent run --provider <gemini|gemini-plus|chatgpt|deepseek> [--model <name>]
                      [--task | --deep-research | --search]
                      [--thinking <on|low|medium|high|off>]
                      [--gemini-tool <canvas|image|video|music>] [--gemini-app <csv>]
                      [--tools <none|readonly|write|all|csv>] [--workspace <dir>]
                      [--skill <dir>]... [--allow-skill <csv>]...
                      [--max-tool-hops <1..10>] [--tool-config <path>]
                      [--session <ref> | --continue-last] [--topic <key>] [--route <new|auto>]
                      [--no-download-artifacts]
                      [--driver <auto|ego|cdp>] [--cdp-url <url>] [--headless]
                      [--safety <safe|turbo>] [--accept-risk]
                      [--file <path>]... [--allow-dir <dir>]...
                      [--local-bridge <auto|require|off>]
                      [--on-approval <park|abort>] [--allow-degraded]
                      [--verify-preset <name> | --verify-bin <cmd> | --verify-script <path>]
                      [--verify-arg <arg>]... [--verify-file <path>]...
                      [--verify-max-rounds <1..5>] [--verify-timeout-sec <5..600>]
                      [--verify-pass-regex <re>] [--verify-fail-regex <re>]
                      [--verify-prompt <text>] [--verify-cwd <dir>]
                      (--prompt <text> | --prompt-file <path>)
                      [--idempotency-key <key>] [--timeout-sec <n>] [--meta-json <json>]
                      [--stream | --stream-text] [--state-dir <dir>] [--json]

  web-ai-subagent loop --provider <p> (--verify-preset <name> | --verify-bin <cmd> | --verify-script <path>)
                       [all \`run\` options above] (--prompt <text> | --prompt-file <path>)

  web-ai-subagent approve <jobId> <callId> (--yes | --no | --abort) [--state-dir <dir>] [--json]
  web-ai-subagent tools list [--tools <none|readonly|write|all|csv>] [--workspace <dir>]
                             [--skill <dir>]... [--allow-skill <csv>]... [--tool-config <path>] [--json]

  web-ai-subagent compare [--providers <gemini,chatgpt,deepseek> | --all]
                          [--model <geminiModel>] [--thinking <on|low|medium|high|off>]
                          [--session <ref> | --continue-last] [--topic <key>] [--route <new|auto>]
                          [--no-download-artifacts]
                          [--driver <auto|ego|cdp>] [--cdp-url <url>] [--headless]
                          [--safety <safe|turbo>] [--accept-risk]
                          [--search | --deep-research] [--file <path>]... [--allow-dir <dir>]...
                          (--prompt <text> | --prompt-file <path>)
                          [--timeout-sec <n>] [--meta-json <json>]
                          [--state-dir <dir>] [--json]

  web-ai-subagent sessions list [--provider <p>] [--topic <key>] [--limit 30] [--state-dir <dir>] [--json]
  web-ai-subagent sessions show <ref> [--state-dir <dir>] [--json]
  web-ai-subagent sessions delete <ref> [--state-dir <dir>] [--json]

  web-ai-subagent adapters list [--adapters-dir <dir>] [--json]
  web-ai-subagent adapters validate [filePath] [--json]

  web-ai-subagent safety status [--state-dir <dir>] [--json]
  web-ai-subagent safety set <safe|turbo> [--accept-risk] [--ttl-min <n>] [--state-dir <dir>] [--json]

  web-ai-subagent ui [--port 3858] [--host 127.0.0.1] [--allow-dir <dir>]... [--state-dir <dir>]
  web-ai-subagent serve [--port 3858] [--host 127.0.0.1] [--allow-dir <dir>]... [--state-dir <dir>]

  web-ai-subagent watch <jobId> [--stream-text] [--state-dir <dir>]
  web-ai-subagent status <jobId> [--state-dir <dir>] [--json]
  web-ai-subagent result <jobId> [--state-dir <dir>] [--json]
  web-ai-subagent list [--limit 20] [--provider <gemini|chatgpt|deepseek>] [--status <s>] [--state-dir <dir>] [--json]
  web-ai-subagent stats [--state-dir <dir>] [--json]
  web-ai-subagent pricing-sync [--url <url>] [--timeout-ms <ms>] [--state-dir <dir>] [--json]
  web-ai-subagent resume --provider <gemini|chatgpt|deepseek> [--state-dir <dir>] [--json]
  web-ai-subagent doctor [--clean] [--allow-dir <dir>]... [--state-dir <dir>] [--json]
  web-ai-subagent --version | -v

Sessions, Downloads, Drivers & Safety:
  --session <ref>          Resume an existing conversation (session_id, conversation_id, URL, or job_id).
  --continue-last          Resume the most recent conversation for the chosen provider.
  --topic <key>            Pin/group conversation by topic key; auto-resumes matching (provider, topic).
  --route new|auto         Default "new". "auto" deterministically routes by CJK/Latin summary overlap.
  --no-download-artifacts  Disable auto-downloading generated files/images to jobs/<jobId>/downloads/.
  --driver auto|ego|cdp    Default "auto": probes Ego Lite first, falls back to Chrome/Edge CDP (127.0.0.1:9222).
  --safety safe|turbo      Default "safe": 30-45s cooldown, 12/h, 50/24h, headless forbidden.
                           "turbo" requires --accept-risk (0s cooldown, 60/h, 250/24h, 30m auto-revert).

Controlled Closed-Loop Verification (run --verify-* / loop):
  --verify-preset <name>   Run a named verifyPresets.<name> entry from --tool-config or ~/.config/web-ai-subagent/tool-bridge.json.
  --verify-bin <cmd>       Host-whitelisted binary to execute after Turn 0 (mutually exclusive with --verify-preset / --verify-script).
  --verify-script <path>   Local shell script to run via /bin/bash (sandbox-validated, mutually exclusive with --verify-preset / --verify-bin).
  --verify-arg <arg>       Repeatable argument appended to the verification command.
  --verify-file <path>     Repeatable QA artifact (image/log) sandbox-validated & auto-attached to each feedback round.
  --verify-max-rounds <n>  Max verification rework rounds (1..5, default: 2).
  --verify-timeout-sec <n> Per-round command timeout in seconds (5..600, default: 300).
  --verify-pass-regex <re> Custom regex marking pass verdict (fail-closed if exit code != 0).
  --verify-fail-regex <re> Custom regex forcing rework verdict (overrides pass regex).
  --verify-prompt <text>   Additional review instructions appended to each verification feedback round.
  --verify-cwd <dir>       Working directory for verification command execution.

Exit Codes:
  0  Completed / OK
  1  Runtime error (browser/DOM/timeout/worker failure)
  2  Precondition error (invalid flags, safety cooldown/quota, session mismatch, disallowed file, bridge unpaired)

Environment:
  WEB_AI_SUBAGENT_STATE_DIR  Override state directory (alias: WEB_AI_RESEARCH_STATE_DIR; default: $XDG_STATE_HOME/web-ai-subagent)
  WEB_AI_DRIVER              Default driver override (auto | ego | cdp)
  WEB_AI_CDP_URL             Default Chrome/Edge CDP endpoint (default: http://127.0.0.1:9222)
  WEB_AI_AUTO_CDP            Set to 0 to disable automatic CDP fallback when driver=auto
  WEB_AI_ADAPTERS_DIR        Optional directory of external ChatAgent adapter (*.mjs) files
  WAR_ALLOWED_ROOTS          Colon-separated extra allowed file roots for local file attachment
  WAR_PRICING_OVERRIDES_JSON Optional JSON overrides for API USD savings estimation rates
`;
  process.stdout.write(help);
}

function resolvePromptFromFlags(flags) {
  if (typeof flags.prompt === "string" && flags.prompt.trim()) {
    return flags.prompt.trim();
  }
  if (typeof flags["prompt-file"] === "string" && flags["prompt-file"].trim()) {
    const p = path.resolve(flags["prompt-file"]);
    if (!fs.existsSync(p)) {
      throw new PreconditionError("PROMPT_FILE_NOT_FOUND", `Prompt file not found: ${p}`);
    }
    const content = fs.readFileSync(p, "utf8").trim();
    if (!content) {
      throw new PreconditionError("EMPTY_PROMPT", `Prompt file is empty: ${p}`);
    }
    return content;
  }
  throw new PreconditionError("MISSING_PROMPT", "Provide --prompt <text> or --prompt-file <path>");
}

function parseMetaJson(raw) {
  if (!raw || raw === true) return null;
  try {
    return JSON.parse(String(raw));
  } catch (err) {
    throw new PreconditionError("INVALID_META_JSON", `Failed to parse --meta-json: ${err.message}`);
  }
}

function getKnownProvidersSet() {
  return new Set([...VALID_PROVIDERS, "deepseek", "claude"]);
}

function validateProvider(provider) {
  const norm = String(provider || "").trim().toLowerCase();
  if (norm === "gemini-plus") return "gemini";
  const known = getKnownProvidersSet();
  if (!norm || !known.has(norm)) {
    throw new PreconditionError(
      "INVALID_PROVIDER",
      `Invalid or missing --provider "${provider || ""}". Expected "gemini", "gemini-plus", "chatgpt", "deepseek", or "claude".`
    );
  }
  return norm;
}

function validateDriverSafetyAndSessionFlags(flags) {
  const rawDriver = flags.driver === true ? "" : flags.driver;
  const rawCdpUrl = flags["cdp-url"] === true ? "" : flags["cdp-url"];
  const normalizedDriver = normalizeDriverOptions({
    driver: rawDriver,
    cdpUrl: rawCdpUrl,
    headless: Boolean(flags.headless),
  });
  if (!VALID_DRIVER_KINDS.has(normalizedDriver.driver)) {
    throw new PreconditionError(
      DRIVER_ERROR_CODES.INVALID_DRIVER,
      `Invalid --driver "${normalizedDriver.driver}". Expected "auto", "ego", or "cdp".`
    );
  }
  if (normalizedDriver.cdpUrl) {
    try {
      const u = new URL(normalizedDriver.cdpUrl);
      if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) {
        throw new Error("unsupported protocol");
      }
    } catch {
      throw new PreconditionError(
        DRIVER_ERROR_CODES.INVALID_CDP_URL,
        `Invalid --cdp-url "${normalizedDriver.cdpUrl}". Expected http(s):// or ws(s):// URL.`
      );
    }
  }

  let safety = null;
  if (flags.safety !== undefined && flags.safety !== null && flags.safety !== false) {
    const val = flags.safety === true ? "" : String(flags.safety).trim().toLowerCase();
    if (!VALID_SAFETY_MODES.has(val)) {
      throw new PreconditionError(
        SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
        `Invalid --safety "${val}". Expected "safe" or "turbo".`
      );
    }
    safety = val;
  }

  const acceptRisk = Boolean(flags["accept-risk"]);
  if (safety === "turbo" && !acceptRisk) {
    throw new PreconditionError(
      SAFETY_ERROR_CODES.TURBO_RISK_ACK_REQUIRED,
      `${TURBO_RISK_ACKNOWLEDGEMENT_TEXT} Pass --accept-risk to confirm.`
    );
  }

  let route = "new";
  if (flags.route !== undefined && flags.route !== null && flags.route !== false) {
    const r = flags.route === true ? "" : String(flags.route).trim().toLowerCase();
    if (!VALID_ROUTE_MODES.has(r)) {
      throw new PreconditionError(
        "INVALID_ROUTE_MODE",
        `Invalid --route "${r}". Expected "new" or "auto".`
      );
    }
    route = r;
  }

  const session = typeof flags.session === "string" && flags.session.trim() ? flags.session.trim() : null;
  const continueLast = Boolean(flags["continue-last"]);
  const topic = typeof flags.topic === "string" && flags.topic.trim() ? flags.topic.trim() : null;
  const downloadArtifacts = flags["no-download-artifacts"]
    ? false
    : flags["download-artifacts"] === "false" || flags["download-artifacts"] === "0"
      ? false
      : true;

  const rawTools = flags.tools === true ? "" : flags.tools;
  const tools =
    rawTools !== undefined && rawTools !== null && String(rawTools).trim() !== ""
      ? String(rawTools).trim()
      : "none";
  const workspace = typeof flags.workspace === "string" && flags.workspace.trim() ? flags.workspace.trim() : null;
  const skillDirs = Array.isArray(flags.skill)
    ? flags.skill.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const allowSkills = Array.isArray(flags["allow-skill"])
    ? flags["allow-skill"]
        .flatMap((entry) => String(entry || "").split(","))
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  let maxToolHops = 4;
  if (flags["max-tool-hops"] !== undefined && flags["max-tool-hops"] !== null && flags["max-tool-hops"] !== false) {
    const parsedHops = Number(flags["max-tool-hops"]);
    if (!Number.isInteger(parsedHops) || parsedHops < 1 || parsedHops > 10) {
      throw new PreconditionError(
        "INVALID_MAX_TOOL_HOPS",
        `Invalid --max-tool-hops "${flags["max-tool-hops"]}". Expected integer between 1 and 10.`
      );
    }
    maxToolHops = parsedHops;
  }
  const toolConfig = typeof flags["tool-config"] === "string" && flags["tool-config"].trim()
    ? flags["tool-config"].trim()
    : null;

  const rawProvider = String(flags.provider || "").trim().toLowerCase();
  const isGeminiPlusAlias = rawProvider === "gemini-plus";

  let geminiTool = null;
  if (flags["gemini-tool"] !== undefined && flags["gemini-tool"] !== null && flags["gemini-tool"] !== false) {
    const gt = flags["gemini-tool"] === true ? "" : String(flags["gemini-tool"]).trim().toLowerCase();
    if (!VALID_GEMINI_TOOLS.has(gt)) {
      throw new PreconditionError(
        "INVALID_GEMINI_TOOL",
        `Invalid --gemini-tool "${gt}". Expected one of: canvas, image, video, music.`
      );
    }
    geminiTool = gt;
  }

  const geminiApps = [];
  if (Array.isArray(flags["gemini-app"])) {
    for (const entry of flags["gemini-app"]) {
      for (const rawApp of String(entry || "").split(",")) {
        const app = rawApp.trim().toLowerCase().replace(/^@/, "");
        if (!app) continue;
        if (!VALID_GEMINI_APPS.has(app)) {
          throw new PreconditionError(
            "INVALID_GEMINI_APP",
            `Invalid --gemini-app "${rawApp}". Expected one of: ${Array.from(VALID_GEMINI_APPS).join(", ")}.`
          );
        }
        if (!geminiApps.includes(app)) geminiApps.push(app);
      }
    }
  }

  const geminiPlus = Boolean(isGeminiPlusAlias || geminiTool || geminiApps.length > 0);
  if ((geminiTool || geminiApps.length > 0) && rawProvider && rawProvider !== "gemini" && rawProvider !== "gemini-plus") {
    throw new PreconditionError(
      "ERR_UNSUPPORTED_CAPABILITY",
      `--gemini-tool and --gemini-app are only supported for provider "gemini" / "gemini-plus" (received "${rawProvider}").`
    );
  }

  if (tools.toLowerCase() !== "none" && workspace) {
    const resolvedWs = path.resolve(workspace);
    const homeDir = path.resolve(os.homedir());
    if (resolvedWs === path.parse(resolvedWs).root || resolvedWs === homeDir) {
      throw new PreconditionError(
        "FORBIDDEN_WORKSPACE_ROOT",
        `Refusing unsafe --workspace root "${resolvedWs}". Choose a specific project directory.`
      );
    }
  }

  return {
    driver: normalizedDriver.driver,
    cdpUrl: normalizedDriver.cdpUrl,
    headless: normalizedDriver.allowHeadless,
    safety,
    acceptRisk,
    session,
    continueLast,
    topic,
    route,
    downloadArtifacts,
    tools,
    workspace,
    skillDirs,
    allowSkills,
    maxToolHops,
    toolConfig,
    geminiPlus,
    geminiTool,
    geminiApps,
    normalizedProvider: isGeminiPlusAlias ? "gemini" : flags.provider,
  };
}

function buildValidatedSpec(stateDir, flags, promptForScan = "") {
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];
  const allowedRoots = getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs });
  const extra = validateDriverSafetyAndSessionFlags(flags);
  const rawDirs = [
    ...(Array.isArray(flags.dir) ? flags.dir : []),
    ...(Array.isArray(flags.folder) ? flags.folder : []),
  ].filter(Boolean);

  const spec = normalizeRunSpec(
    {
      provider: extra.normalizedProvider,
      deepResearch: Boolean(flags["deep-research"]),
      task: Boolean(flags.task),
      search: Boolean(flags.search),
      mode: typeof flags.mode === "string" ? flags.mode : undefined,
      model: typeof flags.model === "string" ? flags.model : undefined,
      thinking: flags.thinking === true ? "" : flags.thinking,
      localBridge: flags["local-bridge"] === true ? "" : flags["local-bridge"],
      onApproval: flags["on-approval"] === true ? "" : flags["on-approval"],
      allowDegraded: Boolean(flags["allow-degraded"]),
      driver: extra.driver,
      cdpUrl: extra.cdpUrl,
      safety: extra.safety,
      acceptRisk: extra.acceptRisk,
      headless: extra.headless,
      session: extra.session,
      continueLast: extra.continueLast,
      topic: extra.topic,
      route: extra.route,
      downloadArtifacts: extra.downloadArtifacts,
      tools: extra.tools,
      workspace: extra.workspace,
      skillDirs: extra.skillDirs,
      allowSkills: extra.allowSkills,
      maxToolHops: extra.maxToolHops,
      toolConfig: extra.toolConfig,
      geminiPlus: extra.geminiPlus,
      geminiTool: extra.geminiTool,
      geminiApps: extra.geminiApps,
      files: Array.isArray(flags.file) ? flags.file : [],
      dirs: rawDirs,
      allowDirs,
      autoAttachPaths: flags["auto-attach-paths"],
      maxAutoAttachRetries: flags["max-auto-attach-retries"],
      prompt: promptForScan,
      timeoutSec: flags["timeout-sec"],
      source: typeof flags.source === "string" ? flags.source : "cli",
    },
    {
      stateDir,
      isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
      enforceAllowedRoots: allowDirs.length > 0,
      allowedRoots,
      extraDirs: allowDirs,
      prompt: promptForScan,
    }
  );

  return {
    ...spec,
    driver: spec.driver || extra.driver,
    cdpUrl: spec.cdpUrl ?? extra.cdpUrl ?? null,
    safety: spec.safety ?? extra.safety ?? null,
    acceptRisk: Boolean(spec.acceptRisk ?? extra.acceptRisk),
    headless: Boolean(spec.headless ?? extra.headless),
    session: spec.session ?? extra.session ?? null,
    continueLast: Boolean(spec.continueLast ?? extra.continueLast),
    topic: spec.topic ?? extra.topic ?? null,
    route: spec.route || extra.route || "new",
    downloadArtifacts: spec.downloadArtifacts !== undefined ? Boolean(spec.downloadArtifacts) : extra.downloadArtifacts,
    tools: spec.tools ?? extra.tools ?? "none",
    workspace: spec.workspace ?? extra.workspace ?? null,
    skillDirs: Array.isArray(spec.skillDirs) ? spec.skillDirs : extra.skillDirs,
    allowSkills: Array.isArray(spec.allowSkills) ? spec.allowSkills : extra.allowSkills,
    maxToolHops: Number.isInteger(spec.maxToolHops) ? spec.maxToolHops : extra.maxToolHops,
    toolConfig: spec.toolConfig ?? extra.toolConfig ?? null,
    geminiPlus: Boolean(spec.geminiPlus ?? extra.geminiPlus),
    geminiTool: spec.geminiTool ?? extra.geminiTool ?? null,
    geminiApps: Array.isArray(spec.geminiApps) ? spec.geminiApps : extra.geminiApps,
  };
}

function buildApprovalCommand(jobId, pendingApproval) {
  if (!jobId || !pendingApproval || !pendingApproval.call_id) return null;
  return `web-ai-subagent approve ${jobId} ${pendingApproval.call_id} --yes|--no|--abort`;
}

function formatStatusResponse(state) {
  const savedUsd =
    typeof state.saved_usd_est === "number"
      ? state.saved_usd_est
      : typeof state.telemetry_summary?.saved_usd_est === "number"
        ? state.telemetry_summary.saved_usd_est
        : null;
  const toolHops = Array.isArray(state.tool_hops) ? state.tool_hops : [];
  const pendingApproval = state.pending_approval || null;
  const approvalCommand = buildApprovalCommand(state.job_id, pendingApproval);
  return {
    ok: true,
    job_id: state.job_id,
    provider: state.provider,
    mode: state.mode,
    model: state.model || null,
    model_active: state.model_active || null,
    thinking: state.thinking || null,
    thinking_active: state.thinking_active || null,
    driver: state.driver || "auto",
    driver_active: state.driver_active || state.driver_kind || null,
    cdp_url: state.cdp_url || null,
    safety: state.safety || state.safety_mode || null,
    headless: Boolean(state.headless),
    tools: state.tools || "none",
    workspace: state.workspace || null,
    max_tool_hops: Number.isInteger(state.max_tool_hops) ? state.max_tool_hops : 4,
    tool_hops: toolHops,
    hop_count: Number(state.hop_count ?? toolHops.length) || 0,
    redactions_count: Number(state.redactions_count || 0),
    pending_approval: pendingApproval,
    approval_command: approvalCommand,
    workspace_changes: state.workspace_changes || null,
    gemini_plus: Boolean(state.gemini_plus),
    gemini_tool: state.gemini_tool || null,
    gemini_apps: Array.isArray(state.gemini_apps) ? state.gemini_apps : [],
    session_ref: state.session_ref || null,
    continue_last: Boolean(state.continue_last),
    topic: state.topic || state.session?.topic || null,
    route: state.route || "new",
    download_artifacts: state.download_artifacts !== false,
    session: state.session || null,
    downloaded_files: Array.isArray(state.downloaded_files) ? state.downloaded_files : [],
    files: Array.isArray(state.files) ? state.files : [],
    dirs: Array.isArray(state.dirs) ? state.dirs : [],
    mounted_dirs: Array.isArray(state.mounted_dirs) ? state.mounted_dirs : [],
    auto_attach_paths: state.auto_attach_paths || "auto",
    max_auto_attach_retries: Number.isInteger(state.max_auto_attach_retries) ? state.max_auto_attach_retries : 1,
    auto_attach: state.auto_attach || null,
    local_bridge: state.local_bridge || null,
    local_bridge_status: state.local_bridge_status || null,
    local_bridge_device: state.local_bridge_device || null,
    on_approval: state.on_approval || null,
    allow_degraded: Boolean(state.allow_degraded),
    source: state.source || "cli",
    status: state.status,
    phase: state.phase || state.status,
    elapsed_sec: computeElapsedSec(state),
    saved_usd_est: savedUsd,
    heartbeat_at: state.heartbeat_at || null,
    needs_human_reason: state.needs_human_reason || null,
    error: state.error || null,
    artifacts: state.artifacts || {},
    meta: state.meta || null,
    created_at: state.created_at || null,
    completed_at: state.completed_at || null,
  };
}

function getExitCodeForJobState(state) {
  if (!state) return EXIT_CODES.RUNTIME_ERROR;
  if (state.status === "completed") return EXIT_CODES.OK;
  if (
    state.status === "failed_precondition" ||
    state.error?.category === "PRECONDITION_ERROR"
  ) {
    return EXIT_CODES.PRECONDITION_ERROR;
  }
  return EXIT_CODES.RUNTIME_ERROR;
}

function appendVerifyCliFlags(workerArgs, flags = {}) {
  const pushStr = (flagName) => {
    const val = typeof flags[flagName] === "string" ? flags[flagName].trim() : "";
    if (val) workerArgs.push(`--${flagName}`, val);
  };
  pushStr("verify-preset");
  pushStr("verify-script");
  pushStr("verify-bin");
  pushStr("verify-max-rounds");
  pushStr("verify-timeout-sec");
  pushStr("verify-pass-regex");
  pushStr("verify-fail-regex");
  pushStr("verify-prompt");
  pushStr("verify-cwd");
  pushStr("tool-config");
  if (Array.isArray(flags["verify-arg"])) {
    for (const a of flags["verify-arg"]) {
      if (a !== undefined && a !== null && String(a) !== "") {
        workerArgs.push("--verify-arg", String(a));
      }
    }
  }
  if (Array.isArray(flags["verify-file"])) {
    for (const f of flags["verify-file"]) {
      if (typeof f === "string" && f.trim()) {
        workerArgs.push("--verify-file", f.trim());
      }
    }
  }
  if (Array.isArray(flags["allow-dir"])) {
    for (const d of flags["allow-dir"]) {
      if (typeof d === "string" && d.trim()) {
        workerArgs.push("--allow-dir", d.trim());
      }
    }
  }
}

function createInitialJob(
  stateDir,
  {
    spec,
    prompt,
    idempotencyKey,
    meta,
    verifyLoop = null,
    status = "queued",
    phase = "queued",
    error = null,
  }
) {
  ensureStateDirs(stateDir);
  const {
    provider,
    mode,
    model,
    thinking,
    driver = "auto",
    cdpUrl = null,
    safety = null,
    acceptRisk = false,
    headless = false,
    session = null,
    continueLast = false,
    topic = null,
    route = "new",
    downloadArtifacts = true,
    tools = "none",
    workspace = null,
    skillDirs = [],
    allowSkills = [],
    maxToolHops = 4,
    toolConfig = null,
    geminiPlus = false,
    geminiTool = null,
    geminiApps = [],
    filePaths,
    dirs = [],
    mountedDirs = [],
    allowDirs = [],
    autoAttachPaths = "auto",
    maxAutoAttachRetries = 1,
    autoAttach = null,
    localBridge,
    onApproval,
    allowDegraded,
    source,
    timeoutSec,
  } = spec;

  const jobId = generateJobId(provider);
  const paths = getJobPaths(stateDir, jobId);
  fs.mkdirSync(paths.debugDir, { recursive: true });
  writeTextAtomic(paths.promptPath, prompt);

  const now = new Date().toISOString();
  const files = Array.isArray(filePaths) ? filePaths : [];

  const initialState = {
    job_id: jobId,
    provider,
    mode,
    model: model || null,
    model_active: null,
    thinking: thinking || null,
    thinking_active: null,
    driver: driver || "auto",
    driver_active: null,
    cdp_url: cdpUrl || null,
    safety: safety || null,
    accept_risk: Boolean(acceptRisk),
    headless: Boolean(headless),
    session_ref: session || null,
    continue_last: Boolean(continueLast),
    topic: topic || null,
    route: route || "new",
    download_artifacts: downloadArtifacts !== false,
    tools: tools || "none",
    workspace: workspace || null,
    skill_dirs: Array.isArray(skillDirs) ? skillDirs : [],
    allow_skills: Array.isArray(allowSkills) ? allowSkills : [],
    max_tool_hops: Number.isInteger(maxToolHops) ? maxToolHops : 4,
    tool_config: toolConfig || null,
    gemini_plus: Boolean(geminiPlus),
    gemini_tool: geminiTool || null,
    gemini_apps: Array.isArray(geminiApps) ? geminiApps : [],
    tool_hops: [],
    hop_count: 0,
    redactions_count: 0,
    pending_approval: null,
    workspace_changes: null,
    verify_loop: verifyLoop || null,
    session: null,
    downloaded_files: [],
    files,
    dirs: Array.isArray(dirs) ? dirs : [],
    mounted_dirs: Array.isArray(mountedDirs) ? mountedDirs : [],
    allow_dirs: Array.isArray(allowDirs) ? allowDirs : [],
    auto_attach_paths: autoAttachPaths || "auto",
    max_auto_attach_retries: Number.isInteger(maxAutoAttachRetries) ? maxAutoAttachRetries : 1,
    auto_attach: autoAttach || null,
    local_bridge: localBridge || "off",
    local_bridge_status: null,
    local_bridge_device: null,
    on_approval: onApproval || "abort",
    allow_degraded: Boolean(allowDegraded),
    source: source || "cli",
    status,
    phase,
    idempotency_key: idempotencyKey || null,
    timeout_sec: timeoutSec,
    prompt_chars: prompt.length,
    meta: meta || null,
    worker_pid: null,
    worker_start_time: null,
    needs_human_reason: null,
    error,
    created_at: now,
    updated_at: now,
    heartbeat_at: now,
    completed_at: status === "blocked_by_circuit" ? now : null,
    artifacts: {
      markdown_path: paths.markdownPath,
      result_path: paths.resultPath,
      events_path: paths.eventsPath,
    },
  };

  writeJobState(stateDir, jobId, initialState);
  appendEvent(paths.jobDir, status === "blocked_by_circuit" ? "BLOCKED_BY_CIRCUIT" : "JOB_CREATED", {
    provider,
    mode,
    model: model || null,
    thinking: thinking || null,
    driver: driver || "auto",
    cdp_url: cdpUrl || null,
    safety: safety || null,
    headless: Boolean(headless),
    session_ref: session || null,
    continue_last: Boolean(continueLast),
    topic: topic || null,
    route: route || "new",
    download_artifacts: downloadArtifacts !== false,
    tools: tools || "none",
    workspace: workspace || null,
    allow_skills: Array.isArray(allowSkills) ? allowSkills : [],
    max_tool_hops: Number.isInteger(maxToolHops) ? maxToolHops : 4,
    gemini_plus: Boolean(geminiPlus),
    gemini_tool: geminiTool || null,
    gemini_apps: Array.isArray(geminiApps) ? geminiApps : [],
    files,
    dirs: Array.isArray(dirs) ? dirs : [],
    mounted_dir_count: Array.isArray(mountedDirs) ? mountedDirs.length : 0,
    auto_attach_paths: autoAttachPaths || "auto",
    auto_attach_proactive_count: autoAttach?.proactive_count || 0,
    local_bridge: localBridge || "off",
    on_approval: onApproval || "abort",
    allow_degraded: Boolean(allowDegraded),
    source: source || "cli",
    idempotency_key: idempotencyKey || null,
    timeout_sec: timeoutSec,
  });

  if (idempotencyKey && status !== "blocked_by_circuit") {
    saveIdempotency(stateDir, idempotencyKey, jobId);
  }

  return { jobId, state: initialState, paths };
}

async function cmdSubmit(stateDir, flags) {
  // Validate inputs via normalizeRunSpec BEFORE acquiring locks or spawning workers
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];
  const allowedRoots = allowDirs.length > 0 ? getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs }) : null;
  const verifyConfig = normalizeVerifyLoopOptions(flags, {
    homeDir: getRealHome(),
    stateDir,
    allowedRoots,
  });
  let promptForScan = "";
  try {
    promptForScan = resolvePromptFromFlags(flags);
  } catch {
    promptForScan = "";
  }
  const spec = buildValidatedSpec(stateDir, flags, promptForScan);
  const prompt = resolvePromptFromFlags(flags);
  const idempotencyKey = typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"].trim() : null;
  const meta = parseMetaJson(flags["meta-json"]);
  const initialVerifyPlaceholder = verifyConfig
    ? {
        status: "running",
        source: verifyConfig.source,
        preset: verifyConfig.presetName || null,
        cmd_summary: verifyConfig.cmdSummary,
        max_rounds: verifyConfig.maxRounds,
        rounds_completed: 0,
        rounds: [],
      }
    : null;

  ensureStateDirs(stateDir);

  // 1. Check idempotency index first (reuses active/completed job without opening new tab!)
  if (idempotencyKey) {
    const existing = lookupIdempotentJob(stateDir, idempotencyKey);
    if (existing && existing.reused) {
      printJson({
        ok: true,
        job_id: existing.state.job_id,
        provider: existing.state.provider,
        mode: existing.state.mode,
        model: existing.state.model || null,
        thinking: existing.state.thinking || null,
        driver: existing.state.driver || "auto",
        safety: existing.state.safety || null,
        session_ref: existing.state.session_ref || null,
        topic: existing.state.topic || null,
        route: existing.state.route || "new",
        download_artifacts: existing.state.download_artifacts !== false,
        files: Array.isArray(existing.state.files) ? existing.state.files : [],
        local_bridge: existing.state.local_bridge || null,
        on_approval: existing.state.on_approval || null,
        allow_degraded: Boolean(existing.state.allow_degraded),
        source: existing.state.source || "cli",
        status: existing.state.status,
        reused: true,
        created_at: existing.state.created_at,
      });
      return;
    }
  }

  // 2. Check provider circuit breaker
  const cb = getCircuitBreaker(stateDir, spec.provider);
  if (cb.state === "OPEN") {
    const errObj = {
      code: "CIRCUIT_OPEN",
      message: `Provider ${spec.provider} circuit breaker is OPEN (${cb.reason || "needs_human"}). Resolve in browser and run: web-ai-subagent resume --provider ${spec.provider}`,
    };
    const { jobId, state } = createInitialJob(stateDir, {
      spec,
      prompt,
      idempotencyKey: null,
      meta,
      status: "blocked_by_circuit",
      phase: "blocked_by_circuit",
      error: errObj,
    });
    printJson({
      ok: false,
      job_id: jobId,
      provider: spec.provider,
      mode: spec.mode,
      model: spec.model,
      thinking: spec.thinking,
      driver: spec.driver,
      safety: spec.safety,
      session_ref: spec.session,
      topic: spec.topic,
      route: spec.route,
      download_artifacts: spec.downloadArtifacts,
      files: spec.filePaths,
      local_bridge: spec.localBridge,
      on_approval: spec.onApproval,
      allow_degraded: spec.allowDegraded,
      source: spec.source,
      status: "blocked_by_circuit",
      reused: false,
      created_at: state.created_at,
      error: errObj,
      circuit_breaker: cb,
    });
    return;
  }

  // 3. Create job & spawn detached worker running `run --job-id <id>`
  const { jobId, state, paths } = createInitialJob(stateDir, {
    spec,
    prompt,
    idempotencyKey,
    meta,
    verifyLoop: initialVerifyPlaceholder,
  });

  if (!flags["no-spawn"]) {
    const workerLogPath = path.join(paths.debugDir, "worker.log");
    const logFd = fs.openSync(workerLogPath, "a", 0o644);
    try {
      const workerArgs = [__filename, "run", "--job-id", jobId, "--state-dir", stateDir];
      if (flags["wechat-alert"]) workerArgs.push("--wechat-alert");
      if (verifyConfig) appendVerifyCliFlags(workerArgs, flags);
      const child = spawn(process.execPath, workerArgs, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          HOME: getRealHome(),
          WEB_AI_SUBAGENT_STATE_DIR: stateDir,
          WEB_AI_RESEARCH_STATE_DIR: stateDir,
        },
      });
      child.unref();
      writeJobState(stateDir, jobId, {
        ...state,
        worker_pid: child.pid,
        updated_at: new Date().toISOString(),
      });
    } finally {
      fs.closeSync(logFd);
    }
  }

  printJson({
    ok: true,
    job_id: jobId,
    provider: spec.provider,
    mode: spec.mode,
    model: spec.model,
    thinking: spec.thinking,
    driver: spec.driver,
    cdp_url: spec.cdpUrl,
    safety: spec.safety,
    headless: spec.headless,
    session_ref: spec.session,
    continue_last: spec.continueLast,
    topic: spec.topic,
    route: spec.route,
    download_artifacts: spec.downloadArtifacts,
    tools: spec.tools,
    workspace: spec.workspace,
    allow_skills: spec.allowSkills,
    max_tool_hops: spec.maxToolHops,
    gemini_plus: Boolean(spec.geminiPlus),
    gemini_tool: spec.geminiTool || null,
    gemini_apps: Array.isArray(spec.geminiApps) ? spec.geminiApps : [],
    files: spec.filePaths,
    dirs: spec.dirs,
    mounted_dirs: spec.mountedDirs,
    auto_attach_paths: spec.autoAttachPaths,
    max_auto_attach_retries: spec.maxAutoAttachRetries,
    auto_attach: spec.autoAttach,
    local_bridge: spec.localBridge,
    on_approval: spec.onApproval,
    allow_degraded: spec.allowDegraded,
    source: spec.source,
    status: "queued",
    reused: false,
    created_at: state.created_at,
  });
}

function emitStreamEvent(ev, rawTextMode, tracker) {
  if (!ev || typeof ev !== "object") return;
  if (!rawTextMode) {
    process.stdout.write(`${JSON.stringify(ev)}\n`);
    return;
  }
  switch (ev.type) {
    case "TEXT_DELTA":
      if (typeof ev.delta === "string" && ev.delta.length > 0) {
        process.stdout.write(ev.delta);
        tracker.sawTextDelta = true;
        tracker.endedWithNewline = ev.delta.endsWith("\n");
      }
      break;
    case "TEXT_SNAPSHOT":
      if (typeof ev.text === "string" && ev.text.length > 0) {
        const prefix = tracker.sawTextDelta && !tracker.endedWithNewline ? "\n" : "";
        process.stdout.write(`${prefix}${ev.text}`);
        tracker.sawTextDelta = true;
        tracker.endedWithNewline = ev.text.endsWith("\n");
      }
      break;
    case "THINKING_DELTA":
      if (typeof ev.delta === "string" && ev.delta.trim()) {
        process.stderr.write(`[thinking] ${ev.delta.trim()}\n`);
      }
      break;
    case "SESSION_ROUTED":
      process.stderr.write(
        `[session] action=${ev.action || ""} reason=${ev.reason || ""}${ev.session_id ? ` id=${ev.session_id}` : ""}\n`
      );
      break;
    case "SESSION_RESUMED":
      process.stderr.write(
        `[session] resumed ${ev.session_id || ""}${ev.conversation_url ? ` (${ev.conversation_url})` : ""}\n`
      );
      break;
    case "ARTIFACT_DOWNLOADED":
      process.stderr.write(
        `[download] ${ev.filename || "artifact"} (${formatBytes(ev.size_bytes)}) -> ${ev.path || ""}\n`
      );
      break;
    case "TOOL_CALL":
      process.stderr.write(
        `[tool-call] hop=${ev.hop ?? ""} id=${ev.call_id || ""} tool=${ev.tool || ""}\n`
      );
      break;
    case "TOOL_RESULT":
      process.stderr.write(
        `[tool-result] id=${ev.call_id || ""} tool=${ev.tool || ""} status=${ev.status || ""}${ev.redactions_count ? ` redacted=${ev.redactions_count}` : ""}\n`
      );
      break;
    case "TOOL_PROTOCOL_ERROR":
      process.stderr.write(`[tool-protocol-error] ${ev.code || ""} ${ev.message || ""}\n`);
      break;
    case "TOOL_APPROVAL_REQUIRED":
      process.stderr.write(
        `[waiting_human] approval required for ${ev.tool || ""} (${ev.risk || "exec"}): web-ai-subagent approve ${ev.job_id || "<jobId>"} ${ev.call_id || "<callId>"} --yes|--no|--abort\n`
      );
      if (typeof ev.preview === "string" && ev.preview.trim()) {
        process.stderr.write(`${ev.preview.trim()}\n`);
      }
      break;
    case "TOOL_APPROVAL_RESOLVED":
      process.stderr.write(`[approval-resolved] id=${ev.call_id || ""} decision=${ev.decision || ""}\n`);
      break;
    case "TOOL_LOOP_COMPLETED":
      process.stderr.write(
        `[tool-loop] hops=${ev.hop_count ?? 0}${ev.redactions_count ? ` redacted=${ev.redactions_count}` : ""}\n`
      );
      break;
    case "GEMINI_TOOL_VERIFIED":
      process.stderr.write(`[gemini-tool] ${ev.tool || ev.requested || ""}\n`);
      break;
    case "GEMINI_APP_VERIFIED":
      process.stderr.write(`[gemini-app] ${ev.app || ""}\n`);
      break;
    case "WORKSPACE_DIFF_CAPTURED": {
      const created = Array.isArray(ev.created) ? ev.created.length : 0;
      const modified = Array.isArray(ev.modified) ? ev.modified.length : 0;
      process.stderr.write(`[workspace] created=${created} modified=${modified}${ev.diff_stat ? ` (${ev.diff_stat})` : ""}\n`);
      break;
    }
    case "MODE_VERIFIED":
      process.stderr.write(`[mode] ${ev.mode || ""}\n`);
      break;
    case "BRIDGE_STATUS":
      process.stderr.write(`[bridge] status=${ev.status || ""}${ev.device ? ` device=${ev.device}` : ""}\n`);
      break;
    case "MODEL_VERIFIED":
      process.stderr.write(`[model] ${ev.active || ev.requested || ""}\n`);
      break;
    case "THINKING_VERIFIED":
      process.stderr.write(`[thinking-level] ${ev.active || ev.requested || ""}\n`);
      break;
    case "UPLOAD_READY":
      process.stderr.write(`[upload] ready count=${ev.count ?? 0}\n`);
      break;
    case "STEP_UPDATE":
      if (ev.text || ev.step) {
        process.stderr.write(`[step] ${ev.text || ev.step}\n`);
      }
      break;
    case "STATUS_WARNING":
      process.stderr.write(`[warning] ${ev.code || ""} ${ev.message || ""}\n`);
      break;
    case "ACTION_REQUIRED":
      process.stderr.write(`[action_required] ${ev.reason || ev.message || "Human approval required"}\n`);
      break;
    case "PROMPT_SUBMITTED":
      process.stderr.write(`[submitted] via=${ev.via || "unknown"} model=${ev.model_active || ""}\n`);
      break;
    case "COMPLETED":
    case "RUN_DONE": {
      const usd = ev.saved_usd_est ?? ev.cost_saved_est?.usd;
      const savedTag = typeof usd === "number" && Number.isFinite(usd) ? ` saved=${formatUsdEst(usd)}` : "";
      process.stderr.write(
        `[completed] mode=${ev.extraction_mode || ""} chars=${ev.chars ?? 0} elapsed=${ev.elapsed_sec ?? ""}s${savedTag}\n`
      );
      break;
    }
    case "JOB_ABORTED":
      process.stderr.write(`[aborted] ${ev.reason || "Job aborted"}\n`);
      break;
    case "JOB_FAILED":
      process.stderr.write(`[failed] ${ev.error?.code || ""} ${ev.error?.message || ""}\n`);
      break;
    case "NEEDS_HUMAN":
      process.stderr.write(`[needs_human] ${ev.reason || ""} ${ev.url || ""}\n`);
      break;
    case "VERIFY_ROUND_START":
      if (tracker.sawTextDelta && !tracker.endedWithNewline) {
        process.stdout.write("\n");
        tracker.endedWithNewline = true;
      }
      if (Number(ev.round) > 1) {
        process.stderr.write("[verify] REWORK\n");
      }
      process.stderr.write(
        `[verify round ${ev.round}/${ev.max_rounds}] running ${ev.cmd_summary || "command"}...\n`
      );
      break;
    case "VERIFY_CMD_EXECUTED":
      tracker.lastVerifyExitCode = ev.exit_code;
      break;
    case "VERIFY_ARTIFACT_ATTACHED": {
      const exitPart = tracker.lastVerifyExitCode !== undefined ? `exit=${tracker.lastVerifyExitCode} ` : "";
      const attachedNames = Array.isArray(ev.attached_files) && ev.attached_files.length
        ? ev.attached_files.map((f) => path.basename(f)).join(",")
        : "none";
      const missingPart = Array.isArray(ev.missing_files) && ev.missing_files.length
        ? ` missing=${ev.missing_files.map((f) => path.basename(f)).join(",")}`
        : "";
      process.stderr.write(`[verify] ${exitPart}attached=${attachedNames}${missingPart}\n`);
      break;
    }
    case "VERIFY_FEEDBACK_SENT":
      process.stderr.write(
        `[verify] feedback sent (round=${ev.round}, attached=${ev.attached_count ?? 0})\n`
      );
      break;
    case "VERIFY_LOOP_PASSED":
      process.stderr.write(
        `[verify] PASSED (round=${ev.round}/${ev.max_rounds}, reason=${ev.reason || "pass_marker_matched"})\n`
      );
      break;
    case "VERIFY_LOOP_EXHAUSTED":
      process.stderr.write(
        `[verify] REWORK (max rounds reached ${ev.rounds_completed}/${ev.max_rounds}, reason=${ev.last_reason || "no_pass_marker"})\n`
      );
      break;
    default:
      break;
  }
}

function attachTelemetrySavings(stateDir, jobId, state, resDoc) {
  if (resDoc?.telemetry?.cost_saved_est?.breakdown) {
    return {
      telemetry: resDoc.telemetry,
      cost_saved_est: resDoc.telemetry.cost_saved_est,
      saved_usd_est: resDoc.telemetry.saved_usd_est ?? resDoc.telemetry.cost_saved_est.usd,
    };
  }
  const paths = getJobPaths(stateDir, jobId);
  const prompt = fs.existsSync(paths.promptPath) ? fs.readFileSync(paths.promptPath, "utf8") : "";
  const markdown =
    resDoc?.markdown ?? (fs.existsSync(paths.markdownPath) ? fs.readFileSync(paths.markdownPath, "utf8") : "");
  const tel = computeRunTelemetry({
    stateDir,
    state,
    prompt,
    markdown,
    citations: Array.isArray(resDoc?.citations) ? resDoc.citations : [],
  });
  return {
    telemetry: tel,
    cost_saved_est: tel.cost_saved_est,
    saved_usd_est: tel.saved_usd_est,
  };
}

async function cmdRun(stateDir, flags, opts = {}) {
  const streamNdjson = Boolean(flags.stream);
  const streamRaw = Boolean(flags["stream-text"]);
  const streaming = streamNdjson || streamRaw;
  const streamTracker = { sawTextDelta: false, endedWithNewline: true, lastVerifyExitCode: undefined };

  const buildRunPayload = (jobId, finalState) => {
    const { resultPath, markdownPath } = getJobPaths(stateDir, jobId);
    const resDoc = finalState.status === "completed" ? readJsonSafe(resultPath, null) : null;
    const telExtra = finalState.status === "completed" ? attachTelemetrySavings(stateDir, jobId, finalState, resDoc) : null;
    const sessionInfo = resDoc?.session ?? finalState.session ?? null;
    const downloadedFiles = Array.isArray(resDoc?.downloaded_files)
      ? resDoc.downloaded_files
      : Array.isArray(finalState.downloaded_files)
        ? finalState.downloaded_files
        : [];
    const toolHops = Array.isArray(resDoc?.tool_hops)
      ? resDoc.tool_hops
      : Array.isArray(finalState.tool_hops)
        ? finalState.tool_hops
        : [];
    const hopCount = Number(resDoc?.hop_count ?? finalState.hop_count ?? toolHops.length) || 0;
    const redactionsCount = Number(resDoc?.redactions_count ?? finalState.redactions_count ?? 0) || 0;
    const pendingApproval = resDoc?.pending_approval ?? finalState.pending_approval ?? null;
    const approvalCommand = buildApprovalCommand(jobId, pendingApproval);
    const workspaceChanges = resDoc?.workspace_changes ?? finalState.workspace_changes ?? null;
    const verifyLoop = resDoc?.verify_loop ?? finalState.verify_loop ?? null;

    const payload = resDoc
      ? {
          ...resDoc,
          thinking: resDoc.thinking ?? finalState.thinking ?? null,
          thinking_active: resDoc.thinking_active ?? finalState.thinking_active ?? null,
          driver: resDoc.driver ?? finalState.driver ?? "auto",
          driver_active: resDoc.driver_active ?? finalState.driver_active ?? finalState.driver_kind ?? null,
          safety: resDoc.safety ?? finalState.safety ?? finalState.safety_mode ?? null,
          tools: resDoc.tools ?? finalState.tools ?? "none",
          tool_hops: toolHops,
          hop_count: hopCount,
          redactions_count: redactionsCount,
          pending_approval: pendingApproval,
          approval_command: approvalCommand,
          workspace_changes: workspaceChanges,
          verify_loop: verifyLoop,
          gemini_plus: Boolean(resDoc.gemini_plus ?? finalState.gemini_plus),
          gemini_tool: resDoc.gemini_tool ?? finalState.gemini_tool ?? null,
          gemini_apps: Array.isArray(resDoc.gemini_apps)
            ? resDoc.gemini_apps
            : Array.isArray(finalState.gemini_apps)
              ? finalState.gemini_apps
              : [],
          session: sessionInfo,
          downloaded_files: downloadedFiles,
          files: Array.isArray(resDoc.files) ? resDoc.files : Array.isArray(finalState.files) ? finalState.files : [],
          dirs: Array.isArray(resDoc.dirs) ? resDoc.dirs : Array.isArray(finalState.dirs) ? finalState.dirs : [],
          mounted_dirs: Array.isArray(resDoc.mounted_dirs) ? resDoc.mounted_dirs : Array.isArray(finalState.mounted_dirs) ? finalState.mounted_dirs : [],
          auto_attach_paths: resDoc.auto_attach_paths ?? finalState.auto_attach_paths ?? "auto",
          max_auto_attach_retries: Number.isInteger(resDoc.max_auto_attach_retries) ? resDoc.max_auto_attach_retries : (Number.isInteger(finalState.max_auto_attach_retries) ? finalState.max_auto_attach_retries : 1),
          auto_attach: resDoc.auto_attach ?? finalState.auto_attach ?? null,
          local_bridge: resDoc.local_bridge ?? finalState.local_bridge ?? null,
          local_bridge_status: resDoc.local_bridge_status ?? finalState.local_bridge_status ?? null,
          local_bridge_device: resDoc.local_bridge_device ?? finalState.local_bridge_device ?? null,
          on_approval: resDoc.on_approval ?? finalState.on_approval ?? null,
          allow_degraded: resDoc.allow_degraded ?? Boolean(finalState.allow_degraded),
          source: resDoc.source ?? finalState.source ?? "cli",
          ...(telExtra || {}),
        }
      : {
          ...formatStatusResponse(finalState),
          tool_hops: toolHops,
          hop_count: hopCount,
          redactions_count: redactionsCount,
          pending_approval: pendingApproval,
          approval_command: approvalCommand,
          workspace_changes: workspaceChanges,
          verify_loop: verifyLoop,
          session: sessionInfo,
          downloaded_files: downloadedFiles,
          ok: finalState.status === "completed",
          ...(telExtra || {}),
        };

    return {
      payload,
      resDoc,
      markdownPath,
      telExtra,
      sessionInfo,
      downloadedFiles,
      hopCount,
      redactionsCount,
      pendingApproval,
      approvalCommand,
      workspaceChanges,
    };
  };

  const emitFinalRunResult = (jobId, finalState, extraPayloadFields = null) => {
    const built = buildRunPayload(jobId, finalState);
    const payload = extraPayloadFields ? { ...built.payload, ...extraPayloadFields } : built.payload;
    const {
      resDoc,
      markdownPath,
      telExtra,
      sessionInfo,
      downloadedFiles,
      hopCount,
      redactionsCount,
      pendingApproval,
      approvalCommand,
      workspaceChanges,
    } = built;

    const exitCode = getExitCodeForJobState(finalState);

    if (!streaming) {
      printJson(payload);
      process.exitCode = exitCode;
      return;
    }

    if (streamNdjson) {
      process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), type: "FINAL_RESULT", ...payload })}\n`);
      process.exitCode = exitCode;
      return;
    }

    // streamRaw (--stream-text)
    if (finalState.status === "completed") {
      if (!streamTracker.sawTextDelta) {
        const fallbackMd =
          resDoc?.markdown ||
          (fs.existsSync(markdownPath) ? fs.readFileSync(markdownPath, "utf8").trim() : "");
        if (fallbackMd) {
          process.stdout.write(fallbackMd);
          streamTracker.sawTextDelta = true;
          streamTracker.endedWithNewline = fallbackMd.endsWith("\n");
        }
      }
      if (streamTracker.sawTextDelta && !streamTracker.endedWithNewline) {
        process.stdout.write("\n");
      }
      if (sessionInfo?.session_id) {
        process.stderr.write(
          `[session] id=${sessionInfo.session_id} action=${sessionInfo.routed_action || ""} reason=${sessionInfo.routed_reason || ""}${sessionInfo.conversation_url ? ` url=${sessionInfo.conversation_url}` : ""}\n`
        );
      }
      for (const f of downloadedFiles) {
        process.stderr.write(
          `[artifact] ${f.filename || "file"} (${formatBytes(f.size_bytes)}) -> ${f.path || ""}\n`
        );
      }
      if (hopCount > 0 || redactionsCount > 0) {
        process.stderr.write(`[tools] hops=${hopCount}${redactionsCount > 0 ? ` redacted=${redactionsCount}` : ""}\n`);
      }
      if (workspaceChanges && (workspaceChanges.created?.length || workspaceChanges.modified?.length || workspaceChanges.diff_stat)) {
        const cr = Array.isArray(workspaceChanges.created) ? workspaceChanges.created.join(", ") : "";
        const mo = Array.isArray(workspaceChanges.modified) ? workspaceChanges.modified.join(", ") : "";
        process.stderr.write(
          `[workspace_changes]${cr ? ` created=[${cr}]` : ""}${mo ? ` modified=[${mo}]` : ""}${workspaceChanges.diff_stat ? ` | ${workspaceChanges.diff_stat}` : ""}\n`
        );
      }
      if (telExtra && typeof telExtra.saved_usd_est === "number") {
        process.stderr.write(`[savings] ${formatUsdEst(telExtra.saved_usd_est)} (${telExtra.cost_saved_est?.pricing_label || ""})\n`);
      }
      process.exitCode = EXIT_CODES.OK;
    } else if (finalState.status === "waiting_human" && approvalCommand) {
      process.stderr.write(
        `[waiting_human] Pending approval for ${pendingApproval?.tool || "tool"} (${pendingApproval?.risk || "exec"}).\n`
      );
      if (typeof pendingApproval?.preview === "string" && pendingApproval.preview.trim()) {
        process.stderr.write(`--- Approval Preview ---\n${pendingApproval.preview.trim()}\n------------------------\n`);
      }
      process.stderr.write(`Run: ${approvalCommand}\n`);
      process.exitCode = exitCode;
    } else {
      process.stderr.write(`[error] ${finalState.error?.code || finalState.status}: ${finalState.error?.message || "Job did not complete"}\n`);
      process.exitCode = exitCode;
    }
  };

  // Validate closed-loop verification flags upfront (before touching locks/state)
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];
  const allowedRoots = allowDirs.length > 0 ? getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs }) : null;
  const verifyConfig = normalizeVerifyLoopOptions(flags, {
    homeDir: getRealHome(),
    stateDir,
    allowedRoots,
  });
  if (opts.requireVerify && !verifyConfig) {
    throw new PreconditionError(
      "VERIFY_CMD_INVALID",
      "Subcommand `loop` requires one of --verify-preset, --verify-bin, or --verify-script."
    );
  }

  const existingJobId = flags["job-id"] ? String(flags["job-id"]).trim() : null;
  if (existingJobId) {
    if (opts.requireVerify) {
      throw new PreconditionError(
        "VERIFY_CMD_INVALID",
        "Subcommand `loop` does not support --job-id; provide --provider and --verify-preset, --verify-bin, or --verify-script."
      );
    }
    ensureStateDirs(stateDir);
    const preState = readJobState(stateDir, existingJobId);
    const hasAutoAttachWhitelist =
      preState &&
      (preState.auto_attach_paths || "auto") === "auto" &&
      (Number.isInteger(preState.max_auto_attach_retries) ? preState.max_auto_attach_retries : 1) > 0 &&
      resolveExplicitWhitelistRoots([
        ...(Array.isArray(preState.allow_dirs) ? preState.allow_dirs : []),
        ...(preState.workspace ? [preState.workspace] : []),
        ...allowDirs,
      ]).length > 0;
    if (!verifyConfig && !hasAutoAttachWhitelist) {
      const finalState = await runResearchJob(stateDir, existingJobId, {
        wechatAlert: Boolean(flags["wechat-alert"]),
        onEvent: streaming ? (ev) => emitStreamEvent(ev, streamRaw, streamTracker) : undefined,
      });
      emitFinalRunResult(existingJobId, finalState);
      return;
    }
  }

  // Foreground synchronous or resumed-job-id run: validate via normalizeRunSpec BEFORE touching locks/state
  let spec;
  let prompt;
  if (existingJobId) {
    const existingState = readJobState(stateDir, existingJobId);
    if (!existingState) fail("JOB_NOT_FOUND", `Job not found: ${existingJobId}`);
    const existingPaths = getJobPaths(stateDir, existingJobId);
    prompt = fs.existsSync(existingPaths.promptPath) ? fs.readFileSync(existingPaths.promptPath, "utf8").trim() : "";
    spec = {
      provider: existingState.provider,
      mode: existingState.mode || "standard",
      model: existingState.model || null,
      thinking: existingState.thinking || null,
      localBridge: existingState.local_bridge || "off",
      onApproval: existingState.on_approval || "abort",
      allowDegraded: Boolean(existingState.allow_degraded),
      driver: existingState.driver || "auto",
      cdpUrl: existingState.cdp_url || null,
      safety: existingState.safety || null,
      acceptRisk: Boolean(existingState.accept_risk),
      headless: Boolean(existingState.headless),
      session: existingState.session_ref || null,
      continueLast: Boolean(existingState.continue_last),
      topic: existingState.topic || null,
      route: existingState.route || "new",
      downloadArtifacts: existingState.download_artifacts !== false,
      tools: existingState.tools || "none",
      workspace: existingState.workspace || null,
      skillDirs: Array.isArray(existingState.skill_dirs) ? existingState.skill_dirs : [],
      allowSkills: Array.isArray(existingState.allow_skills) ? existingState.allow_skills : [],
      maxToolHops: Number.isInteger(existingState.max_tool_hops) ? existingState.max_tool_hops : 4,
      toolConfig: existingState.tool_config || null,
      geminiPlus: Boolean(existingState.gemini_plus),
      geminiTool: existingState.gemini_tool || null,
      geminiApps: Array.isArray(existingState.gemini_apps) ? existingState.gemini_apps : [],
      filePaths: Array.isArray(existingState.files) ? existingState.files : [],
      dirs: Array.isArray(existingState.dirs) ? existingState.dirs : [],
      mountedDirs: Array.isArray(existingState.mounted_dirs) ? existingState.mounted_dirs : [],
      allowDirs: Array.isArray(existingState.allow_dirs) ? existingState.allow_dirs : allowDirs,
      autoAttachPaths: existingState.auto_attach_paths || "auto",
      maxAutoAttachRetries: Number.isInteger(existingState.max_auto_attach_retries) ? existingState.max_auto_attach_retries : 1,
      autoAttach: existingState.auto_attach || null,
      timeoutSec: existingState.timeout_sec || null,
      source: existingState.source || "cli",
    };
  } else {
    let promptForScan = "";
    try {
      promptForScan = resolvePromptFromFlags(flags);
    } catch {
      promptForScan = "";
    }
    spec = buildValidatedSpec(stateDir, flags, promptForScan);
    prompt = resolvePromptFromFlags(flags);
  }
  const idempotencyKey = typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"].trim() : null;
  const meta = parseMetaJson(flags["meta-json"]);

  ensureStateDirs(stateDir);

  const runExistingJobTurn = async (jobId) => {
    streamTracker.sawTextDelta = false;
    const finalState = await runResearchJob(stateDir, jobId, {
      wechatAlert: Boolean(flags["wechat-alert"]),
      onEvent: streaming ? (ev) => emitStreamEvent(ev, streamRaw, streamTracker) : undefined,
    });
    const built = buildRunPayload(jobId, finalState);
    const mdText =
      built.payload.markdown ||
      (fs.existsSync(built.markdownPath) ? fs.readFileSync(built.markdownPath, "utf8").trim() : "");
    return {
      ...built.payload,
      ok: finalState.status === "completed",
      status: finalState.status === "waiting_human" ? "WAITING_HUMAN" : finalState.status,
      session_id: built.sessionInfo?.session_id || null,
      conversation_url: built.sessionInfo?.conversation_url || null,
      answer_markdown: mdText,
      _job_id: jobId,
      _final_state: finalState,
      _payload: built.payload,
    };
  };

  const executeTurn = async (turnSpec, turnPrompt, { turnIdempotencyKey = null } = {}) => {
    if (turnIdempotencyKey) {
      const existing = lookupIdempotentJob(stateDir, turnIdempotencyKey);
      if (existing && existing.reused && existing.state.status === "completed") {
        const { resultPath } = getJobPaths(stateDir, existing.job_id);
        const resDoc = readJsonSafe(resultPath, null);
        if (resDoc) {
          return {
            ...resDoc,
            reused: true,
            ok: true,
            status: "completed",
            session_id: resDoc.session?.session_id || null,
            conversation_url: resDoc.session?.conversation_url || null,
            answer_markdown: resDoc.markdown || "",
            _reused: true,
            _job_id: existing.job_id,
            _final_state: existing.state,
            _payload: { ...resDoc, reused: true },
          };
        }
      }
    }

    const cb = getCircuitBreaker(stateDir, turnSpec.provider);
    if (cb.state === "OPEN") {
      const errObj = {
        code: "CIRCUIT_OPEN",
        message: `Provider ${turnSpec.provider} circuit breaker is OPEN (${cb.reason || "needs_human"}).`,
      };
      const { jobId, state } = createInitialJob(stateDir, {
        spec: turnSpec,
        prompt: turnPrompt,
        idempotencyKey: null,
        meta,
        status: "blocked_by_circuit",
        phase: "blocked_by_circuit",
        error: errObj,
      });
      const blockedPayload = {
        ok: false,
        job_id: jobId,
        provider: turnSpec.provider,
        mode: turnSpec.mode,
        model: turnSpec.model,
        thinking: turnSpec.thinking,
        driver: turnSpec.driver,
        safety: turnSpec.safety,
        session_ref: turnSpec.session,
        topic: turnSpec.topic,
        route: turnSpec.route,
        download_artifacts: turnSpec.downloadArtifacts,
        files: turnSpec.filePaths,
        local_bridge: turnSpec.localBridge,
        on_approval: turnSpec.onApproval,
        allow_degraded: turnSpec.allowDegraded,
        source: turnSpec.source,
        status: "blocked_by_circuit",
        created_at: state.created_at,
        error: errObj,
        circuit_breaker: cb,
      };
      return {
        ...blockedPayload,
        ok: false,
        status: "blocked_by_circuit",
        _blocked: true,
        _job_id: jobId,
        _final_state: state,
        _payload: blockedPayload,
      };
    }

    const { jobId } = createInitialJob(stateDir, {
      spec: turnSpec,
      prompt: turnPrompt,
      idempotencyKey: turnIdempotencyKey,
      meta,
    });

    streamTracker.sawTextDelta = false;
    const finalState = await runResearchJob(stateDir, jobId, {
      wechatAlert: Boolean(flags["wechat-alert"]),
      onEvent: streaming ? (ev) => emitStreamEvent(ev, streamRaw, streamTracker) : undefined,
    });
    const built = buildRunPayload(jobId, finalState);
    const mdText =
      built.payload.markdown ||
      (fs.existsSync(built.markdownPath) ? fs.readFileSync(built.markdownPath, "utf8").trim() : "");
    return {
      ...built.payload,
      ok: finalState.status === "completed",
      status: finalState.status === "waiting_human" ? "WAITING_HUMAN" : finalState.status,
      session_id: built.sessionInfo?.session_id || null,
      conversation_url: built.sessionInfo?.conversation_url || null,
      answer_markdown: mdText,
      _job_id: jobId,
      _final_state: finalState,
      _payload: built.payload,
    };
  };

  if (!verifyConfig) {
    const firstTurn = existingJobId
      ? await runExistingJobTurn(existingJobId)
      : await executeTurn(spec, prompt, { turnIdempotencyKey: idempotencyKey });
    if (firstTurn._reused) {
      if (streamNdjson) {
        process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), type: "FINAL_RESULT", ...firstTurn._payload })}\n`);
      } else if (streamRaw) {
        process.stdout.write(`${firstTurn.markdown || ""}\n`);
      } else {
        printJson(firstTurn._payload);
      }
      return;
    }
    if (firstTurn._blocked) {
      if (streamNdjson) {
        process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), type: "FINAL_RESULT", ...firstTurn._payload })}\n`);
      } else if (streamRaw) {
        process.stderr.write(`[error] ${firstTurn.error?.code}: ${firstTurn.error?.message}\n`);
      } else {
        printJson(firstTurn._payload);
      }
      process.exitCode = EXIT_CODES.RUNTIME_ERROR;
      return;
    }

    // Reactive post-send auto-attach self-healing loop (strictly bounded & whitelisted)
    const whitelistForHeal = [
      ...(Array.isArray(spec.allowDirs) ? spec.allowDirs : []),
      ...allowDirs,
      ...(spec.workspace ? [spec.workspace] : []),
    ];
    const alreadyAttached = [
      ...(Array.isArray(spec.filePaths) ? spec.filePaths : []),
      ...(Array.isArray(spec.dirs) ? spec.dirs : []),
    ];
    const healRes = await runAutoAttachSelfHealLoop({
      initialTurnResult: firstTurn,
      initialPrompt: prompt,
      provider: spec.provider,
      mode: spec.mode,
      localBridge: spec.localBridge,
      autoAttachMode: spec.autoAttachPaths || "auto",
      maxRetries: Number.isInteger(spec.maxAutoAttachRetries) ? spec.maxAutoAttachRetries : 1,
      whitelistDirs: whitelistForHeal,
      alreadyAttachedPaths: alreadyAttached,
      proactiveMatched: Array.isArray(spec.autoAttach?.attached_items) ? spec.autoAttach.attached_items : [],
      stateDir,
      onEvent: (type, payload) => {
        if (firstTurn._job_id) {
          try {
            const { jobDir } = getJobPaths(stateDir, firstTurn._job_id);
            appendEvent(jobDir, type, payload);
          } catch {}
        }
        if (streaming) {
          emitStreamEvent({ ts: new Date().toISOString(), type, ...payload }, streamRaw, streamTracker);
        }
      },
      runFollowUpTurnFn: async (followUp) => {
        const followSpec = {
          ...spec,
          session: followUp.session || spec.session || null,
          continueLast: followUp.session ? false : Boolean(spec.continueLast),
          route: "new",
          filePaths: Array.isArray(followUp.files) ? followUp.files : [],
          mountedDirs: Array.isArray(followUp.mountedDirs) ? followUp.mountedDirs : [],
          dirs: Array.isArray(followUp.attachedSources)
            ? followUp.attachedSources.filter((s) => s.kind === "directory").map((s) => s.path)
            : [],
          autoAttachPaths: "off",
        };
        return await executeTurn(followSpec, followUp.prompt, { turnIdempotencyKey: null });
      },
    });

    const resolvedTurn = healRes.final_result || firstTurn;
    const autoAttachSummary = healRes.auto_attach;
    if (autoAttachSummary && (autoAttachSummary.proactive_count > 0 || autoAttachSummary.reactive_attempts > 0)) {
      const persistHealIds = Array.from(new Set([existingJobId, firstTurn._job_id, resolvedTurn._job_id].filter(Boolean)));
      for (const pid of persistHealIds) {
        try {
          patchJobState(stateDir, pid, { auto_attach: autoAttachSummary });
        } catch {}
      }
      if (resolvedTurn._job_id) {
        try {
          const rPaths = getJobPaths(stateDir, resolvedTurn._job_id);
          const existingRes = readJsonSafe(rPaths.resultPath, null);
          if (existingRes) {
            lockStore.writeJsonAtomic(rPaths.resultPath, { ...existingRes, auto_attach: autoAttachSummary });
          }
        } catch {}
      }
    }
    const finalStateToEmit = readJobState(stateDir, resolvedTurn._job_id) || resolvedTurn._final_state;
    emitFinalRunResult(resolvedTurn._job_id, finalStateToEmit, autoAttachSummary ? { auto_attach: autoAttachSummary } : {});
    return;
  }

  const initialSpec = {
    ...spec,
    prompt,
    files: spec.filePaths,
    stateDir,
  };

  const recordedVerifyEvents = [];
  let activeVerifyJobId = existingJobId || null;
  let latestVerifyJobId = existingJobId || null;

  const loopRes = await runVerifiedClosedLoop({
    initialSpec,
    verifyConfig,
    onEvent: (type, payload) => {
      recordedVerifyEvents.push({ type, payload });
      if (activeVerifyJobId) {
        try {
          const { jobDir } = getJobPaths(stateDir, activeVerifyJobId);
          appendEvent(jobDir, type, payload);
        } catch {}
      }
      if (streaming) {
        emitStreamEvent({ ts: new Date().toISOString(), type, ...payload }, streamRaw, streamTracker);
      }
    },
    runTurnFn: async (turnInput) => {
      let turnRes;
      if (!turnInput || turnInput.round === 0) {
        turnRes = existingJobId
          ? await runExistingJobTurn(existingJobId)
          : await executeTurn(spec, prompt, { turnIdempotencyKey: idempotencyKey });
      } else {
        const roundSpecRaw = normalizeRunSpec(
          {
            provider: spec.provider,
            mode: spec.mode,
            model: spec.model,
            thinking: spec.thinking,
            localBridge: spec.localBridge,
            onApproval: spec.onApproval,
            allowDegraded: spec.allowDegraded,
            driver: spec.driver,
            cdpUrl: spec.cdpUrl,
            safety: spec.safety,
            acceptRisk: spec.acceptRisk,
            headless: spec.headless,
            session: turnInput.session || spec.session || null,
            continueLast: turnInput.session ? false : Boolean(spec.continueLast),
            topic: spec.topic,
            route: "new",
            downloadArtifacts: spec.downloadArtifacts,
            tools: spec.tools,
            workspace: spec.workspace,
            skillDirs: spec.skillDirs,
            allowSkills: spec.allowSkills,
            maxToolHops: spec.maxToolHops,
            toolConfig: spec.toolConfig,
            geminiPlus: spec.geminiPlus,
            geminiTool: spec.geminiTool,
            geminiApps: spec.geminiApps,
            files: Array.isArray(turnInput.files) ? turnInput.files : [],
            timeoutSec: spec.timeoutSec,
            source: spec.source,
          },
          {
            stateDir,
            isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
            enforceAllowedRoots: allowDirs.length > 0,
            allowedRoots: getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs }),
            extraDirs: allowDirs,
          }
        );
        const roundSpec = {
          ...roundSpecRaw,
          driver: roundSpecRaw.driver || spec.driver,
          cdpUrl: roundSpecRaw.cdpUrl ?? spec.cdpUrl ?? null,
          safety: roundSpecRaw.safety ?? spec.safety ?? null,
          acceptRisk: Boolean(roundSpecRaw.acceptRisk ?? spec.acceptRisk),
          headless: Boolean(roundSpecRaw.headless ?? spec.headless),
          session: roundSpecRaw.session ?? turnInput.session ?? null,
          continueLast: Boolean(roundSpecRaw.continueLast),
          topic: roundSpecRaw.topic ?? spec.topic ?? null,
          route: "new",
          downloadArtifacts: roundSpecRaw.downloadArtifacts !== undefined ? Boolean(roundSpecRaw.downloadArtifacts) : spec.downloadArtifacts,
          tools: roundSpecRaw.tools ?? spec.tools ?? "none",
          workspace: roundSpecRaw.workspace ?? spec.workspace ?? null,
          skillDirs: Array.isArray(roundSpecRaw.skillDirs) ? roundSpecRaw.skillDirs : spec.skillDirs,
          allowSkills: Array.isArray(roundSpecRaw.allowSkills) ? roundSpecRaw.allowSkills : spec.allowSkills,
          maxToolHops: Number.isInteger(roundSpecRaw.maxToolHops) ? roundSpecRaw.maxToolHops : spec.maxToolHops,
          toolConfig: roundSpecRaw.toolConfig ?? spec.toolConfig ?? null,
          geminiPlus: Boolean(roundSpecRaw.geminiPlus ?? spec.geminiPlus),
          geminiTool: roundSpecRaw.geminiTool ?? spec.geminiTool ?? null,
          geminiApps: Array.isArray(roundSpecRaw.geminiApps) ? roundSpecRaw.geminiApps : spec.geminiApps,
        };
        turnRes = await executeTurn(roundSpec, turnInput.prompt, { turnIdempotencyKey: null });
      }
      if (!activeVerifyJobId && turnRes?._job_id) activeVerifyJobId = turnRes._job_id;
      if (turnRes?._job_id) latestVerifyJobId = turnRes._job_id;
      return turnRes;
    },
  });

  const finalTurn = loopRes.final_result || loopRes.initial_result;
  const verifyLoopSummary = {
    status: loopRes.status,
    source: verifyConfig.source,
    preset: verifyConfig.presetName || null,
    cmd_summary: verifyConfig.cmdSummary,
    max_rounds: verifyConfig.maxRounds,
    rounds_completed: Array.isArray(loopRes.rounds) ? loopRes.rounds.length : 0,
    session_url: loopRes.session_url || null,
    initial_job_id: loopRes.initial_result?._job_id || null,
    rounds: Array.isArray(loopRes.rounds) ? loopRes.rounds : [],
  };

  const persistIds = Array.from(new Set([existingJobId, loopRes.initial_result?._job_id, finalTurn?._job_id, latestVerifyJobId].filter(Boolean)));
  for (const pid of persistIds) {
    try {
      patchJobState(stateDir, pid, { verify_loop: verifyLoopSummary });
    } catch {}
  }
  if (finalTurn?._job_id && finalTurn._job_id !== activeVerifyJobId && recordedVerifyEvents.length > 0) {
    try {
      const { jobDir } = getJobPaths(stateDir, finalTurn._job_id);
      for (const ev of recordedVerifyEvents) appendEvent(jobDir, ev.type, ev.payload);
    } catch {}
  }

  if (finalTurn?._blocked) {
    const blockedWithVerify = { ...finalTurn._payload, verify_loop: verifyLoopSummary };
    if (streamNdjson) {
      process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), type: "FINAL_RESULT", ...blockedWithVerify })}\n`);
    } else if (streamRaw) {
      process.stderr.write(`[error] ${finalTurn.error?.code}: ${finalTurn.error?.message}\n`);
    } else {
      printJson(blockedWithVerify);
    }
    process.exitCode = EXIT_CODES.RUNTIME_ERROR;
    return;
  }

  const finalJobIdToEmit = finalTurn._job_id;
  const finalStateToEmit = readJobState(stateDir, finalJobIdToEmit) || { ...finalTurn._final_state, verify_loop: verifyLoopSummary };
  emitFinalRunResult(finalJobIdToEmit, finalStateToEmit, { verify_loop: verifyLoopSummary });
}

async function cmdWatch(stateDir, positionals, flags) {
  const jobId = positionals[0];
  if (!jobId) fail("MISSING_JOB_ID", "Usage: web-ai-subagent watch <jobId> [--stream-text]");
  const initial = reapJobIfZombie(stateDir, jobId);
  if (!initial) fail("JOB_NOT_FOUND", `Job not found: ${jobId}`);

  const rawTextMode = Boolean(flags["stream-text"]);
  const paths = getJobPaths(stateDir, jobId);
  const tracker = { sawTextDelta: false, endedWithNewline: true };
  const terminalStatuses = new Set([
    ...TERMINAL_STATUSES,
    "aborted",
    "failed_precondition",
  ]);

  let lastOffset = 0;
  let pendingLine = "";

  const drainEvents = () => {
    if (!fs.existsSync(paths.eventsPath)) return;
    const stat = fs.statSync(paths.eventsPath);
    if (stat.size <= lastOffset) return;
    const fd = fs.openSync(paths.eventsPath, "r");
    let chunk = "";
    try {
      const len = stat.size - lastOffset;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, lastOffset);
      lastOffset += bytesRead;
      chunk = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const combined = pendingLine + chunk;
    const lines = combined.split("\n");
    pendingLine = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        emitStreamEvent(JSON.parse(trimmed), rawTextMode, tracker);
      } catch {
        // ignore partial line
      }
    }
  };

  let cur = initial;
  while (true) {
    drainEvents();
    cur = reapJobIfZombie(stateDir, jobId) || cur;
    if (terminalStatuses.has(cur.status)) {
      await new Promise((r) => setTimeout(r, 150));
      drainEvents();
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (rawTextMode) {
    if (cur.status === "completed") {
      if (!tracker.sawTextDelta && fs.existsSync(paths.markdownPath)) {
        const md = fs.readFileSync(paths.markdownPath, "utf8").trim();
        if (md) {
          process.stdout.write(md);
          tracker.sawTextDelta = true;
          tracker.endedWithNewline = md.endsWith("\n");
        }
      }
      if (tracker.sawTextDelta && !tracker.endedWithNewline) {
        process.stdout.write("\n");
      }
    } else {
      process.stderr.write(`[error] ${cur.error?.code || cur.status}: ${cur.error?.message || "Job did not complete"}\n`);
    }
  }
  process.exitCode = getExitCodeForJobState(cur);
}

function cmdStatus(stateDir, positionals) {
  const jobId = positionals[0];
  if (!jobId) fail("MISSING_JOB_ID", "Usage: web-ai-subagent status <jobId>");
  const state = reapJobIfZombie(stateDir, jobId);
  if (!state) fail("JOB_NOT_FOUND", `Job not found: ${jobId}`);
  printJson(formatStatusResponse(state));
}

function cmdResult(stateDir, positionals) {
  const jobId = positionals[0];
  if (!jobId) fail("MISSING_JOB_ID", "Usage: web-ai-subagent result <jobId>");
  const state = reapJobIfZombie(stateDir, jobId);
  if (!state) fail("JOB_NOT_FOUND", `Job not found: ${jobId}`);

  if (state.status !== "completed") {
    printJson({
      ...formatStatusResponse(state),
      ok: false,
    });
    return;
  }

  const paths = getJobPaths(stateDir, jobId);
  const resDoc = readJsonSafe(paths.resultPath, null);
  const telExtra = attachTelemetrySavings(stateDir, jobId, state, resDoc);
  const resToolHops = Array.isArray(resDoc?.tool_hops)
    ? resDoc.tool_hops
    : Array.isArray(state.tool_hops)
      ? state.tool_hops
      : [];
  const resPendingApproval = resDoc?.pending_approval ?? state.pending_approval ?? null;
  const commonFields = {
    thinking: resDoc?.thinking ?? state.thinking ?? null,
    thinking_active: resDoc?.thinking_active ?? state.thinking_active ?? null,
    driver: resDoc?.driver ?? state.driver ?? "auto",
    driver_active: resDoc?.driver_active ?? state.driver_active ?? state.driver_kind ?? null,
    safety: resDoc?.safety ?? state.safety ?? state.safety_mode ?? null,
    tools: resDoc?.tools ?? state.tools ?? "none",
    tool_hops: resToolHops,
    hop_count: Number(resDoc?.hop_count ?? state.hop_count ?? resToolHops.length) || 0,
    redactions_count: Number(resDoc?.redactions_count ?? state.redactions_count ?? 0) || 0,
    pending_approval: resPendingApproval,
    approval_command: buildApprovalCommand(jobId, resPendingApproval),
    workspace_changes: resDoc?.workspace_changes ?? state.workspace_changes ?? null,
    gemini_plus: Boolean(resDoc?.gemini_plus ?? state.gemini_plus),
    gemini_tool: resDoc?.gemini_tool ?? state.gemini_tool ?? null,
    gemini_apps: Array.isArray(resDoc?.gemini_apps)
      ? resDoc.gemini_apps
      : Array.isArray(state.gemini_apps)
        ? state.gemini_apps
        : [],
    session: resDoc?.session ?? state.session ?? null,
    downloaded_files: Array.isArray(resDoc?.downloaded_files)
      ? resDoc.downloaded_files
      : Array.isArray(state.downloaded_files)
        ? state.downloaded_files
        : [],
    files: Array.isArray(resDoc?.files) ? resDoc.files : Array.isArray(state.files) ? state.files : [],
    dirs: Array.isArray(resDoc?.dirs) ? resDoc.dirs : Array.isArray(state.dirs) ? state.dirs : [],
    mounted_dirs: Array.isArray(resDoc?.mounted_dirs) ? resDoc.mounted_dirs : Array.isArray(state.mounted_dirs) ? state.mounted_dirs : [],
    auto_attach_paths: resDoc?.auto_attach_paths ?? state.auto_attach_paths ?? "auto",
    max_auto_attach_retries: Number.isInteger(resDoc?.max_auto_attach_retries) ? resDoc.max_auto_attach_retries : (Number.isInteger(state.max_auto_attach_retries) ? state.max_auto_attach_retries : 1),
    auto_attach: resDoc?.auto_attach ?? state.auto_attach ?? null,
    local_bridge: resDoc?.local_bridge ?? state.local_bridge ?? null,
    local_bridge_status: resDoc?.local_bridge_status ?? state.local_bridge_status ?? null,
    local_bridge_device: resDoc?.local_bridge_device ?? state.local_bridge_device ?? null,
    on_approval: resDoc?.on_approval ?? state.on_approval ?? null,
    allow_degraded: resDoc?.allow_degraded ?? Boolean(state.allow_degraded),
    source: resDoc?.source ?? state.source ?? "cli",
    ...telExtra,
  };

  if (resDoc) {
    printJson({
      ok: true,
      job_id: resDoc.job_id || state.job_id,
      provider: resDoc.provider || state.provider,
      mode: resDoc.mode || state.mode,
      model: resDoc.model ?? state.model ?? null,
      model_active: resDoc.model_active ?? state.model_active ?? null,
      ...commonFields,
      status: "completed",
      extraction_mode: resDoc.extraction_mode || state.extraction_mode || "dom_fallback",
      markdown: resDoc.markdown || "",
      citations: Array.isArray(resDoc.citations) ? resDoc.citations : [],
      elapsed_sec: resDoc.elapsed_sec ?? computeElapsedSec(state),
      completed_at: resDoc.completed_at || state.completed_at,
      meta: resDoc.meta ?? state.meta ?? null,
      artifacts: {
        markdown_path: paths.markdownPath,
        result_path: paths.resultPath,
        events_path: paths.eventsPath,
      },
    });
    return;
  }

  const markdown = fs.existsSync(paths.markdownPath) ? fs.readFileSync(paths.markdownPath, "utf8") : "";
  printJson({
    ok: true,
    job_id: state.job_id,
    provider: state.provider,
    mode: state.mode,
    model: state.model ?? null,
    model_active: state.model_active ?? null,
    ...commonFields,
    status: "completed",
    extraction_mode: state.extraction_mode || "dom_fallback",
    markdown,
    citations: [],
    elapsed_sec: computeElapsedSec(state),
    completed_at: state.completed_at,
    meta: state.meta ?? null,
    artifacts: {
      markdown_path: paths.markdownPath,
      result_path: paths.resultPath,
      events_path: paths.eventsPath,
    },
  });
}

function cmdList(stateDir, flags) {
  const limit = flags.limit ? Number(flags.limit) : 20;
  let jobs = listJobs(stateDir, Math.max(1, limit * 3));
  if (flags.provider) {
    jobs = jobs.filter((j) => j.provider === flags.provider);
  }
  if (flags.status) {
    jobs = jobs.filter((j) => j.status === flags.status);
  }
  jobs = jobs.slice(0, Math.max(1, limit)).map((j) => ({
    job_id: j.job_id,
    provider: j.provider,
    mode: j.mode,
    model: j.model || null,
    thinking: j.thinking || null,
    driver: j.driver || "auto",
    driver_active: j.driver_active || j.driver_kind || null,
    safety: j.safety || j.safety_mode || null,
    session_id: j.session?.session_id || null,
    conversation_url: j.session?.conversation_url || null,
    topic: j.topic || j.session?.topic || null,
    downloaded_count: Array.isArray(j.downloaded_files) ? j.downloaded_files.length : 0,
    hop_count: Number(j.hop_count ?? (Array.isArray(j.tool_hops) ? j.tool_hops.length : 0)) || 0,
    redactions_count: Number(j.redactions_count || 0),
    pending_approval: j.pending_approval ? { call_id: j.pending_approval.call_id, tool: j.pending_approval.tool, risk: j.pending_approval.risk } : null,
    files: Array.isArray(j.files) ? j.files : [],
    dirs: Array.isArray(j.dirs) ? j.dirs : [],
    auto_attach: j.auto_attach || null,
    local_bridge: j.local_bridge || null,
    local_bridge_status: j.local_bridge_status || null,
    on_approval: j.on_approval || null,
    allow_degraded: Boolean(j.allow_degraded),
    source: j.source || "cli",
    status: j.status,
    phase: j.phase || j.status,
    elapsed_sec: computeElapsedSec(j),
    saved_usd_est:
      typeof j.saved_usd_est === "number"
        ? j.saved_usd_est
        : typeof j.telemetry_summary?.saved_usd_est === "number"
          ? j.telemetry_summary.saved_usd_est
          : null,
    created_at: j.created_at,
    completed_at: j.completed_at || null,
    needs_human_reason: j.needs_human_reason || null,
  }));
  printJson({
    ok: true,
    state_dir: stateDir,
    count: jobs.length,
    jobs,
  });
}

function cmdStats(stateDir) {
  ensureStateDirs(stateDir);
  const summary = summarizeTelemetryLedger(stateDir, { scope: "all_time" });
  const todaySaved = formatUsdEst(summary.today?.saved_usd_est);
  const allTimeSaved = formatUsdEst(summary.all_time?.saved_usd_est);
  printJson({
    ok: true,
    state_dir: stateDir,
    summary_line: `today=${summary.today.runs} runs (${todaySaved}) | all_time=${summary.all_time.runs} runs (${allTimeSaved})`,
    ...summary,
  });
}

async function cmdPricingSync(stateDir, flags) {
  ensureStateDirs(stateDir);
  const url = typeof flags.url === "string" && flags.url.trim() ? flags.url.trim() : undefined;
  const timeoutMsRaw = Number(flags["timeout-ms"]);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 1000 ? timeoutMsRaw : undefined;
  try {
    const res = await syncLiteLlmPricingCache(stateDir, { url, timeoutMs });
    printJson({
      ok: true,
      state_dir: stateDir,
      ...res,
    });
  } catch (err) {
    const fallbackMeta = getPricingMeta(stateDir);
    fail("PRICING_SYNC_FAILED", err?.message || String(err), {
      state_dir: stateDir,
      fallback_pricing_meta: fallbackMeta,
    });
  }
}

async function loadSafetyModule() {
  try {
    return await import("../src/safety/index.mjs");
  } catch {
    return null;
  }
}

async function loadSessionsModule() {
  try {
    return await import("../src/sessions/index.mjs");
  } catch {
    return null;
  }
}

async function loadDriverResolverModule() {
  try {
    return await import("../src/drivers/resolver.mjs");
  } catch {
    return null;
  }
}

async function loadPathsModule() {
  try {
    return await import("../src/config/paths.mjs");
  } catch {
    return null;
  }
}

async function cmdSessions(stateDir, positionals, flags) {
  ensureStateDirs(stateDir);
  const action = String(positionals[0] || "list").trim().toLowerCase();
  const sessionsMod = await loadSessionsModule();
  if (!sessionsMod) {
    fail("SESSIONS_MODULE_UNAVAILABLE", "Sessions module (src/sessions/index.mjs) is not installed.");
  }

  if (action === "list" || action === "ls") {
    const provider = typeof flags.provider === "string" && flags.provider.trim()
      ? validateProvider(flags.provider.trim().toLowerCase())
      : undefined;
    const topic = typeof flags.topic === "string" && flags.topic.trim() ? flags.topic.trim() : undefined;
    const limit = flags.limit ? Math.max(1, Number(flags.limit)) : 30;
    const sessions = sessionsMod.listSessions(stateDir, { provider, topic, limit });
    printJson({
      ok: true,
      state_dir: stateDir,
      count: sessions.length,
      sessions,
    });
    return;
  }

  if (action === "show" || action === "get") {
    const ref = positionals[1];
    if (!ref) {
      throw new PreconditionError("MISSING_SESSION_REF", "Usage: web-ai-subagent sessions show <ref>");
    }
    const session = sessionsMod.getSession(stateDir, ref);
    if (!session) {
      throw new PreconditionError("SESSION_NOT_FOUND", `Session not found: ${ref}`);
    }
    printJson({
      ok: true,
      state_dir: stateDir,
      session,
    });
    return;
  }

  if (action === "delete" || action === "rm") {
    const ref = positionals[1];
    if (!ref) {
      throw new PreconditionError("MISSING_SESSION_REF", "Usage: web-ai-subagent sessions delete <ref>");
    }
    const res = sessionsMod.deleteSession(stateDir, ref);
    if (!res || (typeof res === "object" && res.deleted === false)) {
      throw new PreconditionError("SESSION_NOT_FOUND", `Session not found: ${ref}`);
    }
    printJson({
      ok: true,
      state_dir: stateDir,
      deleted: true,
      ref,
      ...(typeof res === "object" ? res : {}),
    });
    return;
  }

  throw new PreconditionError(
    "INVALID_SESSIONS_ACTION",
    `Unknown sessions subcommand "${action}". Expected "list", "show <ref>", or "delete <ref>".`
  );
}

async function loadAdaptersModule() {
  try {
    return await import("../src/adapters/index.mjs");
  } catch {
    return null;
  }
}

async function loadAdapterContractModule() {
  try {
    return await import("../src/adapters/contract.mjs");
  } catch {
    return null;
  }
}

function extractAdapterExportFromModule(mod) {
  if (!mod || typeof mod !== "object") return null;
  if (mod.default && typeof mod.default === "object" && (mod.default.provider || mod.default.selectors)) {
    return mod.default;
  }
  for (const key of ["ADAPTER", "TEMPLATE_ADAPTER"]) {
    if (mod[key] && typeof mod[key] === "object") return mod[key];
  }
  for (const [key, val] of Object.entries(mod)) {
    if (key.endsWith("_ADAPTER") && val && typeof val === "object") return val;
  }
  for (const val of Object.values(mod)) {
    if (val && typeof val === "object" && !Array.isArray(val) && typeof val.provider === "string" && val.selectors) {
      return val;
    }
  }
  return mod.default ?? null;
}

async function cmdAdapters(positionals, flags) {
  const action = String(positionals[0] || "list").trim().toLowerCase();
  const adaptersMod = await loadAdaptersModule();
  const contractMod = await loadAdapterContractModule();
  if (!adaptersMod || !contractMod) {
    fail("ADAPTERS_MODULE_UNAVAILABLE", "Adapter registry or contract module is not available.");
  }

  let external = null;
  if (typeof adaptersMod.loadExternalAdapters === "function") {
    const dir = typeof flags["adapters-dir"] === "string" && flags["adapters-dir"].trim()
      ? flags["adapters-dir"].trim()
      : undefined;
    if (dir || process.env.WEB_AI_ADAPTERS_DIR) {
      external = await adaptersMod.loadExternalAdapters({ dir });
    }
  }

  if (action === "list" || action === "ls") {
    const rawList = typeof adaptersMod.listAdapters === "function"
      ? adaptersMod.listAdapters()
      : Object.values(adaptersMod.ADAPTERS || {});
    const items = rawList.map((adapter) => {
      const v = contractMod.validateAdapter(adapter);
      return {
        provider: adapter.provider || v.provider || null,
        displayName: adapter.displayName || null,
        url: adapter.url || null,
        supportedModes: Array.isArray(adapter.supportedModes) ? adapter.supportedModes : [],
        schemaVersion: adapter.schemaVersion || v.schemaVersion || contractMod.ADAPTER_SCHEMA_VERSION,
        valid: Boolean(v.ok),
        errors: v.errors || [],
        warnings: v.warnings || [],
        capabilities: v.capabilities || null,
      };
    });
    printJson({
      ok: true,
      schema_version: contractMod.ADAPTER_SCHEMA_VERSION,
      count: items.length,
      adapters: items,
      ...(external ? { external } : {}),
    });
    return;
  }

  if (action === "validate" || action === "check") {
    const targetPath = positionals[1];
    if (!targetPath) {
      let results = [];
      let allOk = true;
      if (typeof adaptersMod.validateAllAdapters === "function") {
        const raw = adaptersMod.validateAllAdapters();
        if (Array.isArray(raw)) {
          results = raw;
          allOk = raw.every((r) => Boolean(r && r.ok));
        } else if (raw && typeof raw === "object") {
          results = Array.isArray(raw.results)
            ? raw.results
            : Array.isArray(raw.adapters)
              ? raw.adapters
              : Object.values(raw.byProvider || {});
          allOk = typeof raw.ok === "boolean" ? raw.ok : results.every((r) => Boolean(r && r.ok));
        }
      } else {
        const rawList = Object.values(adaptersMod.ADAPTERS || {});
        results = rawList.map((a) => contractMod.validateAdapter(a));
        allOk = results.every((r) => Boolean(r && r.ok));
      }

      printJson({
        ok: allOk,
        schema_version: contractMod.ADAPTER_SCHEMA_VERSION,
        count: results.length,
        results,
      });
      if (!allOk) {
        process.exitCode = EXIT_CODES.PRECONDITION_ERROR;
      }
      return;
    }

    const absPath = path.resolve(targetPath);
    if (!fs.existsSync(absPath)) {
      throw new PreconditionError("ADAPTER_FILE_NOT_FOUND", `Adapter file not found: ${absPath}`);
    }
    let mod;
    try {
      mod = await import(pathToFileURL(absPath).href);
    } catch (err) {
      printJson({
        ok: false,
        file: absPath,
        schema_version: contractMod.ADAPTER_SCHEMA_VERSION,
        errors: [`Failed to import adapter module: ${err?.message || String(err)}`],
        warnings: [],
      });
      process.exitCode = EXIT_CODES.PRECONDITION_ERROR;
      return;
    }

    const candidate = extractAdapterExportFromModule(mod);
    const validation = contractMod.validateAdapter(candidate);
    printJson({
      ok: Boolean(validation.ok),
      file: absPath,
      schema_version: validation.schemaVersion || contractMod.ADAPTER_SCHEMA_VERSION,
      provider: validation.provider || candidate?.provider || null,
      errors: validation.errors || [],
      warnings: validation.warnings || [],
      capabilities: validation.capabilities || null,
    });
    if (!validation.ok) {
      process.exitCode = EXIT_CODES.PRECONDITION_ERROR;
    }
    return;
  }

  throw new PreconditionError(
    "INVALID_ADAPTERS_ACTION",
    `Unknown adapters subcommand "${action}". Expected "list" or "validate [filePath]".`
  );
}

async function loadToolsModule() {
  try {
    return await import("../src/tools/index.mjs");
  } catch {
    return null;
  }
}

async function loadApprovalsModule() {
  try {
    return await import("../src/tools/approvals.mjs");
  } catch {
    return null;
  }
}

async function cmdApprove(stateDir, positionals, flags) {
  const jobId = positionals[0];
  const callId = positionals[1];
  if (!jobId || !callId) {
    throw new PreconditionError(
      "MISSING_APPROVAL_ARGS",
      "Usage: web-ai-subagent approve <jobId> <callId> (--yes | --no | --abort) [--json]"
    );
  }
  const picks = [
    flags.yes ? "approve" : null,
    flags.no ? "deny" : null,
    flags.abort ? "abort" : null,
  ].filter(Boolean);
  if (picks.length !== 1) {
    throw new PreconditionError(
      "INVALID_APPROVAL_DECISION",
      "Specify exactly one decision flag: --yes, --no, or --abort."
    );
  }
  const decision = picks[0];
  const approvalsMod = await loadApprovalsModule();
  if (!approvalsMod || typeof approvalsMod.resolveJobApproval !== "function") {
    fail("APPROVALS_MODULE_UNAVAILABLE", "Approvals module (src/tools/approvals.mjs) is not available.");
  }

  ensureStateDirs(stateDir);
  const res = await approvalsMod.resolveJobApproval(stateDir, jobId, callId, {
    decision,
    actor: "cli",
    resumeRunner: flags["no-spawn"]
      ? undefined
      : async ({ stateDir: sd, jobId: jid }) =>
          runResearchJob(sd, jid, {
            wechatAlert: Boolean(flags["wechat-alert"]),
          }),
  });

  const paths = getJobPaths(stateDir, jobId);
  const finalState = res?.state || readJsonSafe(paths.statePath, null);
  const resDoc = finalState?.status === "completed" ? readJsonSafe(paths.resultPath, null) : null;
  const markdown =
    resDoc?.markdown ??
    (finalState?.status === "completed" && fs.existsSync(paths.markdownPath)
      ? fs.readFileSync(paths.markdownPath, "utf8")
      : null);
  const workspaceChanges = resDoc?.workspace_changes ?? finalState?.workspace_changes ?? null;

  printJson({
    ok: true,
    job_id: jobId,
    call_id: callId,
    decision,
    ...res,
    ...(markdown !== null ? { markdown } : {}),
    ...(workspaceChanges ? { workspace_changes: workspaceChanges } : {}),
  });
}

async function cmdTools(positionals, flags) {
  const action = String(positionals[0] || "list").trim().toLowerCase();
  if (action !== "list" && action !== "ls") {
    throw new PreconditionError(
      "INVALID_TOOLS_ACTION",
      `Unknown tools subcommand "${action}". Expected "list".`
    );
  }
  const toolsMod = await loadToolsModule();
  if (!toolsMod || typeof toolsMod.createToolRegistry !== "function") {
    fail("TOOLS_MODULE_UNAVAILABLE", "Tools registry module (src/tools/index.mjs) is not available.");
  }

  const rawTools = flags.tools === true ? "" : flags.tools;
  const toolsMode =
    rawTools !== undefined && rawTools !== null && String(rawTools).trim() !== ""
      ? String(rawTools).trim()
      : "readonly";
  const workspace = typeof flags.workspace === "string" && flags.workspace.trim() ? flags.workspace.trim() : null;
  const skillDirs = Array.isArray(flags.skill)
    ? flags.skill.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const allowSkills = Array.isArray(flags["allow-skill"])
    ? flags["allow-skill"]
        .flatMap((entry) => String(entry || "").split(","))
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const toolConfigPath = typeof flags["tool-config"] === "string" && flags["tool-config"].trim()
    ? flags["tool-config"].trim()
    : null;

  const registry = toolsMod.createToolRegistry({
    toolsMode,
    workspace,
    skillDirs,
    allowSkills,
    toolConfigPath,
  });
  const specs = typeof registry.listToolSpecs === "function" ? registry.listToolSpecs() : registry.tools || [];
  printJson({
    ok: true,
    enabled: Boolean(registry.enabled),
    tools_mode: toolsMode,
    workspace: registry.wsRoot || workspace || null,
    count: specs.length,
    tools: specs,
  });
}

async function cmdSafety(stateDir, positionals, flags) {
  ensureStateDirs(stateDir);
  const action = String(positionals[0] || "status").trim().toLowerCase();
  const safetyMod = await loadSafetyModule();
  if (!safetyMod) {
    fail("SAFETY_MODULE_UNAVAILABLE", "Safety policy engine (src/safety/index.mjs) is not installed.");
  }

  if (action === "status" || action === "show" || action === "get") {
    const snapshot = safetyMod.getSafetyStatusSnapshot(stateDir);
    printJson({
      ok: true,
      state_dir: stateDir,
      ...snapshot,
    });
    return;
  }

  if (action === "set") {
    const mode = String(positionals[1] || flags.mode || "").trim().toLowerCase();
    if (!VALID_SAFETY_MODES.has(mode)) {
      throw new PreconditionError(
        SAFETY_ERROR_CODES.INVALID_SAFETY_MODE,
        `Usage: web-ai-subagent safety set <safe|turbo> [--accept-risk] (received "${mode || ""}").`
      );
    }
    const acceptRisk = Boolean(flags["accept-risk"]);
    const ttlMin = flags["ttl-min"] ? Number(flags["ttl-min"]) : null;
    const ttlMs = ttlMin && Number.isFinite(ttlMin) && ttlMin > 0 ? Math.round(ttlMin * 60 * 1000) : undefined;
    safetyMod.setSafetyMode(stateDir, {
      mode,
      acceptRisk,
      ttlMs,
      source: "cli",
    });
    const snapshot = safetyMod.getSafetyStatusSnapshot(stateDir);
    printJson({
      ok: true,
      state_dir: stateDir,
      ...snapshot,
    });
    return;
  }

  throw new PreconditionError(
    "INVALID_SAFETY_ACTION",
    `Unknown safety subcommand "${action}". Expected "status" or "set <safe|turbo>".`
  );
}

function cmdResume(stateDir, flags) {
  const provider = validateProvider(flags.provider);
  const res = resetCircuitBreaker(stateDir, provider);
  printJson({
    ok: true,
    ...res,
  });
}

function resolveCompareProviders(flags) {
  if (flags.all) {
    return ["gemini", "chatgpt", "deepseek", "claude"];
  }
  if (typeof flags.providers === "string" && flags.providers.trim()) {
    const rawList = flags.providers
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const deduped = [];
    for (const p of rawList) {
      validateProvider(p);
      if (!deduped.includes(p)) deduped.push(p);
    }
    if (deduped.length === 0) {
      throw new PreconditionError("INVALID_PROVIDER", "Provide at least one provider in --providers.");
    }
    return deduped;
  }
  return ["gemini", "chatgpt"];
}

async function cmdCompare(stateDir, flags) {
  const targetProviders = resolveCompareProviders(flags);
  const prompt = resolvePromptFromFlags(flags);
  const meta = parseMetaJson(flags["meta-json"]);
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];
  const rawFiles = Array.isArray(flags.file) ? flags.file : [];
  const rawDirs = [
    ...(Array.isArray(flags.dir) ? flags.dir : []),
    ...(Array.isArray(flags.folder) ? flags.folder : []),
  ].filter(Boolean);
  const timeoutSec = flags["timeout-sec"] ? Number(flags["timeout-sec"]) : undefined;
  const source = flags.source === "workbench" ? "workbench" : "cli";
  const extra = validateDriverSafetyAndSessionFlags(flags);

  const specs = targetProviders.map((provider) => {
    const isGem = provider === "gemini";
    const isGpt = provider === "chatgpt";
    const isDs = provider === "deepseek";
    const isClaude = provider === "claude";
    const wantsLocalBridge = flags["local-bridge"] === true ? "auto" : flags["local-bridge"];
    const gemTaskMode = isGem && (Boolean(flags.task) || (Boolean(extra.workspace) && wantsLocalBridge && wantsLocalBridge !== "off"));
    const base = normalizeRunSpec(
      {
        provider,
        model: isGem ? (typeof flags.model === "string" && flags.model.trim() ? flags.model.trim() : "hydrogen") : (isClaude && typeof flags.model === "string" && flags.model.trim() ? flags.model.trim() : undefined),
        thinking: isGem || isDs || isClaude ? (flags.thinking === true ? "" : flags.thinking) : undefined,
        search: Boolean(flags.search) && !gemTaskMode,
        deepResearch: isDs ? false : Boolean(flags["deep-research"]) && !gemTaskMode,
        task: gemTaskMode,
        localBridge: isGem || isGpt ? wantsLocalBridge : undefined,
        workspace: extra.workspace,
        onApproval: flags["on-approval"],
        allowDegraded: Boolean(flags["allow-degraded"]),
        driver: extra.driver,
        cdpUrl: extra.cdpUrl,
        safety: extra.safety,
        acceptRisk: extra.acceptRisk,
        headless: extra.headless,
        session: extra.session,
        continueLast: extra.continueLast,
        topic: extra.topic,
        route: extra.route,
        downloadArtifacts: extra.downloadArtifacts,
        files: rawFiles,
        dirs: rawDirs,
        allowDirs,
        autoAttachPaths: flags["auto-attach-paths"],
        maxAutoAttachRetries: flags["max-auto-attach-retries"],
        prompt,
        timeoutSec,
        source,
      },
      { stateDir, isTTY: Boolean(process.stdout.isTTY), extraDirs: allowDirs, prompt }
    );
    return { ...base, ...extra };
  });

  ensureStateDirs(stateDir);
  const startedMs = Date.now();

  const runProvider = async (spec) => {
    const breaker = getCircuitBreaker(stateDir, spec.provider);
    if (breaker.state === "OPEN") {
      const { jobId, state } = createInitialJob(stateDir, {
        spec,
        prompt,
        idempotencyKey: null,
        meta,
        status: "blocked_by_circuit",
        phase: "blocked_by_circuit",
        error: {
          code: "CIRCUIT_BREAKER_OPEN",
          category: "RUNTIME_ERROR",
          message: `Circuit breaker is OPEN for ${spec.provider} (${breaker.reason || "previous wall"}).`,
        },
      });
      return { ok: false, job_id: jobId, provider: spec.provider, status: "blocked_by_circuit", error: state.error };
    }
    const { jobId } = createInitialJob(stateDir, {
      spec,
      prompt,
      idempotencyKey: null,
      meta,
      status: "queued",
      phase: "queued",
    });
    const out = await runResearchJob(stateDir, jobId, {
      wechatAlert: Boolean(flags["wechat-alert"]),
    });
    return out;
  };

  const results = await Promise.all(specs.map((spec) => runProvider(spec)));
  const elapsedSec = Number(((Date.now() - startedMs) / 1000).toFixed(1));

  const perProvider = {};
  let anyOk = false;
  let totalSaved = 0;
  const allDownloaded = [];

  for (let i = 0; i < targetProviders.length; i += 1) {
    const p = targetProviders[i];
    const r = results[i];
    perProvider[p] = r;
    if (r && (r.status === "completed" || r.ok)) anyOk = true;
    totalSaved += Number(r?.saved_usd_est ?? r?.telemetry?.saved_usd_est ?? 0) || 0;
    if (Array.isArray(r?.downloaded_files)) {
      for (const f of r.downloaded_files) {
        allDownloaded.push({ provider: p, job_id: r.job_id || null, ...f });
      }
    }
  }
  totalSaved = Number(totalSaved.toFixed(4));

  printJson({
    ok: anyOk,
    command: "compare",
    providers: targetProviders,
    elapsed_sec: elapsedSec,
    prompt_chars: prompt.length,
    saved_usd_est: totalSaved,
    saved_usd_label: formatUsdEst(totalSaved),
    job_ids: results.map((r) => r?.job_id).filter(Boolean),
    downloaded_files: allDownloaded,
    ...perProvider,
  });

  if (!anyOk) {
    process.exit(EXIT_CODES.RUNTIME_ERROR);
  }
}

async function cmdServe(stateDir, flags) {
  const host = typeof flags.host === "string" && flags.host.trim() ? flags.host.trim() : "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new PreconditionError(
      "INVALID_HOST",
      `Web workbench must bind strictly to 127.0.0.1 for local security (received "${host}").`
    );
  }
  const port = flags.port !== undefined && flags.port !== true ? Number(flags.port) : 3858;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new PreconditionError("INVALID_PORT", `Invalid --port "${flags.port}". Expected integer 0-65535.`);
  }
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];

  ensureStateDirs(stateDir);
  const { createWebServer } = await import("../src/web-server.mjs");
  const server = createWebServer({ stateDir, host, port, allowDirs });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const shutdown = () => {
        server.close(() => resolve());
        setTimeout(() => process.exit(0), 1500).unref();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);

      printJson({
        ok: true,
        url: `http://${host}:${actualPort}/`,
        host,
        port: actualPort,
        state_dir: stateDir,
        allowed_roots: getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs }),
        pid: process.pid,
      });
    });
  });
}

function checkExecutable(filePath) {
  if (!filePath) return { path: null, exists: false, executable: false };
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return { path: filePath, exists: true, executable: true };
  } catch {
    return { path: filePath, exists: fs.existsSync(filePath), executable: false };
  }
}

function resolveStagingDirPath(stateDir) {
  if (typeof lockStore.getStagingDir === "function") {
    return lockStore.getStagingDir(stateDir);
  }
  return path.join(stateDir, "staging");
}

function inspectStagingStats(stateDir) {
  const stagingDir = resolveStagingDirPath(stateDir);
  if (!fs.existsSync(stagingDir)) {
    return { path: stagingDir, exists: false, entries: 0, file_count: 0, total_bytes: 0 };
  }
  let entries = 0;
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      try {
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          fileCount += 1;
          totalBytes += fs.statSync(full).size;
        }
      } catch {
        // ignore transient file races
      }
    }
  };

  try {
    const top = fs.readdirSync(stagingDir, { withFileTypes: true });
    entries = top.length;
    walk(stagingDir);
  } catch {
    // ignore
  }
  return { path: stagingDir, exists: true, entries, file_count: fileCount, total_bytes: totalBytes };
}

function fallbackCleanupStaleStaging(stateDir, maxAgeMs = 0) {
  const stagingDir = resolveStagingDirPath(stateDir);
  if (!fs.existsSync(stagingDir)) {
    return { removed: 0, kept: 0 };
  }
  const activeUploadIds = new Set();
  const activeStatuses = new Set([...ACTIVE_STATUSES, "waiting_human"]);
  for (const job of listJobs(stateDir, 200)) {
    if (!activeStatuses.has(job.status)) continue;
    if (Array.isArray(job.upload_ids)) {
      for (const id of job.upload_ids) activeUploadIds.add(String(id));
    }
    if (Array.isArray(job.files)) {
      for (const f of job.files) {
        if (typeof f !== "string") continue;
        const rel = path.relative(stagingDir, f);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          activeUploadIds.add(rel.split(path.sep)[0]);
        }
      }
    }
  }

  let removed = 0;
  let kept = 0;
  const now = Date.now();
  for (const ent of fs.readdirSync(stagingDir, { withFileTypes: true })) {
    const full = path.join(stagingDir, ent.name);
    if (activeUploadIds.has(ent.name)) {
      kept += 1;
      continue;
    }
    try {
      const stat = fs.statSync(full);
      if (maxAgeMs > 0 && now - stat.mtimeMs < maxAgeMs) {
        kept += 1;
        continue;
      }
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      kept += 1;
    }
  }
  return { removed, kept };
}

function cleanDeadPidStaleLocks(stateDir) {
  const locks = inspectLocks(stateDir);
  const removed = [];
  for (const lock of locks) {
    if (!lock.alive) {
      let ok = false;
      try {
        ok = releaseProviderLock(stateDir, lock.provider, lock.job_id || undefined);
      } catch {
        ok = false;
      }
      if (!ok && lock.path && fs.existsSync(lock.path)) {
        try {
          fs.unlinkSync(lock.path);
          ok = true;
        } catch {
          ok = false;
        }
      }
      if (ok) {
        removed.push({
          provider: lock.provider,
          job_id: lock.job_id,
          pid: lock.pid,
          path: lock.path,
        });
      }
    }
  }
  return removed;
}

async function cmdDoctor(stateDir, flags = {}) {
  let stateDirWritable = false;
  let stateDirError = null;
  try {
    ensureStateDirs(stateDir);
    const probe = path.join(stateDir, "tmp", `.doctor-${process.pid}`);
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    stateDirWritable = true;
  } catch (err) {
    stateDirError = String(err);
  }

  let cleaned = null;
  if (flags.clean && stateDirWritable) {
    const stagingClean =
      typeof lockStore.cleanupStaleStaging === "function"
        ? lockStore.cleanupStaleStaging(stateDir, 0)
        : fallbackCleanupStaleStaging(stateDir, 0);
    const staleLocksRemoved = cleanDeadPidStaleLocks(stateDir);
    cleaned = {
      staging: stagingClean,
      stale_locks_removed: staleLocksRemoved,
    };
  }

  const egoBrowser = checkExecutable(resolveEgoBrowserBin());
  const handoffAlert = checkExecutable(resolveHandoffAlertBin());
  const staging = stateDirWritable
    ? inspectStagingStats(stateDir)
    : { path: resolveStagingDirPath(stateDir), exists: false, entries: 0, file_count: 0, total_bytes: 0 };
  const locks = stateDirWritable ? inspectLocks(stateDir) : [];
  const allowDirs = Array.isArray(flags["allow-dir"]) ? flags["allow-dir"].filter(Boolean) : [];
  const allowedRoots = getDefaultAllowedRoots({ stateDir, extraDirs: allowDirs });
  const circuitBreakers = {
    gemini: getCircuitBreaker(stateDir, "gemini"),
    chatgpt: getCircuitBreaker(stateDir, "chatgpt"),
    deepseek: getCircuitBreaker(stateDir, "deepseek"),
    claude: getCircuitBreaker(stateDir, "claude"),
  };

  let safety = null;
  const safetyMod = await loadSafetyModule();
  if (safetyMod && stateDirWritable) {
    try {
      safety = safetyMod.getSafetyStatusSnapshot(stateDir);
    } catch {
      safety = null;
    }
  }

  let drivers = null;
  const resolverMod = await loadDriverResolverModule();
  if (resolverMod && typeof resolverMod.probeAvailableDrivers === "function") {
    try {
      const driverOpts = normalizeDriverOptions({
        driver: flags.driver === true ? undefined : flags.driver,
        cdpUrl: flags["cdp-url"] === true ? undefined : flags["cdp-url"],
      });
      drivers = await resolverMod.probeAvailableDrivers(driverOpts);
    } catch {
      drivers = null;
    }
  }

  let stateAnchor = null;
  const pathsMod = await loadPathsModule();
  if (pathsMod && typeof pathsMod.readExternalStateAnchor === "function") {
    try {
      stateAnchor = pathsMod.readExternalStateAnchor();
    } catch {
      stateAnchor = null;
    }
  }

  const statsSummary = stateDirWritable ? summarizeTelemetryLedger(stateDir, { scope: "all_time" }) : null;
  const anyDriverReady = Boolean(egoBrowser.executable || drivers?.ego?.available || drivers?.cdp?.available);
  const ok = Boolean(anyDriverReady && stateDirWritable);
  const pkg = readPackageMeta();

  const report = {
    ok,
    package: pkg.name,
    version: pkg.version,
    node_version: process.version,
    state_dir: {
      path: stateDir,
      writable: stateDirWritable,
      anchor: stateAnchor,
      error: stateDirError,
    },
    staging,
    allowed_roots: allowedRoots,
    ego_browser: egoBrowser,
    ego_handoff_alert: handoffAlert,
    drivers,
    safety,
    locks,
    circuit_breakers: circuitBreakers,
    telemetry_savings: statsSummary
      ? {
          today_runs: statsSummary.today.runs,
          today_saved_usd_est: statsSummary.today.saved_usd_est,
          today_label: formatUsdEst(statsSummary.today.saved_usd_est),
          all_time_runs: statsSummary.all_time.runs,
          all_time_saved_usd_est: statsSummary.all_time.saved_usd_est,
          all_time_label: formatUsdEst(statsSummary.all_time.saved_usd_est),
        }
      : null,
  };
  if (cleaned) {
    report.cleaned = cleaned;
  }
  printJson(report);
}

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.version || command === "version") {
    const pkg = readPackageMeta();
    if (flags.json) {
      printJson({ ok: true, name: pkg.name, version: pkg.version, node_version: process.version });
    } else {
      process.stdout.write(`${pkg.name} v${pkg.version}\n`);
    }
    return;
  }

  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const stateDir = resolveStateDir(typeof flags["state-dir"] === "string" ? flags["state-dir"] : undefined);

  switch (command) {
    case "submit":
      await cmdSubmit(stateDir, flags);
      break;
    case "run":
      await cmdRun(stateDir, flags);
      break;
    case "loop":
      await cmdRun(stateDir, flags, { requireVerify: true });
      break;
    case "compare":
      await cmdCompare(stateDir, flags);
      break;
    case "sessions":
      await cmdSessions(stateDir, positionals, flags);
      break;
    case "adapters":
      await cmdAdapters(positionals, flags);
      break;
    case "approve":
      await cmdApprove(stateDir, positionals, flags);
      break;
    case "tools":
      await cmdTools(positionals, flags);
      break;
    case "safety":
      await cmdSafety(stateDir, positionals, flags);
      break;
    case "stats":
      cmdStats(stateDir);
      break;
    case "pricing-sync":
      await cmdPricingSync(stateDir, flags);
      break;
    case "ui":
    case "serve":
      await cmdServe(stateDir, flags);
      break;
    case "watch":
      await cmdWatch(stateDir, positionals, flags);
      break;
    case "status":
      cmdStatus(stateDir, positionals);
      break;
    case "result":
      cmdResult(stateDir, positionals);
      break;
    case "list":
      cmdList(stateDir, flags);
      break;
    case "resume":
      cmdResume(stateDir, flags);
      break;
    case "doctor":
      await cmdDoctor(stateDir, flags);
      break;
    default:
      fail("UNKNOWN_COMMAND", `Unknown subcommand: ${command}. Run "web-ai-subagent --help".`);
  }
}

main().catch((err) => {
  if (err instanceof PreconditionError || err?.category === "PRECONDITION_ERROR") {
    failPrecondition(err);
  }
  fail("UNHANDLED_ERROR", err && err.message ? err.message : String(err));
});
