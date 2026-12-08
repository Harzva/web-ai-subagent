# Changelog

All notable changes to `web-ai-subagent` are documented in this file.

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
