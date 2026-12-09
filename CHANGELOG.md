# Changelog

All notable changes to `web-ai-subagent` are documented in this file.

## [2.6.1] - 2026-12-09

### Added & Improved
- **Telemetry & Workbench Refresh**: Added backward-compatible `last_7d` and 24-bucket `hourly_24h` telemetry summaries (`src/telemetry.mjs`, `tests/safety.test.mjs`) and refreshed `:3858` Workbench (`src/web-ui.html`) & embed card (`src/embed-card.html`).
- **Packaging & OIDC Trusted Publishing**: Normalized `package.json` `bin` entries (`bin/cli.mjs`, `bin/mcp.mjs`) and enabled zero-token GitHub Actions OIDC Trusted Publishing (`--provenance`).

## [2.6.0] - 2026-12-09

### Added
- **Unified File & Folder Mounting (`src/folder-mount.mjs`, `--dir` / `--folder` / `--file <dir>`)**:
  - Zero-dependency PKZIP archive builder (`createZipBuffer` via built-in `node:zlib` + CRC-32) and deterministic `TREE.md` summary generator (`buildFolderTreeMarkdown`).
  - Reuses `src/safety/sandbox.mjs`, `src/tools/sandbox.mjs`, and `src/tools/redactor.mjs`: strictly forbids `/` and `$HOME`, blocks symlink escape via `realpathSync`, filters `.env*`, `.ssh/`, `.aws/`, `*.pem`, `*.key`, `.git/`, `node_modules/`, FIFOs/sockets, and oversized binaries, enforces max file count & max total bytes, and scrubs accidental inline secrets in staged text copies.
  - Platform-aware adaptation across Gemini/Gemini Plus (prefers native `--local-bridge` when paired in Task mode, falls back to `TREE.md` + filtered files/ZIP), ChatGPT (`TREE.md` + filtered `.zip` via silent `setInputFiles` / `Page.fileChooserOpened`), Claude (`TREE.md` + key files or filtered `.zip`), and DeepSeek.
- **Claude Web Adapter (`src/adapters/claude.mjs`)**:
  - Full `WebAISubagentAdapter v1` compliant adapter for `claude.ai` (model selection, Extended Thinking toggle, `/chat/<id>` session resume, silent file & filtered folder upload), registered alongside Gemini, ChatGPT, and DeepSeek (`4/4` built-ins).
- **Read-Failure Auto-Attach Self-Healing Loop (`src/auto-attach.mjs`, `--auto-attach-paths auto|off`, `--max-auto-attach-retries`)**:
  - **Proactive (pre-send)**: When `--allow-dir` or `--workspace` is explicitly authorized and `--auto-attach-paths` is `auto`, scans `--prompt` for referenced local files/folders strictly inside the explicit whitelist (never outside whitelist, never credentials/symlinks) and auto-stages them.
  - **Reactive (post-send self-heal)**: Detects clear bilingual signals that a web AI (Claude / ChatGPT / Gemini / DeepSeek) cannot access/read a mentioned local file/folder or asks to upload it, silently attaches the whitelisted file or filtered folder bundle in the same `--session`, and automatically follows up (bounded by `--max-auto-attach-retries`, default `1`), strictly honoring `rate-ledger.json`, single-flight lock, and Safe/Turbo guardrails (never bypassing login/CAPTCHA).
- **Cockpit, MCP & UI Synchronization**:
  - Exposed `dirs`, `auto_attach_paths`, `max_auto_attach_retries`, and `claude` across `bin/mcp.mjs`, Antigravity plugin `scripts/mcp-server.mjs`, `src/web-server.mjs`, `:3858` `src/web-ui.html`, `src/embed-card.html`, and plugin `assets/cockpit.html` / `assets/subagent-card.html`, with a live "auto-attached files/folders" status badge (`.aa-badge`).

## [2.5.0] - 2026-12-09

### Added
- **Controlled Closed-Loop Verification (`src/verify-loop.mjs`, `--verify-*` & `loop` subcommand)**:
  - Host-authoritative verification loop (`runVerifiedClosedLoop`) chaining Turn 0 and up to `--verify-max-rounds` (`1..5`, default `2`) follow-up QA rounds over the same `--session`, attaching sandbox-validated `--verify-file` artifacts on every round.
  - Mutually exclusive host-controlled command sources: `--verify-preset <name>` (loaded strictly from `--tool-config` or `~/.config/web-ai-subagent/tool-bridge.json` `verifyPresets`, never from `--workspace`), `--verify-script <path>` (validated via `validateSandboxedFilePath`), or `--verify-bin <cmd>` with repeatable `--verify-arg`.
  - Runs with `shell: false`, minimal scrubbed child `env`, `redactSecrets()` scrubbing on both `stdout` and `stderr`, randomized `<untrusted_data_<16hex>>` wrapping (`12 KiB` cap), and fail-closed verdict evaluation (`exitCode !== 0` or `failRegex` forces rework even if pass text appears).
  - Emits structured `VERIFY_ROUND_START`, `VERIFY_CMD_EXECUTED`, `VERIFY_ARTIFACT_ATTACHED`, `VERIFY_FEEDBACK_SENT`, `VERIFY_LOOP_PASSED`, and `VERIFY_LOOP_EXHAUSTED` events, streaming `[verify ...]` progress markers, and `verify_loop` summary in `--json` output.
