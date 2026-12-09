#!/usr/bin/env node
/**
 * Portable zero-dependency MCP stdio entry point for `web-ai-subagent-mcp`.
 *
 * Strictly guarantees ZERO non-JSON-RPC bytes on stdout.
 * - If an Antigravity MCP App plugin server is installed locally (via WEB_AI_MCP_SERVER
 *   or ~/.gemini/config/plugins/web-ai-research/scripts/mcp-server.mjs), delegates to it
 *   so interactive SEP-1865 UI resources (subagent-card.html / cockpit.html) are exposed.
 * - Otherwise runs the built-in standalone JSON-RPC 2.0 stdio MCP server directly over
 *   the local package engine (`../src/*` + `../bin/cli.mjs`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.resolve(__dirname, "./cli.mjs");

function resolveDelegatedServerPath() {
  const candidates = [
    process.env.WEB_AI_MCP_SERVER ? path.resolve(process.env.WEB_AI_MCP_SERVER) : null,
    path.join(os.homedir(), ".gemini", "config", "plugins", "web-ai-research", "scripts", "mcp-server.mjs"),
    path.resolve(PKG_ROOT, "src", "mcp-server.mjs"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

async function runStandaloneStdioMcpServer() {
  const lockStore = await import("../src/lock-store.mjs");
  const { normalizeRunSpec, PreconditionError } = await import("../src/run-spec.mjs");
  const { cleanExtractedMarkdown, mergeCitations } = await import("../src/clipboard-hook.mjs");
  const { computeRunTelemetry, summarizeTelemetryLedger } = await import("../src/telemetry.mjs");

  let safetyMod = null;
  try {
    safetyMod = await import("../src/safety/index.mjs");
  } catch {
    safetyMod = null;
  }

  let sessionsMod = null;
  try {
    sessionsMod = await import("../src/sessions/index.mjs");
  } catch {
    sessionsMod = null;
  }

  let approvalsMod = null;
  try {
    approvalsMod = await import("../src/tools/approvals.mjs");
  } catch {
    approvalsMod = null;
  }

  let pkgVersion = "2.6.0";
  try {
    pkgVersion = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version || pkgVersion;
  } catch {
    // keep fallback version
  }

  const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
  const BOOT_ID = crypto.randomUUID();
  const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,120}$/;

  function getStateDir() {
    const dir = lockStore.resolveStateDir(
      process.env.WEB_AI_SUBAGENT_STATE_DIR || process.env.WEB_AI_RESEARCH_STATE_DIR
    );
    lockStore.ensureStateDirs(dir);
    return dir;
  }

  function sendResponse(obj) {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  function makeToolResult(summaryText, structuredContent, isError = false) {
    return {
      content: [{ type: "text", text: summaryText }],
      structuredContent,
      ...(isError ? { isError: true } : {}),
    };
  }

  function readEvents(eventsPath) {
    if (!fs.existsSync(eventsPath)) return [];
    try {
      return fs
        .readFileSync(eventsPath, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function buildJobSnapshot(stateDir, jobId) {
    if (!JOB_ID_RE.test(jobId)) return null;
    const st = lockStore.reapJobIfZombie(stateDir, jobId);
    if (!st) return null;
    const paths = lockStore.getJobPaths(stateDir, jobId);
    const prompt = fs.existsSync(paths.promptPath) ? fs.readFileSync(paths.promptPath, "utf8").trim() : "";
    const result = lockStore.readJsonSafe(paths.resultPath, null);
    const events = readEvents(paths.eventsPath);
    const rawMd =
      result?.markdown ?? (fs.existsSync(paths.markdownPath) ? fs.readFileSync(paths.markdownPath, "utf8") : "");
    const markdown = cleanExtractedMarkdown(rawMd);
    const citations = mergeCitations(markdown, Array.isArray(result?.citations) ? result.citations : []);
    const enrichedState = { ...st, elapsed_sec: lockStore.computeElapsedSec(st) };
    const telemetry = computeRunTelemetry({
      bootId: BOOT_ID,
      state: enrichedState,
      prompt,
      markdown,
      events,
      citations,
    });
    const session = result?.session ?? st.session ?? null;
    const downloadedFiles = Array.isArray(result?.downloaded_files)
      ? result.downloaded_files
      : Array.isArray(st.downloaded_files)
        ? st.downloaded_files
        : [];
    const toolHops = Array.isArray(result?.tool_hops)
      ? result.tool_hops
      : Array.isArray(st.tool_hops)
        ? st.tool_hops
        : [];
    const pendingApproval = result?.pending_approval ?? st.pending_approval ?? null;
    return {
      job_id: jobId,
      state: enrichedState,
      session,
      downloaded_files: downloadedFiles,
      tool_hops: toolHops,
      hop_count: Number(result?.hop_count ?? st.hop_count ?? toolHops.length) || 0,
      redactions_count: Number(result?.redactions_count ?? st.redactions_count ?? 0) || 0,
      pending_approval: pendingApproval,
      workspace_changes: result?.workspace_changes ?? st.workspace_changes ?? null,
      verify_loop: result?.verify_loop ?? st.verify_loop ?? null,
      gemini_plus: Boolean(result?.gemini_plus ?? st.gemini_plus),
      gemini_tool: result?.gemini_tool ?? st.gemini_tool ?? null,
      gemini_apps: Array.isArray(result?.gemini_apps)
        ? result.gemini_apps
        : Array.isArray(st.gemini_apps)
          ? st.gemini_apps
          : [],
      markdown_preview: markdown.slice(0, 14000),
      markdown_path: paths.markdownPath,
      citations: citations.slice(0, 20),
      cost_saved_est: telemetry.cost_saved_est,
      saved_usd_est: telemetry.saved_usd_est,
      telemetry,
    };
  }

  function submitViaCli(stateDir, spec, prompt, meta) {
    const args = [
      CLI_PATH,
      "submit",
      "--provider",
      spec.provider,
      "--prompt",
      prompt,
      "--state-dir",
      stateDir,
      "--source",
      "workbench",
      "--json",
    ];
    if (spec.model) args.push("--model", spec.model);
    if (spec.mode === "deep_research") args.push("--deep-research");
    else if (spec.mode === "search") args.push("--search");
    else if (spec.mode === "task") args.push("--task");
    if (spec.thinking) args.push("--thinking", spec.thinking);
    if (spec.localBridge) args.push("--local-bridge", spec.localBridge);
    if (spec.onApproval) args.push("--on-approval", spec.onApproval);
    if (spec.allowDegraded) args.push("--allow-degraded");
    if (spec.driver) args.push("--driver", spec.driver);
    if (spec.cdpUrl) args.push("--cdp-url", spec.cdpUrl);
    if (spec.safety) args.push("--safety", spec.safety);
    if (spec.acceptRisk) args.push("--accept-risk");
    if (spec.headless) args.push("--headless");
    if (spec.session) args.push("--session", spec.session);
    if (spec.continueLast) args.push("--continue-last");
    if (spec.topic) args.push("--topic", spec.topic);
    if (spec.route && spec.route !== "new") args.push("--route", spec.route);
    if (spec.downloadArtifacts === false) args.push("--no-download-artifacts");
    if (spec.tools && spec.tools !== "none") args.push("--tools", spec.tools);
    if (spec.workspace) args.push("--workspace", spec.workspace);
    if (Array.isArray(spec.allowSkills) && spec.allowSkills.length > 0) {
      args.push("--allow-skill", spec.allowSkills.join(","));
    }
    if (Number.isInteger(spec.maxToolHops) && spec.tools && spec.tools !== "none") {
      args.push("--max-tool-hops", String(spec.maxToolHops));
    }
    if (spec.geminiTool) args.push("--gemini-tool", spec.geminiTool);
    if (Array.isArray(spec.geminiApps) && spec.geminiApps.length > 0) {
      args.push("--gemini-app", spec.geminiApps.join(","));
    }
    for (const fp of spec.filePaths || []) args.push("--file", fp);
    for (const dp of spec.dirs || []) args.push("--dir", dp);
    for (const ad of spec.allowDirs || []) args.push("--allow-dir", ad);
    if (spec.autoAttachPaths) args.push("--auto-attach-paths", spec.autoAttachPaths);
    if (Number.isInteger(spec.maxAutoAttachRetries)) {
      args.push("--max-auto-attach-retries", String(spec.maxAutoAttachRetries));
    }
    if (spec.timeoutSec) args.push("--timeout-sec", String(Math.round(spec.timeoutSec)));
    if (meta) args.push("--meta-json", JSON.stringify(meta));

    try {
      const out = execFileSync(process.execPath, args, {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: lockStore.getRealHome(),
          WEB_AI_SUBAGENT_STATE_DIR: stateDir,
          WEB_AI_RESEARCH_STATE_DIR: stateDir,
        },
      });
      return JSON.parse(out);
    } catch (err) {
      const s = String(err?.stdout || "").trim();
      if (s) {
        try {
          return JSON.parse(s);
        } catch {
          // ignore parse error
        }
      }
      return {
        ok: false,
        provider: spec.provider,
        error: { code: "SUBMIT_ERROR", message: err?.message || String(err) },
      };
    }
  }

  const TOOLS_SPEC = [
    {
      name: "web_ai_dispatch",
      title: "Dispatch Web AI Subagent",
      description:
        "Dispatch logged-in Web Claude, Gemini, ChatGPT, and/or DeepSeek as zero-API-cost local AI subagents (Ego Lite default or Chrome/Edge CDP) with unified file/folder mounting, auto-attach self-healing, conversation resume/auto-routing, artifact downloads, Safe/Turbo guardrails, and USD savings telemetry.",
      inputSchema: {
        type: "object",
        properties: {
          provider: { type: "string", enum: ["gemini", "gemini-plus", "chatgpt", "deepseek", "claude", "both", "all"], default: "both" },
          prompt: { type: "string" },
          mode: { type: "string", enum: ["standard", "search", "task", "deep_research"], default: "search" },
          model: { type: "string", enum: ["hydrogen", "carbon", "neon", "opus", "sonnet", "haiku", "auto"], default: "hydrogen" },
          thinking: { type: "string", enum: ["on", "low", "medium", "high", "off"] },
          local_bridge: { type: "string", enum: ["auto", "require", "off"] },
          gemini_tool: { type: "string", enum: ["canvas", "image", "video", "music"], description: "Gemini Plus tool mode (Canvas, image/video/music generation)." },
          gemini_apps: {
            oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
            description: "Gemini Plus @app / @skill mentions (e.g. drive,docs,notebook,skill).",
          },
          session: { type: "string", description: "Resume an existing session (session_id, conversation_id, URL, or job_id)." },
          continue_last: { type: "boolean", description: "Resume the most recent session for the chosen provider." },
          topic: { type: "string", description: "Topic key for grouping/resuming same-topic conversations." },
          route: { type: "string", enum: ["new", "auto"], default: "new", description: "Session routing policy (new or deterministic auto)." },
          download_artifacts: { type: "boolean", default: true, description: "Auto-download generated files/images to local job downloads/ directory." },
          tools: { type: "string", description: "Opt-in local tool bridge mode: none (default), readonly, write (Unified Diff approval + Git audit), all, or CSV of tool names." },
          workspace: { type: "string", description: "Explicit local project workspace directory (required when workspace tools are enabled)." },
          allow_skill: {
            oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
            description: "Explicitly opted-in skill name(s) (CSV or string array; zero skills exposed by default).",
          },
          max_tool_hops: { type: "integer", minimum: 1, maximum: 10, default: 4 },
          driver: { type: "string", enum: ["auto", "ego", "cdp"] },
          cdp_url: { type: "string" },
          safety: { type: "string", enum: ["safe", "turbo"] },
          accept_risk: { type: "boolean" },
          files: { type: "array", items: { type: "string" } },
          dirs: { type: "array", items: { type: "string" }, description: "Local folder path(s) to mount with security filtering (TREE.md + filtered files or zero-dep ZIP)." },
          auto_attach_paths: { type: "string", enum: ["auto", "off"], default: "auto", description: "Auto-detect & self-heal referenced local file/folder paths inside explicit --allow-dir/--workspace." },
          max_auto_attach_retries: { type: "integer", minimum: 0, maximum: 3, default: 1, description: "Max reactive follow-up self-heal retries when a web AI reports unreadable local paths (0..3)." },
          wait: { type: "boolean", default: false },
          timeout_sec: { type: "integer" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "web_ai_status",
      title: "Web AI Subagent Status",
      description:
        "Inspect status, session metadata, downloaded local file paths, Markdown preview, telemetry, and estimated API USD savings for one or more jobs.",
      inputSchema: {
        type: "object",
        properties: {
          job_ids: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    },
    {
      name: "web_ai_sessions",
      title: "List or Inspect Web AI Sessions",
      description:
        "Read-only lookup of local conversation sessions across Gemini, ChatGPT, DeepSeek, and Claude (filter by provider/topic or inspect a single ref).",
      inputSchema: {
        type: "object",
        properties: {
          provider: { type: "string", enum: ["gemini", "chatgpt", "deepseek", "claude"] },
          topic: { type: "string" },
          ref: { type: "string", description: "Optional session_id, conversation_id, conversation_url, or job_id to inspect." },
          limit: { type: "integer", default: 25 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "web_ai_approve_tool_call",
      title: "Approve, Deny, or Abort Paused Tool Call",
      description:
        "Resolve a WAITING_HUMAN tool approval gate (approve, deny, or abort) with atomic CAS and TOCTOU verification.",
      inputSchema: {
        type: "object",
        properties: {
          job_id: { type: "string" },
          call_id: { type: "string" },
          decision: { type: "string", enum: ["approve", "deny", "abort"] },
        },
        required: ["job_id", "call_id", "decision"],
        additionalProperties: false,
      },
    },
    {
      name: "web_ai_safety",
      title: "Web AI Subagent Safety Policy",
      description: "Inspect current Safe/Turbo guardrail status, hourly/daily quota usage, and remaining Turbo lease TTL.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  ];

  async function handleToolCall(name, args = {}) {
    const stateDir = getStateDir();
    const safetySnapshot = safetyMod ? safetyMod.getSafetyStatusSnapshot(stateDir) : null;

    if (name === "web_ai_safety") {
      return makeToolResult(
        safetySnapshot ? `Safety mode: ${safetySnapshot.mode}` : "Safety module unavailable.",
        { ok: Boolean(safetySnapshot), safety: safetySnapshot }
      );
    }

    if (name === "web_ai_sessions") {
      if (!sessionsMod) {
        return makeToolResult("Sessions module unavailable.", { ok: false, error: "SESSIONS_MODULE_UNAVAILABLE" }, true);
      }
      if (typeof args.ref === "string" && args.ref.trim()) {
        const session = sessionsMod.getSession(stateDir, args.ref.trim());
        if (!session) {
          return makeToolResult(`Session not found: ${args.ref}`, { ok: false, error: "SESSION_NOT_FOUND" }, true);
        }
        return makeToolResult(
          `Session ${session.session_id} (${session.provider}): ${session.title || session.conversation_url || ""}`,
          { ok: true, session }
        );
      }
      const sessions = sessionsMod.listSessions(stateDir, {
        provider: typeof args.provider === "string" ? args.provider : undefined,
        topic: typeof args.topic === "string" ? args.topic : undefined,
        limit: Number(args.limit) > 0 ? Number(args.limit) : 25,
      });
      return makeToolResult(
        `Found ${sessions.length} saved conversation session(s).`,
        { ok: true, count: sessions.length, sessions }
      );
    }

    if (name === "web_ai_approve_tool_call") {
      if (!approvalsMod || typeof approvalsMod.resolveJobApproval !== "function") {
        return makeToolResult(
          "Approvals module unavailable.",
          { ok: false, error: "APPROVALS_MODULE_UNAVAILABLE" },
          true
        );
      }
      const jobId = String(args.job_id || "").trim();
      const callId = String(args.call_id || "").trim();
      const decision = String(args.decision || "").trim().toLowerCase();
      if (!JOB_ID_RE.test(jobId) || !callId || !["approve", "deny", "abort"].includes(decision)) {
        return makeToolResult(
          "Invalid approval arguments: require valid job_id, call_id, and decision (approve|deny|abort).",
          { ok: false, error: "INVALID_APPROVAL_ARGS" },
          true
        );
      }
      try {
        const res = await approvalsMod.resolveJobApproval(stateDir, jobId, callId, {
          decision,
          actor: "mcp",
          resumeRunner: async ({ stateDir: sd, jobId: jid, state: st }) => {
            const p = lockStore.getJobPaths(sd, jid);
            fs.mkdirSync(p.debugDir, { recursive: true });
            const logFd = fs.openSync(path.join(p.debugDir, "worker.log"), "a", 0o644);
            try {
              const child = spawn(process.execPath, [CLI_PATH, "run", "--job-id", jid, "--state-dir", sd], {
                detached: true,
                stdio: ["ignore", logFd, logFd],
                env: {
                  ...process.env,
                  HOME: lockStore.getRealHome(),
                  WEB_AI_SUBAGENT_STATE_DIR: sd,
                  WEB_AI_RESEARCH_STATE_DIR: sd,
                },
              });
              child.unref();
              return lockStore.patchJobState(sd, jid, {
                worker_pid: child.pid,
                status: st?.status || "running",
              });
            } finally {
              fs.closeSync(logFd);
            }
          },
        });
        const snap = buildJobSnapshot(stateDir, jobId);
        return makeToolResult(
          `Resolved approval ${callId} on ${jobId} with decision=${decision}.`,
          { ok: true, job_id: jobId, call_id: callId, decision, result: res, job: snap }
        );
      } catch (err) {
        return makeToolResult(
          `Approval resolution failed (${err?.code || "ERROR"}): ${err?.message || String(err)}`,
          { ok: false, error: { code: err?.code || "ERROR", message: err?.message || String(err) } },
          true
        );
      }
    }

    if (name === "web_ai_dispatch") {
      try {
        const prompt = String(args.prompt || "").trim();
        if (!prompt) throw new PreconditionError("MISSING_PROMPT", "prompt is required");
        const providerChoice = String(args.provider || "both").trim().toLowerCase();
        const isGeminiPlusAlias = providerChoice === "gemini-plus";
        const targets =
          providerChoice === "all"
            ? ["gemini", "chatgpt", "deepseek", "claude"]
            : providerChoice === "both"
              ? ["gemini", "chatgpt"]
              : [isGeminiPlusAlias ? "gemini" : providerChoice];
        const requestedMode = String(args.mode || "search").trim().toLowerCase();
        const files = Array.isArray(args.files) ? args.files : [];
        const dirs = Array.isArray(args.dirs)
          ? args.dirs.map((d) => String(d || "").trim()).filter(Boolean)
          : typeof args.dirs === "string" && args.dirs.trim()
            ? [args.dirs.trim()]
            : [];
        const autoAttachPaths = args.auto_attach_paths ?? "auto";
        const maxAutoAttachRetries = Number.isInteger(args.max_auto_attach_retries)
          ? args.max_auto_attach_retries
          : 1;
        const batchId = `mcp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        const downloadArtifacts = args.download_artifacts !== false;
        const tools = typeof args.tools === "string" && args.tools.trim() ? args.tools.trim() : "none";
        const workspace = typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : null;
        const allowSkills = Array.isArray(args.allow_skill)
          ? args.allow_skill.map((s) => String(s || "").trim()).filter(Boolean)
          : typeof args.allow_skill === "string" && args.allow_skill.trim()
            ? args.allow_skill.split(",").map((s) => s.trim()).filter(Boolean)
            : [];
        const maxToolHops = Number.isInteger(args.max_tool_hops) ? args.max_tool_hops : 4;
        const geminiTool = typeof args.gemini_tool === "string" && args.gemini_tool.trim() ? args.gemini_tool.trim().toLowerCase() : null;
        const geminiApps = Array.isArray(args.gemini_apps)
          ? args.gemini_apps.map((s) => String(s || "").trim().toLowerCase().replace(/^@/, "")).filter(Boolean)
          : typeof args.gemini_apps === "string" && args.gemini_apps.trim()
            ? args.gemini_apps.split(",").map((s) => s.trim().toLowerCase().replace(/^@/, "")).filter(Boolean)
            : [];
        const results = [];

        for (const p of targets) {
          const isGem = p === "gemini";
          const isDs = p === "deepseek";
          const isClaude = p === "claude";
          let modeForP = requestedMode;
          if (!isGem && modeForP === "task") modeForP = "standard";
          if (isDs && modeForP === "deep_research") modeForP = "search";

          const spec = normalizeRunSpec(
            {
              provider: p,
              mode: modeForP,
              model: isGem ? (args.model || "hydrogen") : isClaude ? args.model : undefined,
              thinking: isGem || isDs || isClaude ? args.thinking : undefined,
              localBridge: isGem ? args.local_bridge : undefined,
              geminiPlus: isGem && (isGeminiPlusAlias || Boolean(geminiTool) || geminiApps.length > 0),
              geminiTool: isGem ? geminiTool : null,
              geminiApps: isGem ? geminiApps : [],
              session: args.session,
              continueLast: Boolean(args.continue_last),
              topic: args.topic,
              route: args.route || "new",
              downloadArtifacts,
              tools,
              workspace,
              allowSkills,
              maxToolHops,
              driver: args.driver,
              cdpUrl: args.cdp_url,
              safety: args.safety,
              acceptRisk: Boolean(args.accept_risk),
              files,
              dirs,
              autoAttachPaths,
              maxAutoAttachRetries,
              prompt,
              timeoutSec: args.timeout_sec,
              source: "workbench",
            },
            { stateDir, enforceAllowedRoots: true, prompt }
          );
          results.push(
            submitViaCli(
              stateDir,
              {
                ...spec,
                provider: isGem && isGeminiPlusAlias ? "gemini-plus" : spec.provider,
                driver: spec.driver || args.driver || "auto",
                cdpUrl: spec.cdpUrl ?? args.cdp_url ?? null,
                safety: spec.safety ?? args.safety ?? null,
                acceptRisk: Boolean(spec.acceptRisk ?? args.accept_risk),
                session: spec.session ?? args.session ?? null,
                continueLast: Boolean(spec.continueLast ?? args.continue_last),
                topic: spec.topic ?? args.topic ?? null,
                route: spec.route || args.route || "new",
                downloadArtifacts: spec.downloadArtifacts !== undefined ? spec.downloadArtifacts : downloadArtifacts,
                tools: spec.tools ?? tools,
                workspace: spec.workspace ?? workspace,
                allowSkills: Array.isArray(spec.allowSkills) ? spec.allowSkills : allowSkills,
                maxToolHops: Number.isInteger(spec.maxToolHops) ? spec.maxToolHops : maxToolHops,
                geminiTool: isGem ? (spec.geminiTool ?? geminiTool) : null,
                geminiApps: isGem ? (Array.isArray(spec.geminiApps) ? spec.geminiApps : geminiApps) : [],
              },
              prompt,
              { batch_id: batchId, via: "mcp_stdio" }
            )
          );
        }

        const jobIds = results.map((r) => r?.job_id).filter(Boolean);
        if (args.wait === true && jobIds.length > 0) {
          const deadline = Date.now() + Math.min(300, Math.max(30, Number(args.timeout_sec) || 180)) * 1000;
          while (Date.now() < deadline) {
            const cur = jobIds.map((id) => lockStore.reapJobIfZombie(stateDir, id));
            if (cur.every((s) => !s || lockStore.TERMINAL_STATUSES.has(s.status))) break;
            await new Promise((r) => setTimeout(r, 800));
          }
        }
        const snaps = jobIds.map((id) => buildJobSnapshot(stateDir, id)).filter(Boolean);
        const totalSaved = Number(snaps.reduce((acc, s) => acc + (Number(s.saved_usd_est) || 0), 0).toFixed(4));
        const downloadedFiles = snaps.flatMap((s) =>
          (s.downloaded_files || []).map((f) => ({ job_id: s.job_id, provider: s.state.provider, ...f }))
        );
        return makeToolResult(
          `Dispatched batch ${batchId}: ${snaps.map((s) => `${s.state.provider}(${s.job_id})=${s.state.status}`).join(" | ")} (saved ~$${totalSaved.toFixed(4)} est., downloads=${downloadedFiles.length})`,
          {
            kind: "subagent_run",
            batch_id: batchId,
            job_ids: jobIds,
            jobs: snaps,
            downloaded_files: downloadedFiles,
            saved_usd_est: totalSaved,
            safety: safetySnapshot,
          }
        );
      } catch (err) {
        return makeToolResult(
          `Dispatch failed (${err?.code || "ERROR"}): ${err?.message || String(err)}`,
          { kind: "error", code: err?.code || "ERROR", message: err?.message || String(err) },
          true
        );
      }
    }

    if (name === "web_ai_status") {
      let ids = Array.isArray(args.job_ids) ? args.job_ids.filter((id) => JOB_ID_RE.test(id)) : [];
      if (ids.length === 0) ids = lockStore.listJobs(stateDir, 2).map((j) => j.job_id);
      const snaps = ids.map((id) => buildJobSnapshot(stateDir, id)).filter(Boolean);
      const stats = summarizeTelemetryLedger(stateDir, { scope: "all_time" });
      return makeToolResult(
        snaps.map((s) => `${s.state.provider}(${s.job_id}): ${s.state.status}`).join(" | ") || "No jobs found.",
        {
          kind: "subagent_run",
          job_ids: ids,
          jobs: snaps,
          stats,
          safety: safetySnapshot,
        }
      );
    }

    return makeToolResult(`Unknown tool: ${name}`, { ok: false, error: "UNKNOWN_TOOL" }, true);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        sendResponse({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "web-ai-subagent", version: pkgVersion },
          },
        });
      } else if (method === "ping") {
        sendResponse({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        sendResponse({ jsonrpc: "2.0", id, result: { tools: TOOLS_SPEC } });
      } else if (method === "tools/call") {
        const res = await handleToolCall(String(params?.name || ""), params?.arguments || {});
        sendResponse({ jsonrpc: "2.0", id, result: res });
      } else {
        sendResponse({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      sendResponse({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
    }
  });
}

const delegated = resolveDelegatedServerPath();
if (delegated) {
  await import(pathToFileURL(delegated).href);
} else {
  await runStandaloneStdioMcpServer();
}
