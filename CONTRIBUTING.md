# Contributing to `web-ai-subagent`

Thank you for helping grow the open-source ecosystem of local, zero-dependency Web AI subagents!

## Principles & Hard Invariants

Before opening a pull request, please keep our core engineering standards in mind:

1. **Zero Runtime Dependencies (`dependencies: {}`)**: Use Node.js `>= 22.0.0` built-in ESM modules (`node:fs`, `node:http`, native `fetch`, native `WebSocket`).
2. **Never Bypass Access Controls or Anti-Bot Gates**: Adapters and runners must **never** attempt to solve or bypass login pages, CAPTCHAs, Cloudflare Turnstile, or rate-limit walls. Always detect them honestly and hand off to the human (`handOff()` + circuit breaker).
3. **Never Auto-Click Approval / Permission Cards**: Tool/agent confirmation dialogs must park for the user or abort cleanly.
4. **No Personal Paths or Secrets**: Never commit hardcoded machine paths, personal email addresses, or tokens. Run `npm run verify:pack` before submitting.
5. **Preserve Pure JSON-RPC 2.0 `stdout` for MCP**: Any debug logs in MCP code paths must write to `stderr` only.

## Adding a New ChatAgent Adapter (~15 Minutes)

We maintain a standardized **ChatAgent Adapter Protocol v1** so you can add support for Kimi, Tencent Yuanbao, Grok, Qwen Chat, Perplexity, Doubao, Manus, or other web chat agents cleanly:

1. Read [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md).
2. Copy [`src/adapters/template.mjs`](./src/adapters/template.mjs) to a new file (e.g., `src/adapters/kimi.mjs` or an external folder pointed to by `WEB_AI_ADAPTERS_DIR`).
3. Fill in live-verified Tier 1 / Tier 2 / Tier 3 selectors using `defineAdapter(...)`.
4. Validate your adapter from the CLI:
   ```bash
   web-ai-subagent adapters validate ./src/adapters/kimi.mjs --json
   ```
5. Register it in `src/adapters/index.mjs` (for built-in adapters) and add unit tests in `tests/`.
6. Run the full verification suite:
   ```bash
   npm test
   npm run verify:pack
   ```

> **Note on Policy Compliance**: We intentionally exclude platforms with strict anti-automation policies (such as `Claude.ai`) from default built-in web automation; please use their official CLI or API instead.

## Pull Request Checklist

- [ ] `node --check` passes on all modified `.mjs` files
- [ ] `npm test` passes 100% with new tests covering your change
- [ ] `npm run verify:pack` outputs `"ok": true` with `0` dependencies and `0` findings
- [ ] `README.md` / `README.zh-CN.md` / `CHANGELOG.md` updated if user-facing behavior changed