- **Per-Hop Tool Attachments & `outputFiles` Bridge Support**:
  - `src/tools/bridge.mjs` supports optional `outputFiles: string[]` and `timeoutMs` up to `600_000` in explicit `tool-bridge.json` entries (resolving relative paths strictly inside `wsRoot`), plus top-level `verifyPresets`.
  - `src/tools/loop.mjs` propagates `attachments` on `continue_hop` and `attached_files` on `hopRecord` / `TOOL_RESULT`.
  - `src/ego-runner.mjs` parameterizes `uploadAttachedFiles(overrideFiles = null)` and uploads per-hop `attachments` cleanly before submitting follow-up tool hops.
- **Precondition & Package Exports**:
  - Added `INVALID_VERIFY_MAX_ROUNDS`, `INVALID_VERIFY_TIMEOUT`, `VERIFY_CMD_INVALID`, `VERIFY_PRESET_NOT_FOUND`, `VERIFY_ARTIFACT_INVALID`, and `INVALID_VERIFY_PASS_REGEX` precondition error codes, plus `./verify-loop` export in `package.json` and `src/index.mjs`.

## [2.4.0] - 2026-12-09

### Added
- **Pure-Backend Controlled Local Write (`--tools write`) with Unified Diff Approval & Git Audit**:
  - `src/tools/builtin-write.mjs`: Deterministic `buildUnifiedDiff`, strict `resolveWritableWorkspacePath` (blocks symlink traversal and credential targets even with human approval), pre-park `buildWriteApprovalPreview` (validating `fs_patch` targets before parking, computing Unified Diff, `affectedFiles`, `+N / -M` stats, and `baseFileHashes` with `"__NEW_FILE__"` sentinel), and atomic `fs_write` / `fs_patch` (`risk: "write"`, `0o644` + `tmp` rename).
  - Never exposed in `--tools none` or `--tools readonly`, and **never** auto-executed even under `--safety turbo`.
  - `src/tools/git-audit.mjs`: `captureWorkspaceBaseline` and `computeWorkspaceChanges` (`git_available`, `head_before`, `created`, `modified`, `diff_stat`, `write_count`) persisted as `workspace_changes` + `WORKSPACE_DIFF_CAPTURED` event.
  - TOCTOU `"__NEW_FILE__"` sentinel verification in `src/tools/approvals.mjs` (rejects with `TOCTOU_HASH_MISMATCH` if a target file appeared while parked).
- **Gemini Plus (`--provider gemini-plus`, `--gemini-tool`, `--gemini-app`)**:
  - Transparently normalizes `--provider gemini-plus` to `provider: "gemini"` + `geminiPlus: true` (preserving single-flight lock & session unity).
  - Supports `--gemini-tool <canvas|image|video|music>` (`GEMINI_TOOL_VERIFIED`, high-res generated image completion & auto-download into `jobs/<id>/downloads/`) and `--gemini-app <csv>` (`skill,drive,docs,sheets,gmail,calendar,keep,tasks,photos,notebook,workspace` via `@` mention picker, `GEMINI_APP_VERIFIED`).
- **`:3858` UI & MCP App Upgrades**:
  - Syntax-tinted pure-DOM Unified Diff viewer inside the `WAITING_HUMAN` Approval Card, `受控读写 (write)` tool selector, Gemini Plus tool & `@关联应用` composer chips, Workspace Changes (Git Audit) card, and MCP `gemini_tool` / `gemini_apps` / `workspace_changes`.

## [2.3.0] - 2026-12-09

### Added
- **Bidirectional Whitelisted Local Skill & Tool-Call Loop (`--tools none|readonly|all|<csv>`)**:
  - Host-authoritative multi-hop tool loop (`src/tools/loop.mjs`, `web-ai-tool-call/v1` wire format) with warm-tab reuse, strict DOM stale-turn barriers, rotated 16-hex `hop_nonce`, fail-closed protocol checks, duplicate SHA-256 loop breaker, and honest per-hop `rate-ledger.json` debiting + elapsed-aware intra-hop pacing.
  - **Two-Stage Security Firewall (`src/tools/sandbox.mjs`, `src/tools/redactor.mjs`, `src/tools/schema.mjs`)**: `realpathSync` workspace confinement (rejecting `/` and `$HOME`), exact pre-read credential denylist (`.env*`, `.ssh/`, `.aws/`, `*.pem`, etc.), `O_NOFOLLOW | O_NONBLOCK` FIFO/binary guards, post-read secret redaction (including unclosed/chunk-split PEM keys), `16 KiB` payload cap, and surgical output defanging.
  - **Built-in Tools & Opt-In Skill/CLI Bridge (`src/tools/builtin-fs.mjs`, `src/tools/skills.mjs`, `src/tools/bridge.mjs`, `src/tools/registry.mjs`)**: `fs_list`, `fs_read`, `fs_grep`, zero-by-default `skill_list`/`skill_read` (`--allow-skill`), probed presets (`skill_markitdown`, `skill_aihot`), and `tool-bridge.json` CLI bridge (`shell: false`, minimal scrubbed env, never auto-loaded from `--workspace`).
  - **Immediate-Release `WAITING_HUMAN` 3-Way Approval Gate (`src/tools/approvals.mjs`)**: Non-read tools (`write`/`exec`) never auto-run even in Turbo; immediately releases browser tab & provider lock (`0s` hold), supports atomic CAS `approve`/`deny`/`abort` with TOCTOU `base_file_hashes` re-verification across CLI (`approve <jobId> <callId> --yes|--no|--abort`), CSRF-hardened `:3858` `POST /api/jobs/:id/approvals/:callId` Approval Card, and MCP `web_ai_approve_tool_call`.
  - New `web-ai-subagent tools list` CLI command, `GET /api/tools`, `./tools` package export, and `docs/TOOL-BRIDGE.md`.

