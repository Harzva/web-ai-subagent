---
name: web-ai-subagent
description: Zero-dependency local CLI, SSE Web Workbench (:3858), and MCP stdio server turning logged-in Gemini, ChatGPT, and DeepSeek web subscriptions into zero-API-cost local AI subagents (Ego Lite default + Node 22 Chrome/Edge CDP) with opt-in bidirectional whitelisted local tool/skill calling (secret firewall + WAITING_HUMAN approval gate), multi-turn session resume/auto-routing, sandboxed artifact auto-downloads, Safe/Turbo guardrails, DevSpace telemetry with API USD savings, and ChatAgent Adapter Protocol v1.
license: MIT
metadata:
  version: "2.4.0"
  repository: "https://github.com/Harzva/web-ai-subagent"
  aliases:
    - web-ai-research
---

# web-ai-subagent

Zero-dependency Node.js 22+ ESM CLI (`web-ai-subagent`, backwards-compatible alias `web-ai-research`), local `:3858` SSE Workbench, and MCP stdio server (`web-ai-subagent-mcp`) that turn logged-in **Google Gemini**, **ChatGPT**, and **DeepSeek** web subscriptions into zero-API-cost local AI subagents via **Ego Lite** (default) or **Chrome/Edge CDP**.

## When to Use

- Running **Gemini** (`standard`, `--search`, `--task`, `--thinking low|medium|high`, `--local-bridge auto|require|off`, `--deep-research`), **Gemini Plus** (`--provider gemini-plus`, `--gemini-tool canvas|image|video|music`, `--gemini-app drive,docs,notebook,skill`), **ChatGPT** (`standard`, `--search`, `--deep-research`), **DeepSeek** (`standard`, `--search`, `--thinking on|off`), or 2-way / 3-way concurrent **`compare --all`**.
- Letting a web AI safely inspect or propose audited edits to a bounded local workspace (`--tools readonly|write|all|<csv> --workspace <dir> --allow-skill <csv> --max-tool-hops <1..10>`), reviewing Unified Diffs and approving/denying/aborting paused `WAITING_HUMAN` tool calls (`approve <jobId> <callId> --yes|--no|--abort`).
- Resuming multi-turn web AI conversations (`--session <ref>`, `--continue-last`, `--topic <key>`, `--route auto`) or inspecting/deleting local sessions (`sessions list|show|delete`).
- Automatically downloading generated files & images (`downloaded_files`) to local `<stateDir>/jobs/<jobId>/downloads/` with SHA-256 and exact local paths for immediate agent handoff.
- Attaching one or more local files silently (`--file <path>` repeatable, zero OS file dialogs) to Gemini, ChatGPT, or DeepSeek.
- Switching browser drivers (`--driver auto|ego|cdp`, `--cdp-url http://127.0.0.1:9222`) or managing **Safe / Turbo** guardrails (`safety status`, `safety set safe|turbo --accept-risk`).
- Listing or validating built-in and custom ChatAgent adapters (`adapters list`, `adapters validate [filePath]`).
- Launching the local **Web Workbench** (`web-ai-subagent ui --port 3858`) or checking DevSpace telemetry & estimated API USD savings (`stats`, `doctor`).

## Safety & Architecture Guarantees

1. **Opt-In Bidirectional Tool & Skill Bridge (`--tools none` default)**:
   - Disabled by default; requires explicit `--workspace <dir>` (rejects `/` and `$HOME`).
   - Two-stage firewall: `realpathSync` confinement + pre-read credential denylist (`.env*`, `.ssh/`, `.aws/`, `*.pem`, FIFO/binary protection) + post-read secret redactor (`[REDACTED:<KIND>]`, `16 KiB` cap, nonce/tag defanging).
   - Non-read tools (`write`/`exec`) **never** auto-execute even in Turbo; immediately release browser tab & provider lock (`0s` hold) in `WAITING_HUMAN` and require explicit atomic CAS approval (`approve <jobId> <callId> --yes|--no|--abort` or `:3858` / MCP) with TOCTOU hash re-checks.
