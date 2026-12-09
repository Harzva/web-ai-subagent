/**
 * Two-Layer Whitelisted Tool Registry for v2.4.0 Bidirectional Skill & Controlled Write Bridge.
 * Zero runtime dependencies. Opt-in (`--tools none` by default).
 *
 * Modes:
 * - `none`     : zero tools enabled (default fast path)
 * - `readonly` : read-only workspace tools (`fs_list`, `fs_read`, `fs_grep`) + allowed skills + read-only bridge presets
 * - `write`    : `readonly` tools + controlled local write tools (`fs_write`, `fs_patch`, ALWAYS gated by WAITING_HUMAN)
 * - `all`      : all enabled tools including `fs_write`, `fs_patch`, and user `tool-bridge.json` write/exec entries
 * - `<csv>`    : explicit comma-separated tool allowlist
 */

import os from "node:os";
import { ToolSandboxError, assertValidWorkspaceRoot } from "./sandbox.mjs";
import { validateToolArgs } from "./schema.mjs";
import { prepareToolResultPayload } from "./redactor.mjs";
import { createBuiltinFsTools } from "./builtin-fs.mjs";
import { createBuiltinWriteTools } from "./builtin-write.mjs";
import { createSkillTools } from "./skills.mjs";
import { createBridgeTools } from "./bridge.mjs";

const WORKSPACE_TOOL_NAMES = new Set([
  "fs_list",
  "fs_read",
  "fs_grep",
  "fs_write",
  "fs_patch",
  "skill_markitdown",
]);

function parseToolsMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === false) {
    return { mode: "none", allowNames: null };
  }
  const str = String(rawMode).trim();
  if (!str || str.toLowerCase() === "none" || str.toLowerCase() === "off") {
    return { mode: "none", allowNames: null };
  }
  const lower = str.toLowerCase();
  if (lower === "readonly" || lower === "write" || lower === "all") {
    return { mode: lower, allowNames: null };
  }
  const names = str
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) {
    return { mode: "none", allowNames: null };
  }
  return { mode: "csv", allowNames: new Set(names) };
}

/**
 * Create a scoped tool registry for a run.
 *
 * Returns `{ enabled, mode, wsRoot, tools, toolMap, listToolSpecs(), getTool(name), executeToolCall(call, ctx) }`.
 */
