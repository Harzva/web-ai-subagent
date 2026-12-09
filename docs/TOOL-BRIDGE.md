# Bidirectional Local Skill & Tool Bridge (`web-ai-tool-call/v1`)

`web-ai-subagent` v2.3.0 introduces an **opt-in, host-authoritative bidirectional tool-calling loop** that lets logged-in web AI models (Gemini, ChatGPT, DeepSeek) safely inspect a bounded local workspace, read explicitly opted-in local skills, and invoke whitelisted CLI bridges — **without** giving the web browser arbitrary shell access or leaking local secrets.

> **Opt-In Default**: Tool calling is **OFF** by default (`--tools none`). When `--tools none` is used, jobs run on the unchanged fast path with zero overhead.

---

## 1. Wire Protocol (`web-ai-tool-call/v1`)

Each hop receives a freshly rotated 16-hex `hop_nonce`. When a web model wants to call a local tool, it emits **exactly one** fenced JSON block:

````markdown
```web-ai-tool-call
{
  "schema": "web-ai-tool-call/v1",
  "hop_nonce": "a1b2c3d4e5f60718",
  "call_id": "call_01",
  "tool": "fs_read",
  "args": { "path": "src/index.mjs", "start_line": 1, "max_lines": 80 }
}
```
````

- **Dual Extraction**: Parses ```` ```web-ai-tool-call ... ``` ```` blocks and falls back to plain fenced/JSON blocks containing `"schema": "web-ai-tool-call/v1"` (handling web UIs that strip custom fence info strings).
- **Fail-Closed Validation**: `>1` tool blocks, malformed JSON, missing fields, duplicate `call_id`, or stale/mismatched `hop_nonce` are rejected as `TOOL_PROTOCOL_ERROR` (never leaked as a final answer). At most 1 consecutive repair hop is permitted; 2 consecutive errors force termination.
- **Duplicate Loop Breaker**: Canonical SHA-256 `(tool, canonicalJson(args))` blocks 1st repeat (`DUPLICATE_CALL_BLOCKED`) and terminates on 2nd repeat (`ERR_TOOL_LOOP_DETECTED`).
- **Untrusted Data Wrapping**: Tool outputs are returned to the cloud AI wrapped in randomized XML-style boundaries (`<untrusted_data_rand16>...</untrusted_data_rand16>`) with an explicit prompt-injection reminder and rotated next `hop_nonce` (or a final-hop synthesis directive when `hop >= max_tool_hops` or remaining quota hits `1`).

---

## 2. Two-Stage Secret & Sandbox Firewall

Every local file read and CLI output passes through two mandatory defense layers (enforced even in `--safety turbo`):