2. **Pluggable Browser Drivers (`--driver auto|ego|cdp`)**:
   - `auto` (default): Probes **Ego Lite** (`<=350ms`, zero focus steal, native `taskSpace`) first, then optionally falls back to **Chrome/Edge CDP** (`http://127.0.0.1:9222`, unless `WEB_AI_AUTO_CDP=0`).
   - CDP driver creates isolated blank tabs via `Target.createTarget` + `Target.attachToTarget({ flatten: true })` (never mutates existing tabs, never calls `GET /json/new`).
3. **Two-Tier Safety Policy (`--safety safe|turbo`) & 6 Unbreakable Guardrails**:
   - **Safe (default)**: `30–45s` jittered cooldown (elapsed-aware `15–25s` intra-hop pacing), `12/h` & `50/24h` sliding quota, headless browsers blocked (`HEADLESS_FORBIDDEN_IN_SAFE_MODE`).
   - **Turbo (`--safety turbo --accept-risk`)**: `0s` cooldown (`1–2s` intra-hop settle), hard ceiling `60/h` & `250/24h` (never `Infinity`), 30-minute auto-revert TTL lease back to Safe.
   - Unified atomic `rate-ledger.json` is shared across Safe & Turbo (every tool hop debits 1 message); all safety rejections exit `2` (`PreconditionError`) and **never** increment the circuit breaker.
   - 6 hard invariants remain enforced even in Turbo: no login/CAPTCHA/429 bypass, per-provider atomic single-flight lock, `realpathSync` file sandbox + credential blacklist, no auto-approval clicking, loopback + CSRF guards on `:3858`, and pure JSON-RPC 2.0 `stdout` on MCP.
4. **Zero OS Clipboard Contamination**: Uses page-scoped `Page.addScriptToEvaluateOnNewDocument` memory interception with a per-click `nonce`. Never touches `pbpaste`/`pbcopy`.
5. **Conversation Resume & Deterministic Auto-Routing**: Indexes conversations atomically in `<stateDir>/sessions.json` with deterministic zero-LLM titles, summaries, and CJK/Latin keywords. Always anchors `baseline_turns` before follow-up submission so only the newly generated assistant turn is streamed and extracted.
6. **Sandboxed Artifact Auto-Downloads**: Captures generated files and high-res images (`>= 256×256`) from the new assistant turn into `<stateDir>/jobs/<jobId>/downloads/` with `realpathSync` containment, filename sanitization, non-executable `0o644` permissions, and SHA-256 verification.
7. **Exit Code Contract**:
   - `0`: Completed / OK.
   - `1`: Runtime error (browser crash, DOM selector drift, timeout, auth/CAPTCHA wall).
   - `2`: Precondition error (invalid flags, safety cooldown/quota, missing `--accept-risk`, missing/forbidden `--workspace`, approval conflict/TOCTOU mismatch, session not found/mismatch, disallowed `--file`, `--local-bridge require` when unpaired, invalid adapter, `STATE_VOLUME_UNMOUNTED`). **Never** opens the circuit breaker.

## CLI Quick Reference

Portable state directory resolution: `--state-dir` → `WEB_AI_SUBAGENT_STATE_DIR` / `WEB_AI_RESEARCH_STATE_DIR` → optional `$HOME/.local/state/web-ai-subagent/.external-state-anchor` (fail-closed if external volume detached) → `$XDG_STATE_HOME/web-ai-subagent` (or `$HOME/.local/state/web-ai-subagent`).