## [2.2.0] - 2026-12-09

### Added
- **DeepSeek Adapter (`chat.deepseek.com`)**: Full support for Standard, Web Search (`智能搜索`), DeepThink (`深度思考`, with reasoning/answer separation), silent multi-file upload, transient `"服务器繁忙"` handling, and `deepseek-r1` (`$0.55/$2.19`) / `deepseek-v3` (`$0.28/$1.10`) API USD savings estimation.
- **3-Way Parallel Compare**: `web-ai-subagent compare --all` or `--providers gemini,chatgpt,deepseek` (and `POST /api/compare` + `:3858` UI `三端并行`).
- **Conversation Resume & Deterministic Auto-Routing**: Atomic `<stateDir>/sessions.json` registry (`sessions list|show|delete`, `GET/DELETE /api/sessions`, MCP `web_ai_sessions`), `--session <ref>`, `--continue-last`, `--topic <key>`, and zero-LLM `--route auto` CJK/Latin similarity routing with `baseline_turns` anchoring.
- **Artifact Auto-Download & Local Path Handoff**: Sandboxed CDP/Ego downloads into `<stateDir>/jobs/<jobId>/downloads/` with suggested filename preservation, SHA-256 verification, `0o644` non-executable enforcement, `GET /api/jobs/:id/downloads/:filename`, and local handoff UI panel (`--no-download-artifacts` opt-out).
- **ChatAgent Adapter Protocol v1**: `src/adapters/contract.mjs` (`defineAdapter`, `validateAdapter`), `src/adapters/template.mjs`, `WEB_AI_ADAPTERS_DIR` dynamic external adapter loading, `web-ai-subagent adapters list|validate`, and `docs/ADAPTER-PROTOCOL.md`.
- **Open-Source Packaging & CI**: Standardized `package.json` metadata (`Harzva/web-ai-subagent`), MuseBot-style `README.md` & `README.zh-CN.md`, portable `SKILL.md`, `CONTRIBUTING.md`, GitHub Actions CI (`ci.yml`) and npm release workflow (`release.yml`).

## [2.1.0] - 2026-12-09

### Added
- **Pluggable Browser Driver Layer**: Default **Ego Lite** driver (`<=350ms` probe) + zero-dependency Node 22 **Chrome/Edge CDP** driver (`Target.createTarget` isolated tabs, dual-injected init hooks, loopback file upload, headless guard).
- **Two-Tier Safety Policy Engine**: Default **Safe** mode (`30–45s` cooldown, `12/h`, `50/24h`, headless forbidden) vs explicit **Turbo** mode (`--safety turbo --accept-risk`, `0s` cooldown, `60/h`, `250/24h`, 30-min auto-revert TTL) backed by a unified atomic cross-mode rate ledger and 6 unbreakable hard invariants.
- **API USD Savings Telemetry**: `API_PRICING_PER_1M`, `computeEstimatedCostSaved`, `WAR_PRICING_OVERRIDES_JSON`, `stats` subcommand, and live `$ Saved` telemetry pills across CLI, `:3858` Workbench, and MCP.
- **Portable State Paths & Clean Open-Source Pack**: Fail-closed external volume state anchor (`.external-state-anchor`), dual CLI aliases (`web-ai-subagent` / `web-ai-research`), standalone `web-ai-subagent-mcp` stdio server, and `scripts/verify-clean-pack.mjs`.

## [2.0.0] - 2026-12-08

### Added
- Initial release of zero-dependency async CLI, `:3858` SSE Local Workbench, and SEP-1865 MCP App bridge for logged-in **Gemini** (Standard, Search, Task Mode, Thinking levels, Local Bridge detection, Deep Research, silent multi-file upload) and **ChatGPT** (Standard, Search, Deep Research, silent multi-file upload).
- Page-scoped memory clipboard interception (zero OS clipboard contamination), per-provider single-flight atomic locking with 5s heartbeats, zombie worker reaping, DevSpace `cjk_200k_hybrid_v2` telemetry, and anti-CAPTCHA circuit breaker with human handoff.