1. **Pre-Read Workspace Sandbox (`src/tools/sandbox.mjs`)**:
   - Requires explicit `--workspace <dir>` when workspace tools are enabled; hard-rejects `/` and `$HOME` (`FORBIDDEN_WORKSPACE_ROOT`, exit `2`).
   - Resolves `fs.realpathSync` and verifies `path.relative(wsRoot, real)` stays strictly inside `wsRoot` (eliminating sibling-prefix escapes like `/ws` vs `/ws-secret`).
   - Blocks credential paths before reading: `.env`, `.env.*`, `.git/config`, `.git-credentials`, `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `kubeconfig`, `.config/gcloud/`, `.docker/config.json`, `.npmrc`, `.pypirc`, `.netrc`, `id_(rsa|dsa|ecdsa|ed25519)*`, and `*.(pem|key|p12|pfx|kdbx|jks)`.
   - Opens files with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies `fstatSync(fd).isFile()` (FIFO/socket protection), rejects NUL-byte binaries in the first 8 KiB, and reads bounded bytes.
2. **Post-Read Secret Redactor & Defanger (`src/tools/redactor.mjs`)**:
   - Scrubs API keys/tokens (OpenAI/Anthropic/GitHub/Google/AWS/Slack/Bearer/Basic/JWT/URL userinfo/`key|secret|token|password=` assignments, full PEM blocks, and unclosed/chunk-split `BEGIN ... PRIVATE KEY` headers) into `[REDACTED:<KIND>]`.
   - Enforces a `16 KiB` per-result cap (`[TRUNCATED: N bytes omitted]`).
   - Defangs literal occurrences of the active `hop_nonce`, `</untrusted_data_`, and `web-ai-tool-call` markers without corrupting normal Markdown code blocks.

---

## 3. Built-In Tools, Opt-In Skills & `tool-bridge.json`

| Tool | Risk | Description |
| :--- | :---: | :--- |
| `fs_list` | `read` | Bounded directory listing inside `--workspace` (skips `.git`, `node_modules`, symlink dirs) |
| `fs_read` | `read` | Bounded line-range text file reader (`start_line`, `max_lines`) through sandbox + redactor |
| `fs_grep` | `read` | Workspace search (literal substring by default, 2000ms wall-clock cutoff, ReDoS guard) |
| `fs_write` | `write` | Controlled atomic file create/overwrite inside `--workspace` (`<= 256 KiB`, Unified Diff preview, **always** requires `WAITING_HUMAN` approval; never in `readonly`/`none`) |
| `fs_patch` | `write` | Controlled exact-target search-and-replace patch inside `--workspace` (pre-park target validation, Unified Diff preview, **always** requires `WAITING_HUMAN` approval; never in `readonly`/`none`) |
| `skill_list` | `read` | Lists **only** explicitly opted-in `--allow-skill <csv>` skills (zero skills exposed by default) |
| `skill_read` | `read` | Confined `realpathSync` reader for `SKILL.md` & `references/**` of allowed skills |
| `skill_markitdown` | `read` | Built-in CLI preset (advertised only when probed on host); local workspace path only, no URLs |
| `skill_aihot` | `read` | Built-in CLI preset (advertised only when probed on host); bounded query (`<=200` chars) |
| Custom CLI (`tool-bridge.json`) | `read` \| `write` \| `exec` | Loaded **only** from `--tool-config <path>` or `~/.config/web-ai-subagent/tool-bridge.json` (never auto-loaded from `--workspace`!). Runs with `shell: false`, minimal scrubbed `env`, configurable `timeoutMs` (default `15s`, max `600s`), `256 KiB` cap, and optional `outputFiles` (`string[]`) attached to the follow-up hop. Defaults to `risk: "exec"` if omitted. |

Inspect all active and probed tools anytime:
```bash
web-ai-subagent tools list --tools readonly --workspace ./my-repo --json
```

---

## 4. `WAITING_HUMAN` 3-Way Approval Gate & TOCTOU Protection

- **Read-only (`risk: "read"`) hops** execute automatically in a **warm-tab reuse** loop (keeping the same live browser tab open across hops, anchored by `(prevAssistantTurnCount, prevLastTurnDigest)`).
- **Any non-read tool (`risk: "write"` or `risk: "exec"`) NEVER executes automatically — even in `--safety turbo`.**
- When a non-read tool is requested, the runner:
  1. Persists `schemaVersion: 2` job state with `pending_approval` (`call_id`, `tool`, `risk`, `canonical_args`, `args_hash`, `base_file_hashes`, `preview`, `expires_at`),
  2. Emits `TOOL_APPROVAL_REQUIRED`, and
  3. **Immediately releases the browser tab and provider lock (`0s` hold)**.
- Resolve via CLI, `:3858` Approval Card, or MCP (`web_ai_approve_tool_call`):
  ```bash
  web-ai-subagent approve <jobId> <callId> --yes     # re-verify sandbox + args_hash + TOCTOU hashes, run & resume
  web-ai-subagent approve <jobId> <callId> --no      # send denied_by_human result & let model finish gracefully
  web-ai-subagent approve <jobId> <callId> --abort   # abort immediately; ZERO further messages sent to cloud AI
  ```
- Atomic CAS prevents double-submission (`APPROVAL_CONFLICT`, HTTP `409` / exit `2`) and rejects mutated workspace files before executing (`TOCTOU_HASH_MISMATCH`).
- For `fs_write` / `fs_patch`:
  - `buildWriteApprovalPreview()` runs **before** parking: if a `fs_patch` target is missing or targets a denied credential file (`.env*`, `.git/config`, `.ssh/`, `*.pem`), the runner returns an immediate non-mutating error hop instead of disturbing the human.
  - Valid write proposals render a deterministic **Unified Diff** (`--- a/...`, `+++ b/...`, `@@`, `-`/`+` lines, `+N / -M` stats) in CLI output and `:3858`'s Approval Card.
  - New file creation records the `"__NEW_FILE__"` sentinel in `base_file_hashes`; if another process creates that file while parked, `approve --yes` fails closed with `TOCTOU_HASH_MISMATCH`.

---

## 5. Git Workspace Audit (`workspace_changes`)

When `--workspace` is configured, `src/tools/git-audit.mjs` captures a baseline before execution (`captureWorkspaceBaseline`) and computes `workspace_changes` on completion or approval (`computeWorkspaceChanges`), returning `{ git_available, head_before, created, modified, diff_stat, write_count }` across CLI JSON, `:3858` UI, and MCP responses (works cleanly in both Git and non-Git directories).

---

## 6. Intra-Hop Pacing & Quota Accounting

- Every hop debits `1` message from the unified atomic `rate-ledger.json` (no hidden bursts).
- **Safe mode**: Enforces elapsed-aware send-to-send intra-hop pacing (`max(3000ms, target15to25s - elapsedSinceLastSendMs)`) while preserving `30–45s` cooldown across separate jobs.
- **Turbo mode**: `1–2s` settle between hops (still subject to `60/h`, `250/24h`, and `WAITING_HUMAN` for non-read tools).

---

## 7. `tool-bridge.json` `outputFiles`, `verifyPresets` & Controlled Closed-Loop Verification (v2.5.0)

### Per-Hop Tool `outputFiles`
Bridged tools in `tool-bridge.json` can declare optional `outputFiles: string[]` (relative to `--workspace`) and `timeoutMs` (up to `600_000`). After `execBridgeCommand` succeeds, each relative path is resolved inside `wsRoot` through `assertReadableWorkspaceFile`, blocking symlink escapes and credential files while silently skipping missing optional files. Validated paths propagate through `continue_hop.attachments` and are uploaded silently before the next hop submits.

### Closed-Loop Verification (`--verify-*` & `loop` Alias)
When `run` (or its `loop` alias) receives `--verify-preset <name>`, `--verify-script <path>`, or `--verify-bin <cmd>`, the host runs Turn 0, captures the resulting `session`, and executes up to `--verify-max-rounds` (`1..5`, default `2`) deterministic QA rounds:
- **Host-Controlled Command Sources**: Mutually exclusive `--verify-preset`, `--verify-script` (validated via `validateSandboxedFilePath`, invoked as `/bin/bash <script> ...`), or `--verify-bin`. Verification commands are **never** parsed or executed from LLM output.
- **`verifyPresets` in `tool-bridge.json`**: Top-level `verifyPresets.<name>` (`{ bin, args, attachFiles, cwd, timeoutSec, passRegex, failRegex, prompt, envAllowlist }`) loads strictly from `--tool-config` or `~/.config/web-ai-subagent/tool-bridge.json` (never from `--workspace`).
- **QA Artifacts & Untrusted Wrapping**: `--verify-file <path>` (repeatable) validates local images/logs via `validateSandboxedFilePath` and attaches them to each round's feedback turn. Command `stdout`/`stderr` are scrubbed via `redactSecrets()` and wrapped in randomized `<untrusted_data_<16hex>>` boundaries (`12 KiB` cap).
- **Fail-Closed Verdict**: Non-zero `exitCode` **always** triggers rework (`reason: "command_failed"`), even if the model reply contains a pass marker; `failRegex` overrides `passRegex`; missing pass marker also triggers rework until `max_rounds_reached`. `WAITING_HUMAN` remains enforced for all LLM `write`/`exec` tool calls.

```json
{
  "tools": [
    {
      "name": "render_preview",
      "risk": "exec",
      "bin": "npm",
      "args": ["run", "render:preview"],
      "timeoutMs": 120000,
      "outputFiles": ["qa/preview.jpg"]
    }
  ],
  "verifyPresets": {
    "ui-qa": {
      "bin": "npm",
      "args": ["run", "qa:verify"],
      "attachFiles": ["qa/contact_sheet.jpg"],
      "timeoutSec": 180
    }
  }
}
```