```bash
# Version & health check (drivers, safety policy, staging stats, locks, circuit breakers, USD savings)
web-ai-subagent --version
web-ai-subagent doctor --json
web-ai-subagent doctor --clean --json

# Bidirectional Local Tool & Skill Bridge (read-only or controlled write with Unified Diff approval & Git audit)
web-ai-subagent tools list --tools write --workspace ./my-repo --json
web-ai-subagent run \
  --provider deepseek \
  --tools write \
  --workspace ./my-repo \
  --allow-skill my-skill \
  --max-tool-hops 4 \
  --stream-text \
  --prompt "Inspect src/index.mjs and propose a clean patch to add a helper export."

# Resolve a WAITING_HUMAN Unified Diff approval gate (non-read tool)
web-ai-subagent approve <jobId> <callId> --yes     # approve, re-verify TOCTOU, execute & resume
web-ai-subagent approve <jobId> <callId> --no      # deny & let model finish gracefully
web-ai-subagent approve <jobId> <callId> --abort   # abort immediately with zero cloud follow-up

# Gemini Plus: Canvas / Image auto-download + @app / @skill mentions
web-ai-subagent run \
  --provider gemini-plus \
  --gemini-tool image \
  --prompt "Create a crisp minimalist vector-style architecture diagram." --json
web-ai-subagent run \
  --provider gemini-plus \
  --gemini-app drive,docs,notebook \
  --gemini-tool canvas \
  --prompt "Draft a concise Q4 roadmap memo based on my Drive docs." --json

# DeepSeek with DeepThink (深度思考), Web Search (智能搜索), and silent file upload
web-ai-subagent run \
  --provider deepseek \
  --thinking on \
  --search \
  --file ./spec.md \
  --stream-text \
  --prompt "Analyze this spec and list edge cases."

# Gemini Task mode + Thinking level + Local Bridge + multi-file upload
web-ai-subagent run \
  --provider gemini \
  --task \
  --model hydrogen \
  --thinking low \
  --local-bridge auto \
  --on-approval park \
  --file ./spec.md \
  --file ./diagram.png \
  --stream \
  --prompt "Review both attachments and summarize key trade-offs."

# 2-way or 3-way concurrent compare (Gemini + ChatGPT + DeepSeek)
web-ai-subagent compare --all --search --prompt "Compare Node 22 native WebSocket vs ws" --json
web-ai-subagent compare --providers gemini,deepseek --thinking on --prompt "Compare two designs" --json

# Multi-turn conversation resume, topic pinning & deterministic auto-routing
web-ai-subagent run --provider deepseek --topic q4-plan --prompt "Draft Q4 architecture" --json
web-ai-subagent run --provider deepseek --continue-last --prompt "Add rollback plan" --json
web-ai-subagent run --provider gemini --session <session_id|url|job_id> --prompt "Follow-up" --json
web-ai-subagent run --provider gemini --route auto --prompt "Continue Q4 architecture" --json

# Manage local conversation sessions & adapters
web-ai-subagent sessions list --provider deepseek --json
web-ai-subagent sessions show <ref> --json
web-ai-subagent sessions delete <ref> --json
web-ai-subagent adapters list --json
web-ai-subagent adapters validate [filePath] --json

# Manage Safe / Turbo guardrails & launch local Web Workbench (:3858)
web-ai-subagent safety status --json
web-ai-subagent safety set turbo --accept-risk --json
web-ai-subagent safety set safe --json
web-ai-subagent ui --port 3858
web-ai-subagent serve --port 3858 --allow-dir ~/Projects

# Async submit, watch, status, result, list, stats, and circuit-breaker reset
web-ai-subagent submit --provider gemini --model neon --deep-research --prompt "Market landscape 2026" --json
web-ai-subagent watch <jobId> --stream-text
web-ai-subagent status <jobId> --json
web-ai-subagent result <jobId> --json
web-ai-subagent list --limit 20 --json
web-ai-subagent stats --json
web-ai-subagent resume --provider deepseek --json
```

> **Note**: Both `web-ai-subagent` and `web-ai-research` invoke the same CLI binary; `web-ai-subagent-mcp` launches the portable JSON-RPC 2.0 MCP stdio server. See [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) for the full bidirectional tool protocol.
