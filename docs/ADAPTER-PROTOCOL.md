# ChatAgent Adapter Protocol v1 (`WebAISubagentAdapter v1`)

`web-ai-subagent` separates site-specific DOM knowledge from browser drivers, safety guardrails, session routing, and artifact handoff. Every supported Web ChatAgent (Gemini, ChatGPT, DeepSeek — and community plugins for Kimi, Yuanbao, Grok, Qwen, Perplexity, Doubao, or Manus) implements the **Adapter Protocol v1** contract defined in `src/adapters/contract.mjs`.

## 1. Architecture Overview

```text
+-------------------------------------------------------------------------+
| Host Interfaces: CLI (`web-ai-subagent`) | MCP (`bin/mcp.mjs`) | :3858  |
+------------------------------------+------------------------------------+
                                     |
                                     v
+-------------------------------------------------------------------------+
| Core Control Plane                                                      |
|  - Safety & Guardrails (`src/safety/`): Safe/Turbo, Atomic Rate Ledger  |
|  - Session Registry & Auto-Router (`src/sessions/`): `sessions.json`    |
|  - Artifact Download Engine (`src/artifacts/`): Sandboxed SHA-256       |
+------------------------------------+------------------------------------+
                                     |
                                     v
+-------------------------------------------------------------------------+
| 5-Step Deterministic Runner (`src/ego-runner.mjs`)                      |
|  1. Clear draft / Mode switch     4. Silent multi-file upload + barrier |
|  2. Bridge / Health check         5. Verified submit, stream & extract  |
|  3. Model / Thinking toggle       +  Artifact download + Session upsert |
+-------------------+---------------------------------+-------------------+
                    |                                 |
                    v                                 v
+------------------------------------+  +---------------------------------+
| Pluggable Driver (`src/drivers/`)  |  | Site Adapter (`src/adapters/`)  |
|  - Ego Lite (`ego-browser`, def.)  |  |  - `gemini.mjs`   (built-in)    |
|  - Chrome/Edge Node 22 Zero-Dep CDP|  |  - `chatgpt.mjs`  (built-in)    |
|                                    |  |  - `deepseek.mjs` (built-in)    |
|                                    |  |  - `WEB_AI_ADAPTERS_DIR/*.mjs`  |
+------------------------------------+  +---------------------------------+
```

## 2. Schema & Field Reference (`schemaVersion: "1.0"`)

Create adapters with `defineAdapter(spec)` from `src/adapters/contract.mjs` (or validate any plain object with `validateAdapter(adapter)`):

| Field | Required | Type | Description |
| :--- | :---: | :--- | :--- |
| `schemaVersion` | Auto | `"1.0"` | Stamped automatically by `defineAdapter()`. |
| `provider` | Yes | `string` | Lowercase ID matching `/^[a-z][a-z0-9_-]{1,31}$/` (used in `--provider`, locks, circuit breakers, `sessions.json`). |
| `displayName` | Yes | `string` | Human-readable label shown in CLI, MCP, and `:3858` Workbench. |
| `url` | Yes | `string` | Base `https://` URL for launching a new conversation. |
| `supportedModes` | Yes | `string[]` | Non-empty list of supported modes (always include `"standard"`; optional `"search"`, `"deep_research"`, `"task"`). |
| `timing` | Yes | `object` | Must include positive finite `defaultTimeoutSec` (plus optional `stabilizeSecStandard`, `stabilizeSecSearch`, `minChars`). |
| `selectors` | Yes | `object` | Tiered CSS selector map containing all 7 required slots + optional capability slots. |
| `loginUrlPatterns` | Rec. | `string[]` | URL substrings identifying unauthenticated login/SSO redirects (triggers human handoff; never auto-bypassed). |
| `conversationUrlRegex` | Opt. | `string` | JSON-safe regex string with capture group 1 extracting the conversation ID (enables Session Resume). |
| `conversationUrlPattern` | Opt. | `RegExp` | Optional native `RegExp` mirror of `conversationUrlRegex`. |
| `busyTextRegexes` | Opt. | `string[]` | Transient "server busy" patterns (retryable rate limit, does NOT open permanent auth circuit breaker). |
| `busyTextPatterns` | Opt. | `RegExp[]` | Optional native `RegExp[]` mirror of `busyTextRegexes`. |
| `supportsThinkingToggle` | Opt. | `boolean` | Declares binary reasoning toggle (e.g. DeepSeek `深度思考`). |
| `supportsSilentUpload` | Opt. | `boolean` | Declares support for silent `<input type="file">` uploads. |

> **Portability & Hygiene Invariant**: Adapters MUST NEVER contain hardcoded local filesystem paths (e.g., personal home directories or external mount paths), personal emails, or secrets. `validateAdapter()` enforces this automatically.

## 3. Tiered Selector Contract

Every array slot in `selectors` is an ordered list of candidate objects:

```js
{
  id: "myagent.composer.primary", // Unique identifier logged on selector degradation
  tier: 1,                        // 1 = semantic/testid, 2 = bilingual ARIA, 3 = structural fallback
  css: 'textarea[data-testid="chat-input"]',
  textRegex: "deep\\s*think|深度思考", // Optional case-insensitive RegExp string
  maxTextLen: 120,                // Optional text length ceiling for status chips
}
```

- **Tier 1 (`tier: 1`)**: Semantic custom elements, `data-testid` / `data-test-id`, or stable non-hashed component classes (e.g. `.ds-toggle-button`, `.ds-assistant-message-main-content`).
- **Tier 2 (`tier: 2`)**: Bilingual (ZH + EN) `aria-label`, `placeholder`, `role`, or attribute fallbacks. Triggers a `SELECTOR_DEGRADED` warning event when used so maintainers notice upstream DOM drift early.
- **Tier 3 (`tier: 3`)**: Last-resort structural CSS fallback (e.g. `form textarea`).

### Required Selector Slots (7)

1. `composer` — Text input (`<textarea>` or `[contenteditable="true"]`).
2. `sendBtn` — Submit button (must distinguish enabled vs disabled state).
3. `stopBtn` — Active generation Stop button (critical for streaming stability detection).
4. `turnContainer` — Assistant response wrapper (MUST exclude user prompt turns!).
5. `turnContent` — Final answer Markdown container (MUST exclude reasoning/thinking blocks!).
6. `actionBar` — Per-turn footer action row (signals turn completion).
7. `copyBtn` — Turn-level Copy button (MUST NOT match inline code-block copy buttons!).

### Optional Capability Slots

- **Reasoning / Thinking**: `thinkingToggle` / `thinkingToggleBtn`, `thinkingActiveBadge`, `thinkingBlock`, `thinkingMenuTrigger`, `thinkingMenuItem`.
- **Web Search / Research**: `searchToggle` / `searchToggleBtn`, `searchActiveBadge`, `deepResearchToggle`, `deepResearchActiveBadge`, `deepResearchReportContainer`, `planConfirmBtn`, `researchProgress`.
- **Silent Multi-File Upload**: `fileInput`, `toolsMenuBtn`, `uploadFileMenuItem`, `uploadChip`, `uploadSpinner`, `uploadErrorBanner`.
- **Artifacts & Health**: `artifactDownloadLink`, `busyBanner`, `wallSignals` (`{ selectors: string[], textRegexes: string[] }`).

## 4. Real-World DOM Engineering Lessons

Before writing selectors, inspect the live site in a logged-in browser and check for these common pitfalls discovered across Gemini, ChatGPT, and DeepSeek:

1. **Persisted Toggle States (DeepSeek Lesson)**:
   Many web apps remember toggle state across tabs (e.g. DeepSeek's `智能搜索` starts with `aria-pressed="true"` and `.ds-toggle-button--selected`). Always provide both `*Toggle` and `*ActiveBadge` so the runner checks `aria-pressed` before clicking and explicitly toggles features OFF when `standard` mode is requested.
2. **Isolate Thinking Blocks from Final Markdown**:
   Reasoning blocks often reuse the same `.markdown` class as the final answer (e.g. DeepSeek renders `.ds-markdown` inside `.ds-think-content`, while the final answer uses `.ds-markdown.ds-assistant-message-main-content`). Target the final-answer class or exclude `.ds-think-content` so reasoning never leaks into extracted Markdown.
3. **Shared Send / Stop Circle Buttons**:
   Some UIs reuse one circular button for Idle, Send, and Stop without an `aria-label` (differentiated only by `.disabled` class and SVG icon path). Use CSS `:not(.disabled)` + `:has(svg ...)` to separate Send from Stop cleanly.
4. **Multi-Ancestor Action Bars & Copy Buttons**:
   Action bars frequently sit 1–4 DOM ancestors above the assistant message node (e.g. ChatGPT's `.turn-action-controls` sits 3 levels above `[data-chatgpt-assistant-response]`, and DeepSeek's `.ds-flex` is a sibling of `.ds-message`). Always scope `copyBtn` to the turn-level action bar rather than `.md-code-block` copy buttons.
5. **Silent Multi-File Uploads**:
   Prefer live `input[type="file"]` injection via `setInputFiles` / `DOM.setFileInputFiles` (zero OS dialogs). If the site mounts multiple hidden inputs with distinct `accept` attributes (media vs documents, like Gemini), classify files dynamically and fall back to `waitForFileChooser` / `Page.fileChooserOpened` via `toolsMenuBtn`.
6. **JSON-Safe Regex Serialization**:
   Because the Ego Lite runner serializes adapter configs to JSON, always pair any `RegExp` field (`conversationUrlPattern`, `busyTextPatterns`) with its JSON-safe string counterpart (`conversationUrlRegex`, `busyTextRegexes`).
7. **Honest Walls vs Transient Busy**:
   NEVER attempt to auto-solve CAPTCHAs, bypass login walls, or auto-click permission approvals. Put CAPTCHA/login signals in `wallSignals` (triggers `needs_human` handoff + circuit breaker) and transient overload banners in `busyTextRegexes` (retryable without tripping auth breakers).

## 5. Step-by-Step: Build & Contribute a New Adapter in 15 Minutes

### Step 1: Copy the Starter Template

```bash
mkdir -p "$HOME/.config/web-ai-subagent/adapters"
cp src/adapters/template.mjs "$HOME/.config/web-ai-subagent/adapters/kimi.mjs"
```

### Step 2: Inspect the Live DOM

Open the target ChatAgent in your logged-in Ego Lite or Chrome/Edge DevTools and record:
- Composer, Send, and Stop selectors (check both empty-composer idle state and active streaming state).
- Mode/Thinking toggles and their exact active-state attributes (`aria-pressed`, `aria-checked`, selected class).
- Assistant turn wrapper vs user turn wrapper, thinking container vs final Markdown container.
- Turn action bar, Copy button, `<input type="file">` / attachment chip / upload spinner, and artifact download links.
- Conversation URL format (e.g. `/chat/<id>`) and login/CAPTCHA wall signals.

### Step 3: Validate Your Adapter Locally

```bash
web-ai-subagent adapters validate "$HOME/.config/web-ai-subagent/adapters/kimi.mjs" --json
```

Exit code `0` confirms schema v1 compliance (`ok: true`, `errors: []`). Exit code `2` prints exact field-level validation errors.

### Step 4: Load & Test via `WEB_AI_ADAPTERS_DIR`

```bash
export WEB_AI_ADAPTERS_DIR="$HOME/.config/web-ai-subagent/adapters"
web-ai-subagent adapters list
```

### Step 5: Open a Pull Request

1. Move your validated adapter into `src/adapters/<provider>.mjs` and register it in `src/adapters/index.mjs`.
2. Add unit tests covering `validateAdapter()`, mode normalization, and conversation URL extraction.
3. Run `npm test && npm run verify:pack` to verify 0 leaks and 0 runtime dependencies before opening your PR!
