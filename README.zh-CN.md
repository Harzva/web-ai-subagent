<div align="center">

# `web-ai-subagent`

**将已登录的 Claude、Google Gemini、ChatGPT 与 DeepSeek 网页订阅变成零 API 费用的本地 AI 子代理。**

[English](./README.md) | **简体中文**

[![npm version](https://img.shields.io/npm/v/web-ai-subagent?style=flat-square&color=0ea5e9)](https://www.npmjs.com/package/web-ai-subagent)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10b981?style=flat-square)](./package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-6366f1?style=flat-square)](./LICENSE)
[![CI](https://github.com/Harzva/web-ai-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/Harzva/web-ai-subagent/actions/workflows/ci.yml)
[![MCP Ready](https://img.shields.io/badge/MCP-JSON--RPC%202.0-8b5cf6?style=flat-square)](./bin/mcp.mjs)
[![Agent Skill](https://img.shields.io/badge/Agent%20Skill-SKILL.md-f59e0b?style=flat-square)](./SKILL.md)

零外部依赖 · 默认 Ego Lite + Node 22 CDP · 全平台文件与文件夹安全挂载 · 读取失败自动补传自愈闭环 · 双向白名单本地技能/工具桥接 · 受控闭环校验 · 多轮续聊与摘要自动路由 · 沙箱产出自动下载 · 安全/狂暴双档护栏 · DevSpace 省钱遥测

</div>

---

## 💬 一句话提示词版本（直接发给你的 AI Agent）

不想手动读文档或记 CLI 参数？直接把下面**一句话**发给你的 AI 编程助手（Antigravity、Codex、Claude Code、Cursor、OpenCode 等）：

- **一句话安装并接入（推荐首次使用）**：
  > 请帮我全局安装 `web-ai-subagent`（`npm install -g web-ai-subagent`，源码仓 `https://github.com/Harzva/web-ai-subagent`），运行 `web-ai-subagent doctor --json` 检查本机 Ego Lite 或 Chrome CDP 浏览器驱动，并把它的 `SKILL.md` 与 `web-ai-subagent-mcp` MCP 服务接入当前环境，完成后回报就绪状态。
- **一句话四端并行调研**：
  > 用 `web-ai-subagent` 并行调用我已登录的 Gemini、ChatGPT、DeepSeek 和 Claude（`compare --all --search`）调研「你的主题」，汇总关键差异与可执行结论。
- **一句话挂载目录审查代码**：
  > 用 `web-ai-subagent` 挂载当前项目目录（`--dir .` 或 `--tools readonly --workspace .`）让我已登录的网页 AI 审查核心代码并给出可执行改动清单。

---

## 🤖 支持的网页 ChatAgent 矩阵

| ChatAgent | 状态 | 核心能力 | 适配器 / 文档 |
| :--- | :---: | :--- | :--- |
| ✨ **Gemini** (`gemini.google.com`) | ✅ | 标准对话、联网搜索、Deep Research、任务模式 (`--task`)、思考等级 低/中/高、本机桥接检测、静默多文件上传、多轮续聊 | [`src/adapters/gemini.mjs`](./src/adapters/gemini.mjs) |
| 🌟 **Gemini Plus** (`--provider gemini-plus`) | ✅ | 原生 `@关联应用` / `@skill`（`@Drive`/`@Docs`/`@Notebook`/`@Gmail`/`@skill`）、`Canvas` 与 `制作图片` 高清产出自动下载（`--gemini-tool` / `--gemini-app`） | [`src/adapters/gemini.mjs`](./src/adapters/gemini.mjs) |
| 💬 **ChatGPT** (`chatgpt.com`) | ✅ | 标准对话、原生联网搜索、Deep Research、静默多文件上传、Code Interpreter 产出自动下载、多轮续聊 | [`src/adapters/chatgpt.mjs`](./src/adapters/chatgpt.mjs) |
| 🧠 **DeepSeek** (`chat.deepseek.com`) | ✅ | 标准对话、深度思考 (`--thinking on/off`)、智能搜索 (`--search`)、静默文件与过滤目录上传、多轮续聊 | [`src/adapters/deepseek.mjs`](./src/adapters/deepseek.mjs) |
| 🟠 **Claude** (`claude.ai`) | ✅ | 标准对话、联网搜索、Research、模型切换 (`opus`/`sonnet`/`haiku`)、扩展思考、静默文件与过滤目录上传、`/chat/<id>` 多轮续聊 | [`src/adapters/claude.mjs`](./src/adapters/claude.mjs) |
| 🌙 **Kimi** (`kimi.com`) | 🚧 | 规划中 · 超长文档解析、Kimi Researcher 与 PPT/文档导出下载 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🫧 **腾讯元宝** (`yuanbao.tencent.com`) | 🚧 | 规划中 · 微信公众号文章实时检索与中文深度综述 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| ⚡ **Grok** (`grok.com`) | 🚧 | 规划中 · X (Twitter) 实时动态与开发者信号追踪 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🌐 **千问 Qwen Chat** (`chat.qwen.ai`) | 🚧 | 规划中 · Qwen-Max/Coder、联网搜索与 Artifacts 导出 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🔎 **Perplexity** (`perplexity.ai`) | 🚧 | 规划中 · 多源学术论文与网页引用检索 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🫛 **豆包 Doubao** (`doubao.com`) | 🚧 | 规划中 · 中文写作、文档分析与生图产出下载 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🕹️ **Manus / Genspark / 扣子空间 / AutoGLM** | 🚧 | 规划中 · 长周期自主网页智能体与异步产物本地交接 *（欢迎 PR）* | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |

> **安全红线说明**：全部 4 个内置适配器（Gemini、ChatGPT、DeepSeek、Claude）均严格遵守 Safe/Turbo 频率账本、单通道互斥锁与零绕过登录/验证码原则；遇到登录或人机验证挑战时一律暂停并交由人工接管。

---

## 🌐 支持的浏览器驱动

| 浏览器驱动 | 状态 | 能力说明 | 实现代码 |
| :--- | :---: | :--- | :--- |
| 🧭 **Ego Lite** *（默认推荐）* | ✅ | 零焦点抢占、原生隔离 `taskSpace`、内置人工接管 `handOff()`、`<=350ms` 自动探测 | [`src/drivers/ego-driver.mjs`](./src/drivers/ego-driver.mjs) |
| 🧩 **Chrome / Edge / Brave (CDP)** | ✅ | 零依赖 Node 22 原生 WebSocket CDP (`127.0.0.1:9222`)、`Target.createTarget` 隔离新标签页、本机静默上传 | [`src/drivers/cdp-driver.mjs`](./src/drivers/cdp-driver.mjs) |
| 🌈 **Arc** | 🚧 | 规划中 · 独立 Profile CDP 发现与工作区安全标签页生命周期 | [`src/drivers/types.mjs`](./src/drivers/types.mjs) |
| 🔐 **SSH 回环 CDP 隧道** | 🚧 | 规划中 · `ssh -L 9222:127.0.0.1:9222` 远端桌面浏览器桥接 | [`src/drivers/types.mjs`](./src/drivers/types.mjs) |

---

## 🔌 支持的宿主与集成方式

| 宿主 / 接口 | 状态 | 说明 | 入口 / 文档 |
| :--- | :---: | :--- | :--- |
| ⌨️ **CLI** (`web-ai-subagent` / `web-ai-research`) | ✅ | 同步/异步执行、NDJSON 与纯文本流式输出、三端并行对比、会话管理、安全与适配器校验命令 | [`bin/cli.mjs`](./bin/cli.mjs) |
| 🔗 **MCP Server & MCP App** (`web-ai-subagent-mcp`) | ✅ | 纯净 JSON-RPC 2.0 stdio 服务（`web_ai_dispatch`、`web_ai_status`、`web_ai_sessions`、`web_ai_safety`）及 SEP-1865 交互卡片 | [`bin/mcp.mjs`](./bin/mcp.mjs) |
| 🧩 **Agent Skill** (`SKILL.md`) | ✅ | 符合 Agent Skills 标准，可即装即用于 Antigravity、Codex、Claude Code、Cursor、OpenCode | [`SKILL.md`](./SKILL.md) |
| 🖥️ **本地流式工作台** (`:3858`) | ✅ | Linear/Raycast 极简三栏界面：SSE 实时流、三端并行、会话目录续聊、产出下载交接、狂暴模式倒计时弹窗 | [`src/web-server.mjs`](./src/web-server.mjs) |
| 🪪 **可嵌入 SSE 卡片** (`/embed/card`) | ✅ | 带作用域 Token 的实时进度与 DevSpace 遥测内嵌卡片 | [`src/embed-card.html`](./src/embed-card.html) |
| 📐 **ChatAgent 适配器协议 v1** | ✅ | 标准化 `defineAdapter` 契约、开箱模板、`WEB_AI_ADAPTERS_DIR` 外部加载与 CLI 校验器 | [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md) |
| 🔧 **双向本地技能与工具桥接** | ✅ | 默认关闭（`--tools none`）、宿主仲裁多跳 `web-ai-tool-call/v1`、双阶段敏感信息防火墙与 `WAITING_HUMAN` 人工审批门禁 | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |

---

## 🛡️ 安全模式与 6 条不可突破的硬护栏

| 模式 | 提交冷却 | 每小时 / 每日限额 | 无头浏览器 (Headless) | 激活与自动恢复 |
| :--- | :---: | :---: | :---: | :--- |
| 🛡️ **安全模式 Safe** *（默认）* | `30–45s` 随机抖动 | `12 次/小时` · `50 次/24小时` | ❌ 禁止（退出码 `2`） | 默认开启 |
| ⚡ **狂暴模式 Turbo** *（显式解锁）* | `0s` | `60 次/小时` · `250 次/24小时` *（硬上限）* | ✅ 允许（`--headless`） | 必须传 `--accept-risk`，**30 分钟后自动切回安全模式** |

**即使在狂暴模式下也绝不放松的 6 条硬护栏：**
1. **绝不绕过登录、验证码、Cloudflare Turnstile 或 429 限流墙** —— 立即触发 `handOff()`、截屏保存、打开单通道熔断器并提醒人工处理。
2. **单通道原子互斥锁**（`O_CREAT | O_EXCL` + 5 秒心跳）—— 同平台严格串行，Gemini / ChatGPT / DeepSeek 跨平台可真正并行。
3. **`realpathSync` 路径沙箱与敏感凭据黑名单** —— 永久拦截 `~/.ssh`、`~/.aws`、`~/.gnupg`、`.env*`、`~/Library`、`/etc` 及内部状态文件。
4. **绝不自动点击权限/授权确认按钮** —— 遇到确认卡片按 `--on-approval park|abort` 停泊等人工确认或干净中止。
5. **`:3858` 严格仅监听 `127.0.0.1` 与全链路 CSRF 防护** —— 所有写操作校验 `Host`、`Origin`、`HttpOnly SameSite=Strict` Cookie 与 `X-Workbench-Token`。
6. **跨模式统一原子账本 & MCP `stdout` 纯净零污染** —— 狂暴模式切回安全模式立即按同一 `rate-ledger.json` 生效限额；MCP `stdout` 严格只输出合法 JSON-RPC 2.0。

> **个人自动化诚实声明**：`web-ai-subagent` 仅面向**个人本机浏览器自动化**，用于在你自己的电脑上调用你本人已登录的网页订阅。本项目**不是**商业 API 代理、账号共享中转或反爬虫绕过工具；请始终遵守各平台服务条款。

---

## ⚡ 快速开始

### 1. 安装（需 Node.js `>= 22.0.0`，零运行时依赖）

```bash
npm install -g web-ai-subagent
web-ai-subagent --version
web-ai-subagent doctor --json
```

### 2. 选择浏览器驱动

- **Ego Lite（默认推荐）**：在 Ego Lite 中登录 Gemini、ChatGPT 或 DeepSeek，`--driver auto` 会在 `<=350ms` 内自动识别。
- **Chrome / Edge / Brave CDP**：以独立数据目录在回环端口启动有头浏览器：
  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --remote-debugging-port=9222 \
    --user-data-dir="$HOME/.local/share/web-ai-subagent-chrome"
  ```

### 3. 运行你的第一个网页子代理

```bash
# DeepSeek：开启深度思考 + 智能搜索 + 静默上传文件
web-ai-subagent run \
  --provider deepseek \
  --thinking on \
  --search \
  --file ./spec.md \
  --stream-text \
  --prompt "总结这份架构文档的核心权衡点。"

# Gemini：任务模式 + 思考等级 + 本机桥接检测 + 多文件静默上传
web-ai-subagent run \
  --provider gemini \
  --task \
  --model hydrogen \
  --thinking low \
  --local-bridge auto \
  --file ./spec.md \
  --file ./diagram.png \
  --stream \
  --prompt "综合分析两个附件并指出潜在风险。"
```

---

## 🔧 双向白名单本地技能与工具桥接（`--tools`）

默认关闭（`--tools none`），按需开启后可让网页版 Gemini、ChatGPT 与 DeepSeek 在**宿主绝对控制**下多跳读取受限 `--workspace` 目录、已显式放行的本地 Skill（`--allow-skill`）以及探测就绪的白名单 CLI 桥接器；全程经过**双阶段敏感信息防火墙**，且所有非只读操作强制走**即刻释放浏览器与互斥锁的 `WAITING_HUMAN` 审批门禁**：

| 本地工具 / 桥接器 | 风险等级 | 状态 | 安全保障 | 文档 |
| :--- | :---: | :---: | :--- | :--- |
| 📂 **`fs_list` / `fs_read` / `fs_grep`** | `read` | ✅ | `realpathSync` 工作区围栏（硬拒绝 `/` 与 `$HOME`）、预读凭据黑名单（`.env*`/`.ssh/`/`*.pem`）、FIFO/二进制拦截、读后敏感脱敏与 `16 KiB` 上限 | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| ✍️ **`fs_write` / `fs_patch` + Git 审计** | `write` | ✅ | 纯后端原子写改（仅 `--tools write` 开启，绝不在 `readonly`/`none` 暴露）；挂起前生成 Unified Diff、`__NEW_FILE__` 与 SHA-256 TOCTOU 防护及 `workspace_changes` Git 变更审计 | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🧩 **`skill_list` / `skill_read`** | `read` | ✅ | 默认零暴露；仅允许读取 `--allow-skill` 白名单内的 `SKILL.md` 与 `references/**` 并经脱敏器清洗 | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 📄 **`skill_markitdown` / `skill_aihot`** | `read` | ✅ | 仅在宿主机实测探测可用时才暴露的内置只读预设；`shell: false`、最小清洗环境变量、禁止 URL | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| ⚙️ **自定义 `tool-bridge.json`** | `read` \| `write` \| `exec` | ✅ | 仅从 `--tool-config` 或 `~/.config/web-ai-subagent/tool-bridge.json` 加载（绝不从 `--workspace` 自动加载）；支持 `outputFiles`、`timeoutMs`（最高 `600s`）与 `verifyPresets`；缺省风险级别为 `exec` | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🔁 **受控闭环校验（`--verify-*` / `loop`）** | 宿主受控执行 | ✅ | 运行宿主白名单 QA 脚本/预设（`shell: false`、脱敏后 `<untrusted_data_...>` 隔离包裹），每轮自动附加 `--verify-file` 质检产物，基于退出码与正则严格 fail-closed 判定（`1..5` 轮） | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |
| 🛑 **`WAITING_HUMAN` 人工审批门禁** | `write` \| `exec` | ✅ | 即使在狂暴模式下也绝不自动执行；立即释放标签页与互斥锁（0 秒占锁）；原子 CAS `--yes`/`--no`/`--abort` 并复核 TOCTOU 文件哈希 | [`docs/TOOL-BRIDGE.md`](./docs/TOOL-BRIDGE.md) |

```bash
# 查看当前启用的内置与探测就绪工具
web-ai-subagent tools list --tools readonly --workspace ./my-repo --json

# 开启热标签页多跳只读工作区检索
web-ai-subagent run \
  --provider deepseek \
  --tools readonly \
  --workspace ./my-repo \
  --max-tool-hops 4 \
  --stream-text \
  --prompt "检查 package.json 和 src/index.mjs 并说明模块导出结构。"

# 开启受控读写（挂起前输出 Unified Diff + WAITING_HUMAN 审批 + Git 变更审计）
web-ai-subagent run \
  --provider deepseek \
  --tools write \
  --workspace ./my-repo \
  --max-tool-hops 4 \
  --stream-text \
  --prompt "检查 src/index.mjs 并提议一个干净的补丁。"

# 审批、拒绝或中止 WAITING_HUMAN 挂起的写操作/工具调用（含 Unified Diff 与 TOCTOU 复核）
web-ai-subagent approve <jobId> <callId> --yes|--no|--abort

# Gemini Plus：Canvas / 制作图片自动下载 + @关联应用
web-ai-subagent run --provider gemini-plus --gemini-tool image --prompt "绘制极简系统架构图" --json
web-ai-subagent run --provider gemini-plus --gemini-app drive,docs,notebook --gemini-tool canvas --prompt "基于 Drive 文档起草 Q4 方案" --json

# 受控闭环校验（宿主跑本地质检脚本 + 自动回传质检图/日志并按轮次续聊验收）
web-ai-subagent run \
  --provider gemini --model neon \
  --verify-script ./scripts/qa.sh \
  --verify-file ./qa/contact_sheet.jpg \
  --verify-max-rounds 3 \
  --stream-text \
  --prompt "检查渲染结果并指出需要修改的问题。"
web-ai-subagent loop --provider deepseek --verify-preset ui-qa --prompt "核验最新构建结果。" --json
```

---

## 🔥 三端并行对比（Gemini + ChatGPT + DeepSeek）

一键并发调度三大平台（每个平台独立互斥锁互不阻塞），输出汇总结果与合并 API 节省估算：

```bash
# 三端全量并行
web-ai-subagent compare --all --search --prompt "对比 Node 22 原生 WebSocket 与 ws 库" --json

# 任选子集并行
web-ai-subagent compare --providers gemini,deepseek --thinking on --prompt "评审重试队列设计" --json
```

---

## 🔁 多轮会话续聊与确定性自动路由

所有会话以原子方式索引在 `<stateDir>/sessions.json`，使用零 LLM 的确定性算法生成标题、摘要与中英文关键词。续聊发送前会自动记录 `baseline_turns`，确保只流式提取最新一轮回答。

```bash
# 按主题键创建/续聊会话
web-ai-subagent run --provider deepseek --topic queue-v3 --prompt "设计我们的重试队列" --json

# 续接该平台最近一次会话，或按 session_id / URL / job_id 精确续聊
web-ai-subagent run --provider deepseek --continue-last --prompt "补充边界异常场景" --json
web-ai-subagent run --provider gemini --session <session_id|url|job_id> --prompt "继续追问" --json

# 确定性摘要自动路由（CJK 二元组 + 英文词重叠 >= 0.35，零额外 LLM 开销）
web-ai-subagent run --provider deepseek --route auto --prompt "给重试队列加上死信队列策略" --json

# 查看或清理本地会话目录
web-ai-subagent sessions list --provider deepseek --json
web-ai-subagent sessions show <ref> --json
web-ai-subagent sessions delete <ref> --json
```

---

## 📦 产出文件自动下载与本地路径交接

模型在新一轮回复中生成的下载文件（如 ChatGPT Code Interpreter 产出的 CSV/PDF/ZIP 或高分辨率生成图片 `>= 256×256`）会自动安全落盘至 `<stateDir>/jobs/<jobId>/downloads/`，执行 `realpathSync` 越界防护、`0o644` 不可执行权限与 SHA-256 校验，并将绝对路径直接交接给上层 Agent：

```bash
# 默认自动开启（如需关闭传 --no-download-artifacts）
web-ai-subagent run --provider chatgpt \
  --prompt "请用 Python 生成 demo.csv 并提供下载链接。" --json
# -> result.downloaded_files: [{ filename, path, size_bytes, sha256, kind, mime }]
```

---

## 📊 DevSpace 遥测与等效 API 节省估算

每次运行严格区分**精确物理指标**（字符数、字节数、TTFT、流式速率）、**Token 估算**（`cjk_200k_hybrid_v2`）与**等效公开 API 费用节省**（`cost_saved_est` / `saved_usd_est`）：

| 参考定价档位 | 输入 / 1M tok | 输出 / 1M tok | 适用说明 |
| :--- | ---: | ---: | :--- |
| `gemini-4-hydrogen` | `$0.50` | `$3.00` | Gemini Hydrogen 及未知/自动 Gemini 的保守默认档 |
| `gemini-4-neon` | `$2.00` | `$12.00` | Gemini 4 Neon |
| `gemini-4-carbon` | `$2.50` | `$15.00` | Gemini 4 Carbon |
| `chatgpt` | `$8.00` | `$40.00` | ChatGPT（参考 `gpt-6.2-astra`） |
| `deepseek-r1` | `$0.55` | `$2.19` | DeepSeek Reasoner（深度思考 / R1） |
| `deepseek-v3` | `$0.28` | `$1.10` | DeepSeek V3（标准对话） |

可通过环境变量 `WAR_PRICING_OVERRIDES_JSON` 自定义单价，或通过 `web-ai-subagent stats --json` 与本地 `:3858` 工作台（`web-ai-subagent ui --port 3858`）实时查看今日与累计节省。

---

## 🛠️ 15 分钟接入一个新的 ChatAgent 适配器

想为 **Kimi**、**腾讯元宝**、**Grok**、**千问**、**Perplexity** 或 **豆包** 贡献适配器？使用 **ChatAgent Adapter Protocol v1**：

```bash
# 1. 复制带完整注释的模板
cp src/adapters/template.mjs ./my-agent.mjs

# 2. 按实测 DOM 填写 Tier 1 / Tier 2 选择器并使用 defineAdapter(...)
# 3. 用内置校验器检查协议合规性（退出码 0 通过，退出码 2 返回详细错误列表）
web-ai-subagent adapters validate ./my-agent.mjs --json

# 4. 无需修改源码即可通过环境变量外部加载测试
WEB_AI_ADAPTERS_DIR=./my-adapters web-ai-subagent adapters list --json
```

完整规范见 [`docs/ADAPTER-PROTOCOL.md`](./docs/ADAPTER-PROTOCOL.md)，贡献指南见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

---

## 🔌 MCP Server 配置

```json
{
  "mcpServers": {
    "web-ai-subagent": {
      "command": "web-ai-subagent-mcp"
    }
  }
}
```

## 开源协议

[MIT](./LICENSE) © 2026 Harzva & Contributors
