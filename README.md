<div align="center">

# `web-ai-subagent`

**Turn your logged-in Claude, Gemini, ChatGPT & DeepSeek web subscriptions into zero-API-cost local AI subagents.**

**English** | [简体中文](./README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/web-ai-subagent?style=flat-square&color=0ea5e9)](https://www.npmjs.com/package/web-ai-subagent)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10b981?style=flat-square)](./package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-6366f1?style=flat-square)](./LICENSE)
[![CI](https://github.com/Harzva/web-ai-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/Harzva/web-ai-subagent/actions/workflows/ci.yml)
[![MCP Ready](https://img.shields.io/badge/MCP-JSON--RPC%202.0-8b5cf6?style=flat-square)](./bin/mcp.mjs)
[![Agent Skill](https://img.shields.io/badge/Agent%20Skill-SKILL.md-f59e0b?style=flat-square)](./SKILL.md)

Zero runtime dependencies · Ego Lite default + Node 22 CDP · Unified File & Filtered Folder Mounting · Auto-Attach Self-Healing Loop · Bidirectional Local Tool/Skill Bridge · Controlled Closed-Loop Verification · Multi-Turn Resume & Auto-Routing · Sandboxed Artifact Downloads · Safe / Turbo Guardrails · DevSpace `$ Saved` Telemetry

</div>

---

## 💬 One-Sentence Agent Prompt (Zero-Friction Setup & Use)

Prefer letting your AI coding agent handle everything? Copy and paste **one sentence** into Antigravity, Codex, Claude Code, Cursor, or OpenCode:

- **One-sentence install & setup**:
  > Install `web-ai-subagent` globally (`npm install -g web-ai-subagent`, repo: `https://github.com/Harzva/web-ai-subagent`), run `web-ai-subagent doctor --json` to verify my Ego Lite or Chrome CDP browser driver, wire up its `SKILL.md` and `web-ai-subagent-mcp` MCP server for this agent, and report readiness.
- **One-sentence 4-way parallel research**:
  > Use `web-ai-subagent` (`compare --all --search`) to run my logged-in Gemini, ChatGPT, DeepSeek, and Claude web subscriptions in parallel on "<your topic>" and synthesize the trade-offs.
- **One-sentence workspace review**:
  > Use `web-ai-subagent` with `--dir .` (or `--tools readonly --workspace .`) to have my logged-in web AI inspect this repo and return an actionable review.

---

## 🤖 Supported Web ChatAgents

| ChatAgent | Status | Capabilities | Adapter / Docs |
| :--- | :---: | :--- | :--- |
| ✨ **Gemini** (`gemini.google.com`) | ✅ | Standard, Web Search, Deep Research, Task Mode, Thinking L/M/H, Local Bridge detection, Silent Multi-File Upload, Multi-Turn Resume | [`src/adapters/gemini.mjs`](./src/adapters/gemini.mjs) |
| 🌟 **Gemini Plus** (`--provider gemini-plus`) | ✅ | Native `@app` / `@skill` picker (`@Drive`, `@Docs`, `@Notebook`, `@Gmail`, `@skill`), `Canvas`, & `制作图片` / Image Generation Auto-Download (`--gemini-tool`, `--gemini-app`) | [`src/adapters/gemini.mjs`](./src/adapters/gemini.mjs) |
| 💬 **ChatGPT** (`chatgpt.com`) | ✅ | Standard, Native Web Search, Deep Research, Silent Upload, Code Interpreter Auto-Download, Multi-Turn Resume | [`src/adapters/chatgpt.mjs`](./src/adapters/chatgpt.mjs) |
| 🧠 **DeepSeek** (`chat.deepseek.com`) | ✅ | Standard, DeepThink (`深度思考`), Web Search (`智能搜索`), Silent File & Filtered Folder Upload, Multi-Turn Resume | [`src/adapters/deepseek.mjs`](./src/adapters/deepseek.mjs) |
| 🟠 **Claude** (`claude.ai`) | ✅ | Standard, Web Search, Research, Model Picker (`opus`/`sonnet`/`haiku`), Extended Thinking, Silent File & Filtered Folder Upload, `/chat/<id>` Resume | [`src/adapters/claude.mjs`](./src/adapters/claude.mjs) |
| 🌙 **Kimi** (`kimi.com`) | 🚧 | Planned · Long-document ingestion, Kimi Researcher & PPT/Doc export downloads *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🫧 **Tencent Yuanbao** (`yuanbao.tencent.com`) | 🚧 | Planned · Real-time WeChat Official Account article search *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| ⚡ **Grok** (`grok.com`) | 🚧 | Planned · Real-time X (Twitter) discourse & developer signal tracking *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🌐 **Qwen Chat** (`chat.qwen.ai`) | 🚧 | Planned · Qwen-Max/Coder, Web Search & Artifacts export *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🔎 **Perplexity** (`perplexity.ai`) | 🚧 | Planned · Multi-source academic & web citation research *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🫛 **Doubao** (`doubao.com`) | 🚧 | Planned · Chinese writing, document analysis & image generation *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🕹️ **Manus / Genspark / Coze Space / AutoGLM** | 🚧 | Planned · Long-horizon autonomous web agents with async artifact handoff *(PR Welcome)* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |

> **Guardrail Scope Note**: All 4 built-in adapters (Gemini, ChatGPT, DeepSeek, and Claude) strictly honor Safe/Turbo rate ledgers, per-provider single-flight locks, and zero login/CAPTCHA/rate-limit bypass — whenever an auth or verification challenge appears, the subagent pauses cleanly for human handoff.

---

## 🌐 Supported Browser Drivers

| Browser Driver | Status | Capabilities | Implementation |
| :--- | :---: | :--- | :--- |
| 🧭 **Ego Lite** *(Default)* | ✅ | Zero focus stealing, native isolated `taskSpace`, built-in `handOff()`, `<=350ms` auto-probe | [`src/drivers/ego-driver.mjs`](./src/drivers/ego-driver.mjs) |
| 🧩 **Chrome / Edge / Brave (CDP)** | ✅ | Zero-dep Node 22 native WebSocket CDP (`127.0.0.1:9222`), isolated `Target.createTarget` tabs, loopback upload | [`src/drivers/cdp-driver.mjs`](./src/drivers/cdp-driver.mjs) |
| 🌈 **Arc** | 🚧 | Planned · Dedicated profile CDP discovery & workspace-safe tab lifecycle | [`src/drivers/types.mjs`](./src/drivers/types.mjs) |
| 🔐 **Loopback SSH CDP Tunnel** | 🚧 | Planned · Guided `ssh -L 9222:127.0.0.1:9222` remote desktop browser bridge | [`src/drivers/types.mjs`](./src/drivers/types.mjs) |

---

## 🔌 Supported Agent Hosts & Interfaces

| Host / Interface | Status | Description | Entry / Docs |
| :--- | :---: | :--- | :--- |
| ⌨️ **CLI** (`web-ai-subagent` / `web-ai-research`) | ✅ | Sync/async runs, NDJSON & raw text streaming, 3-way compare, session CRUD, safety & adapter tools | [`bin/cli.mjs`](./bin/cli.mjs) |
| 🔗 **MCP Server & MCP App** (`web-ai-subagent-mcp`) | ✅ | Pure JSON-RPC 2.0 stdio server (`web_ai_dispatch`, `web_ai_status`, `web_ai_sessions`, `web_ai_safety`) + SEP-1865 UI resources | [`bin/mcp.mjs`](./bin/mcp.mjs) |
| 🧩 **Agent Skill** (`SKILL.md`) | ✅ | Portable Agent Skills manifest ready for Antigravity, Codex, Claude Code, Cursor & OpenCode | [`SKILL.md`](./SKILL.md) |
| 🖥️ **Local Streaming Workbench** (`:3858`) | ✅ | Linear/Raycast-inspired 3-column local UI: SSE streaming, 3-way compare, session directory, download handoff, Turbo modal | [`src/web-server.mjs`](./src/web-server.mjs) |
| 🪪 **Embeddable SSE Cards** (`/embed/card`) | ✅ | Scoped-token embeddable live progress & DevSpace telemetry cards for external workbenches | [`src/embed-card.html`](./src/embed-card.html) |
| 📐 **ChatAgent Adapter Protocol v1** | ✅ | Validated `defineAdapter` contract, starter template, `WEB_AI_ADAPTERS_DIR` loader & CLI validator | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🔧 **Bidirectional Local Tool & Skill Bridge** | ✅ | Opt-in (`--tools none` default) multi-hop `web-ai-tool-call/v1` loop, 2-stage secret firewall & `WAITING_HUMAN` CAS approval gate | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |

---

## 🛡️ Safety Modes & 6 Unbreakable Guardrails

| Mode | Cooldown | Hourly / Daily Cap | Headless Browser | Activation & Auto-Revert |
| :--- | :---: | :---: | :---: | :--- |
| 🛡️ **Safe** *(Default)* | `30–45s` jitter | `12 / hour` · `50 / 24h` | ❌ Forbidden (`exit 2`) | Enabled by default |
| ⚡ **Turbo** *(Explicit Unlock)* | `0s` | `60 / hour` · `250 / 24h` *(hard cap)* | ✅ Allowed (`--headless`) | Requires `--accept-risk`; auto-reverts to Safe after **30 min** |

**6 Hard Invariants enforced even in Turbo mode:**
1. **Never bypass login, CAPTCHA, Turnstile, or 429 walls** — immediately calls `handOff()`, saves `debug/handoff.png`, opens the provider circuit breaker, and alerts the human.
2. **Per-provider single-flight atomic lock** (`O_CREAT | O_EXCL` + 5s heartbeat) — serializes same-provider requests while allowing Gemini, ChatGPT, and DeepSeek to run concurrently.
3. **`realpathSync` file sandbox & credential blacklist** — always blocks `~/.ssh`, `~/.aws`, `~/.gnupg`, `.env*`, `~/Library`, `/etc`, and internal state internals.
4. **Never auto-click permission / approval cards** — parks in `waiting_human` (`--on-approval park`) or exits cleanly (`--on-approval abort`).
5. **Loopback-only (`127.0.0.1`) & CSRF-guarded `:3858` API** — enforces canonical `Host`, `Origin`, `HttpOnly SameSite=Strict` cookie, and `X-Workbench-Token` on all mutating routes.
6. **Unified atomic rate ledger & pure MCP `stdout`** — Safe & Turbo share one atomic `rate-ledger.json` (switching Turbo → Safe immediately enforces Safe limits against recent Turbo runs), and MCP `stdout` emits strictly JSON-RPC 2.0.

> **Personal Automation Honesty Notice**: `web-ai-subagent` is designed strictly for **personal local browser automation** using your own logged-in web subscriptions on your own machine. It is **not** a commercial API proxy, credential-sharing service, or anti-bot bypass tool. Always respect each provider's Terms of Service.

---

## ⚡ Quick Start

### 1. Install (Node.js `>= 22.0.0`, 0 npm dependencies)

```bash
npm install -g web-ai-subagent
web-ai-subagent --version
web-ai-subagent doctor --json
```

### 2. Choose Your Browser Driver

- **Ego Lite (Default)**: Sign in to Gemini, ChatGPT, and/or DeepSeek inside Ego Lite. `--driver auto` detects it in `<=350ms`.
- **Chrome / Edge / Brave CDP**: Launch a dedicated headed profile on loopback:
  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --remote-debugging-port=9222 \
    --user-data-dir="$HOME/.local/share/web-ai-subagent-chrome"
  ```

### 3. Run Your First Subagent

```bash
# DeepSeek with DeepThink (深度思考) + Web Search + silent file attachment
web-ai-subagent run \
  --provider deepseek \
  --thinking on \
  --search \
  --file ./spec.md \
  --stream-text \
  --prompt "Summarize the architecture trade-offs in this spec."

# Gemini Task Mode + Thinking Level + Local Bridge check + multi-file upload
web-ai-subagent run \
  --provider gemini \
  --task \
  --model hydrogen \
  --thinking low \
  --local-bridge auto \
  --file ./spec.md \
  --file ./diagram.png \
  --stream \
  --prompt "Review both attachments and highlight risks."
```

---

## 🔧 Bidirectional Whitelisted Local Skill & Tool Bridge (`--tools`)

Opt-in (`--tools none` by default) host-authoritative multi-hop tool calling lets web Gemini, ChatGPT, and DeepSeek safely inspect a bounded `--workspace` directory, read opted-in skills (`--allow-skill`), and invoke probed CLI bridges — while enforcing a **2-stage secret firewall** and an **immediate-release `WAITING_HUMAN` approval gate** for every non-read action:

| Local Tool / Bridge | Risk | Status | Security Guarantee | Docs |
| :--- | :---: | :---: | :--- | :--- |
| 📂 **`fs_list` / `fs_read` / `fs_grep`** | `read` | ✅ | `realpathSync` confinement (rejects `/` & `$HOME`), pre-read credential denylist (`.env*`, `.ssh/`, `*.pem`), FIFO/binary guard, post-read secret redaction & `16 KiB` cap | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| ✍️ **`fs_write` / `fs_patch` + Git Audit** | `write` | ✅ | Pure-backend atomic writes (`--tools write` only, never in `readonly`/`none`); pre-park Unified Diff preview, `"__NEW_FILE__"` & SHA-256 TOCTOU defense, `workspace_changes` Git audit | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🧩 **`skill_list` / `skill_read`** | `read` | ✅ | Zero skills exposed by default; reads only opted-in `--allow-skill` `SKILL.md` & `references/**` through secret redactor | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 📄 **`skill_markitdown` / `skill_aihot`** | `read` | ✅ | Built-in read-only CLI presets advertised only when probed on host; `shell: false`, minimal scrubbed `env`, no URLs | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| ⚙️ **Custom `tool-bridge.json`** | `read` \| `write` \| `exec` | ✅ | Loaded only from `--tool-config` or `~/.config/web-ai-subagent/tool-bridge.json` (never from `--workspace`); supports `outputFiles`, `timeoutMs` (up to `600s`), & `verifyPresets`; defaults to `risk: "exec"` | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🔁 **Closed-Loop Verification (`--verify-*` / `loop`)** | host `exec` | ✅ | Runs host-whitelisted QA scripts/presets (`shell: false`, scrubbed `<untrusted_data_...>` output), attaches `--verify-file` QA artifacts per round, fail-closed exit/regex verdict (`1..5` rounds) | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🛑 **`WAITING_HUMAN` Approval Gate** | `write` \| `exec` | ✅ | Never auto-runs even in Turbo; immediately releases tab & lock (`0s` hold); atomic CAS `--yes`/`--no`/`--abort` with TOCTOU hash checks | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |

```bash
# Inspect enabled & probed local tools
web-ai-subagent tools list --tools readonly --workspace ./my-repo --json

# Run a warm-tab multi-hop read-only workspace inspection
web-ai-subagent run \
  --provider deepseek \
  --tools readonly \
  --workspace ./my-repo \
  --max-tool-hops 4 \
  --stream-text \
  --prompt "Inspect package.json and src/index.mjs and explain the exports."

# Run a controlled write session (Unified Diff preview + WAITING_HUMAN approval + Git audit)
web-ai-subagent run \
  --provider deepseek \
  --tools write \
  --workspace ./my-repo \
  --max-tool-hops 4 \
  --stream-text \
  --prompt "Inspect src/index.mjs and propose a clean patch to add a helper export."

# Approve, deny, or abort a paused WAITING_HUMAN non-read tool call (with Unified Diff & TOCTOU check)
web-ai-subagent approve <jobId> <callId> --yes|--no|--abort

# Gemini Plus: Canvas / Image auto-download + @app mentions
web-ai-subagent run --provider gemini-plus --gemini-tool image --prompt "Draw a crisp system diagram" --json
web-ai-subagent run --provider gemini-plus --gemini-app drive,docs,notebook --gemini-tool canvas --prompt "Draft Q4 memo" --json

# Controlled Closed-Loop Verification (run host QA script + attach visual/log artifacts across rounds)
web-ai-subagent run \
  --provider gemini --model neon \
  --verify-script ./scripts/qa.sh \
  --verify-file ./qa/contact_sheet.jpg \
  --verify-max-rounds 3 \
  --stream-text \
  --prompt "Review the render and fix any layout issues."
web-ai-subagent loop --provider deepseek --verify-preset ui-qa --prompt "Verify latest build." --json
```

---

## 🔥 3-Way Parallel Compare

Run **Gemini + ChatGPT + DeepSeek** concurrently (each isolated by its own per-provider single-flight lock) and receive a unified JSON diff + combined estimated USD savings:

```bash
# 3-way parallel compare
web-ai-subagent compare --all --search --prompt "Compare Node 22 native WebSocket vs ws" --json

# Pick any subset
web-ai-subagent compare --providers gemini,deepseek --thinking on --prompt "Review our retry policy" --json
```

---

## 🔁 Multi-Turn Resume & Deterministic Auto-Routing

Conversations are indexed atomically in `<stateDir>/sessions.json` with zero-LLM deterministic titles, summaries, and CJK/Latin keywords. Before submitting a follow-up, the runner snapshots `baseline_turns` so only the newly generated turn is streamed and extracted.

```bash
# Start a topic-pinned session
web-ai-subagent run --provider deepseek --topic queue-v3 --prompt "Design our retry queue" --json

# Continue the last session for a provider, or resume by session_id / URL / job_id
web-ai-subagent run --provider deepseek --continue-last --prompt "Now list edge cases" --json
web-ai-subagent run --provider gemini --session <session_id|url|job_id> --prompt "Follow-up" --json

# Deterministic auto-routing (CJK bigram + Latin overlap >= 0.35, zero LLM calls)
web-ai-subagent run --provider deepseek --route auto --prompt "Add dead-letter handling to the retry queue" --json

# Inspect or remove local session index entries
web-ai-subagent sessions list --provider deepseek --json
web-ai-subagent sessions show <ref> --json
web-ai-subagent sessions delete <ref> --json
```

---

## 📦 Artifact Auto-Downloads & Local Path Handoff

Generated files (ChatGPT Code Interpreter CSV/PDF/ZIP exports, downloadable links, generated images `>= 256×256`) are automatically downloaded from the **new assistant turn only** into `<stateDir>/jobs/<jobId>/downloads/` with `realpathSync` containment, `0o644` non-executable permissions, and SHA-256 verification:

```bash
# Downloads automatically by default (pass --no-download-artifacts to opt out)
web-ai-subagent run --provider chatgpt \
  --prompt "Use Python to generate demo.csv and provide a download link." --json
# -> result.downloaded_files: [{ filename, path, size_bytes, sha256, kind, mime }]
```

---

## 📊 DevSpace Token & API `$` Saved Telemetry

Every run separates **exact physical I/O** (`prompt_chars`, `answer_chars`, `ttft_ms`, `stream_ms`) from **heuristic token estimates** (`cjk_200k_hybrid_v2`) and **estimated API-equivalent USD savings** (`cost_saved_est`, `saved_usd_est`):

| Reference Pricing Profile | Input / 1M tok | Output / 1M tok | Default Scope |
| :--- | ---: | ---: | :--- |
| `gemini-4-hydrogen` | `$0.50` | `$3.00` | Gemini Hydrogen & conservative fallback for unknown/auto Gemini |
| `gemini-4-neon` | `$2.00` | `$12.00` | Gemini 4 Neon |
| `gemini-4-carbon` | `$2.50` | `$15.00` | Gemini 4 Carbon |
| `chatgpt` | `$8.00` | `$40.00` | ChatGPT (`ref gpt-6.2-astra`) |
| `deepseek-r1` | `$0.55` | `$2.19` | DeepSeek Reasoner (`深度思考` / R1) |
| `deepseek-v3` | `$0.28` | `$1.10` | DeepSeek V3 |

Override rates anytime via `WAR_PRICING_OVERRIDES_JSON`, or check cumulative stats with `web-ai-subagent stats --json` or the `:3858` Workbench (`web-ai-subagent ui --port 3858`).

---

## 🛠️ Build Your Own ChatAgent Adapter in 15 Minutes

Want to add **Kimi**, **Tencent Yuanbao**, **Grok**, **Qwen**, **Perplexity**, or **Doubao**? Use **ChatAgent Adapter Protocol v1**:

```bash
# 1. Copy the commented starter template
cp src/adapters/template.mjs ./my-agent.mjs

# 2. Fill in live-verified Tier 1 / Tier 2 selectors using defineAdapter(...)
# 3. Validate against Adapter Protocol v1 (exit 0 = valid, exit 2 = schema errors)
web-ai-subagent adapters validate ./my-agent.mjs --json

# 4. Load externally without forking
WEB_AI_ADAPTERS_DIR=./my-adapters web-ai-subagent adapters list --json
```

Read the full specification in [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) and contribution guidelines in [`CONTRIBUTING.md`](./CONTRIBUTING.md).

---

## 🔌 MCP Server Configuration

```json
{
  "mcpServers": {
    "web-ai-subagent": {
      "command": "web-ai-subagent-mcp"
    }
  }
}
```

## License

[MIT](./LICENSE) © 2026 Harzva & Contributors