export function createToolRegistry({
  toolsMode = "none",
  workspace = null,
  skillDirs = [],
  allowSkills = [],
  toolConfigPath = null,
  homeDir = os.homedir(),
  env = process.env,
  probeOverrides = null,
} = {}) {
  const parsed = parseToolsMode(toolsMode);
  if (parsed.mode === "none") {
    const emptyMap = new Map();
    return {
      enabled: false,
      mode: "none",
      wsRoot: null,
      tools: [],
      toolMap: emptyMap,
      listToolSpecs: () => [],
      getTool: () => null,
      async executeToolCall() {
        return {
          ok: false,
          status: "error",
          code: "TOOLS_DISABLED",
          text: "Local tool bridge is disabled (--tools none).",
          truncated: false,
          originalBytes: 0,
          redactionsCount: 0,
          kinds: [],
        };
      },
    };
  }

  const wantsWorkspaceTools =
    parsed.mode === "readonly" ||
    parsed.mode === "write" ||
    parsed.mode === "all" ||
    (parsed.allowNames &&
      Array.from(parsed.allowNames).some((n) => WORKSPACE_TOOL_NAMES.has(n)));

  let wsRoot = null;
  if (workspace) {
    wsRoot = assertValidWorkspaceRoot(workspace);
  } else if (parsed.mode === "write") {
    throw new ToolSandboxError(
      "MISSING_WORKSPACE",
      "--tools write requires an explicit --workspace <dir>."
    );
  } else if (wantsWorkspaceTools && parsed.mode === "csv") {
    throw new ToolSandboxError(
      "MISSING_WORKSPACE",
      "Workspace tools (fs_list, fs_read, fs_grep, fs_write, fs_patch, skill_markitdown) require --workspace <dir>."
    );
  } else if (!workspace && (parsed.mode === "readonly" || parsed.mode === "all")) {
    const hasAllowSkills = Array.isArray(allowSkills) && allowSkills.length > 0;
    if (!hasAllowSkills && !toolConfigPath) {
      throw new ToolSandboxError(
        "MISSING_WORKSPACE",
        `--tools ${parsed.mode} requires --workspace <dir> (or explicit --allow-skill / --tool-config).`
      );
    }
  }

  const includeWriteTools =
    wsRoot &&
    (parsed.mode === "write" ||
      parsed.mode === "all" ||
      (parsed.mode === "csv" &&
        (parsed.allowNames.has("fs_write") || parsed.allowNames.has("fs_patch"))));

  const candidates = [
    ...(wsRoot ? createBuiltinFsTools({ wsRoot }) : []),
    ...(includeWriteTools ? createBuiltinWriteTools({ wsRoot }) : []),
    ...createSkillTools({ allowSkills, skillDirs, homeDir }),
    ...createBridgeTools({ wsRoot, toolConfigPath, homeDir, env, probeOverrides }),
  ];

  const selected = [];
  const toolMap = new Map();

  for (const tool of candidates) {
    if (parsed.mode === "readonly" && tool.risk !== "read") continue;
    if (parsed.mode === "write" && tool.risk === "exec") continue;
    if (parsed.mode === "csv" && !parsed.allowNames.has(tool.name)) continue;
    if (!toolMap.has(tool.name)) {
      toolMap.set(tool.name, tool);
      selected.push(tool);
    }
  }

  function listToolSpecs() {
    return selected.map((t) => ({
      name: t.name,
      description: t.description,
      risk: t.risk,
      schema: t.schema,
    }));
  }

  function getTool(name) {
    return toolMap.get(String(name || "").trim()) || null;
  }

  async function executeToolCall(call, ctx = {}) {
    const toolName = String(call?.tool || "").trim();
    const tool = getTool(toolName);
    if (!tool) {
      return {
        ok: false,
        status: "error",
        code: "UNKNOWN_OR_DISALLOWED_TOOL",
        tool: toolName,
        risk: null,
        text: `Tool "${toolName}" is not enabled or allowlisted for this run.`,
        truncated: false,
        originalBytes: 0,
        redactionsCount: 0,
        kinds: [],
      };
    }

    const validated = validateToolArgs(tool.schema, call?.args || {});
    if (!validated.ok) {
      return {
        ok: false,
        status: "error",
        code: "INVALID_TOOL_ARGS",
        tool: tool.name,
        risk: tool.risk,
        text: `Invalid arguments for "${tool.name}": ${validated.errors.join("; ")}`,
        truncated: false,
        originalBytes: 0,
        redactionsCount: 0,
        kinds: [],
      };
    }

    try {
      const rawRes = await tool.execute(validated.value, { wsRoot, ...ctx });
      const rawText = typeof rawRes === "string" ? rawRes : String(rawRes?.text ?? "");
      const prepared = prepareToolResultPayload(rawText, {
        activeNonce: ctx.activeNonce || null,
        boundaryTag: ctx.boundaryTag || null,
        extraNonces: ctx.nextHopNonce ? [ctx.nextHopNonce] : [],
        maxBytes: ctx.maxBytes || 16384,
      });
      const prevRedactions = Number(rawRes?.redactionsCount) || 0;
      const redactionsCount = Math.max(prevRedactions, prepared.redactionsCount);
      const kinds = Array.from(new Set([...(rawRes?.kinds || []), ...prepared.kinds]));

      return {
        ok: rawRes?.ok !== false,
        status: rawRes?.ok === false ? "error" : "ok",
        tool: tool.name,
        risk: tool.risk,
        args: validated.value,
        text: prepared.text,
        truncated: Boolean(rawRes?.truncated || prepared.truncated),
        originalBytes: prepared.originalBytes,
        redactionsCount,
        kinds,
        ...(Array.isArray(rawRes?.attachments) && rawRes.attachments.length > 0
          ? { attachments: rawRes.attachments }
          : {}),
        ...(rawRes && typeof rawRes === "object" && rawRes.path
          ? {
              write_record: {
                path: rawRes.path,
                bytes_written: rawRes.bytes_written,
                sha256: rawRes.sha256,
                is_new_file: Boolean(rawRes.is_new_file),
                diff_summary: rawRes.diff_summary || null,
              },
            }
          : {}),
      };
    } catch (err) {
      const preparedErr = prepareToolResultPayload(err?.message || String(err), {
        activeNonce: ctx.activeNonce || null,
        boundaryTag: ctx.boundaryTag || null,
        maxBytes: 4096,
      });
      return {
        ok: false,
        status: "error",
        code: err?.code || "TOOL_EXECUTION_ERROR",
        tool: tool.name,
        risk: tool.risk,
        args: validated.value,
        text: `${err?.code || "ERROR"}: ${preparedErr.text}`,
        truncated: preparedErr.truncated,
        originalBytes: preparedErr.originalBytes,
        redactionsCount: preparedErr.redactionsCount,
        kinds: preparedErr.kinds,
      };
    }
  }

  return {
    enabled: selected.length > 0,
    mode: parsed.mode,
    wsRoot,
    tools: selected,
    toolMap,
    listToolSpecs,
    getTool,
    executeToolCall,
  };
}
