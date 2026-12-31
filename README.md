# Q

**Q** 是一个基于 **Node.js ESM + JSDoc** 的轻量级编码 Agent 工作台，架构与交互灵感参考 [pi-mono](https://github.com/badlogic/pi-mono) 官方 `pi-web` 单侧栏极简工作台。采用严格 3 层架构，零构建步骤，运行依赖 `playwright-core` 与 `@laihoe/demoparser2`（桌面端另含 `electron-updater`），默认使用 Node 内置 **SQLite**（`.agent-data/q.db`）持久化会话树（也支持切换为本地 `.agent-sessions/` JSONL 文件）——零外部数据库依赖，开箱即用。

> 深入架构原理与 Mermaid 时序图请阅读 [DESIGN.md](DESIGN.md)；仓库级 Agent 指令示例见 [AGENTS.md](AGENTS.md)。

---

## 最新能力亮点（`v1.0.11+`）

当前版本为 **`1.0.11`**，现已完整内置以下能力：

- **原生多厂商协议 & 本地模型发现**：除 OpenAI `/v1/chat/completions` 与 `/v1/responses` 外，原生支持 **Anthropic Messages API**（自动在系统提示词、工具表与历史轮次注入 `cache_control: { type: "ephemeral" }` 缓存断点）与 **Gemini Native API**（`streamGenerateContent?alt=sse` + `cachedContentTokenCount`），并内置 `GET /api/models/discover` 自动发现本机 Ollama / LM Studio 模型。
- **多 Agent 并行编排 + Worktree 隔离 + Best-of-N 方案对比 + 角色模型路由**：
  - `spawn_subagent` 支持并行只读调研与 `isolateWorktree: true` 自动创建 Git Worktree 沙箱并行改造（主工作区零污染），并开放 `/api/subagents/:id/abort` 单子 Agent 中止控制。
  - **Best-of-N 多路并行方案对比**：内置 `src/runtime/best-of-n.js`、`/api/best-of-n*` 与 `Ctrl+K` →「Best-of-N 多路并行方案对比」多列 Diff 视图，可同时在 2–4 个独立 Worktree 中以不同模型/策略并行求解，并排对比 Diff 后一键合入优胜方案并自动清理其余分支。
  - **可视化多角色模型路由**：设置页「运行与策略」内置可视化下拉选择器，分别为 `Research`（只读探索）、`Worker`（隔离编码）、`Utility`（标题/压缩）绑定独立模型 Profile；同时 `src/runtime/runtime.js` 已按职责模块化拆分为 `src/runtime/services/{model-service,session-service,tool-runtime}.js`。
- **会话全生命周期管理、导出与流式体验升级**：
  - 支持 `DELETE /api/sessions/:id` 永久删除、`PATCH /api/sessions/:id/meta` 置顶/归档/标签，以及 `GET /api/sessions/:id/export`（Markdown / 独立 HTML / 脱敏 Codex Rollout JSONL）。
  - 支持用户消息**内联编辑重发**与助手消息**一键重新生成**（基于 SessionTree 自动保留原分支，支持 `leafId: null` 回到根节点）。
  - 前端流式输出升级为**块级增量缓存 Markdown 渲染**，原生内置零依赖 **Mermaid SVG 流程图/时序图**、**LaTeX 数学公式**与 **HTML/SVG 沙箱预览**；静态资源支持 `ETag`/`304` 与 `br`/`gzip` 压缩。
- **混合语义长期记忆**：SQLite FTS5 全文检索 + 离线中英文字符二元组/词向量 + 可选 `/v1/embeddings` 稠密向量 RRF 混合召回。
- **基础设施升级**：
  - **多语言 LSP**：支持 TypeScript/JS、Python、Go（`gopls`）、Rust（`rust-analyzer`）与 C/C++（`clangd`）。
  - **动态扩展管理**：自动发现 `extensions/*.js`，通过 `/api/extensions*` 持久化启停。
  - **常驻流式终端 & 可选 Docker 沙箱**：`/api/terminal/sessions*` 支持常驻 Shell / 可选 `node-pty` 与 XSS 安全 ANSI 色彩渲染；支持将 `run_command` 切换至 Docker 隔离容器执行（`--cap-drop=ALL`、`--network=none`）。
  - **工作台文件直编 & CLI 全功能对齐**：右侧预览器支持直接编辑保存（带 `mtime` 冲突检测）与“引用选区到对话”；`src/cli.js` 对齐 `/mode`、`/plan`、`/model`、`/checkpoints`、`/rollback`、`/worktrees`、`/mcp`、`/memory`、`/extensions`、`/export` 与交互审批。
  - **桌面端效率增强**：Electron 客户端内置系统托盘、`Ctrl/Cmd+Shift+Q` 全局呼出快捷键与原生系统通知 IPC。
- **CS2 Demo Studio 进阶能力**：新增**浏览器端 2D Canvas 交互式战术回放器**、**AI 电竞教练复盘报告**（首杀/补枪率/热区/失误 Top 3）、**跨 Demo 赛季集锦多选与一键渲染 MP4 管线**（`POST /api/cs-demo/montage/render`，支持统一击杀卡点原创 BGM、16:9 / 9:16 竖屏输出与持久化任务队列）以及 **9:16 竖屏短视频（1080×1920）一键转换**。
- **Codex Harness 对齐 & 离线质量门禁**：`AGENTS.override.md` 32 KiB 预算裁剪、`execpolicy` 规则引擎、`apply_patch`、`update_plan`、6 段式压缩、`node scripts/eval-harness.mjs` 以及 `npm run check` 全量语法与 3 层依赖边界校验。

---

## 1. 快速开始

```powershell
cd QCode
npm.cmd install
Copy-Item .env.example .env
notepad .env
npm.cmd start
```

> 若 Windows PowerShell 执行策略未阻止 `npm.ps1`，也可以直接使用 `npm`。

在 `.env` 中填入 `OPENAI_API_KEY`（会话自动保存为本地 `.agent-sessions/*.jsonl`），然后打开 <http://localhost:3000>。

开发热重载模式：

```powershell
npm.cmd run dev
```

交互式终端 CLI 模式：

```powershell
npm.cmd run cli
```

> 网页 JavaScript 渲染（`web_fetch` 默认模式）需要本机安装 Google Chrome。如果不需要动态网页渲染，也可以将 `renderJavaScript: false` 或通过 `ENABLED_TOOL_PACKS=files,data` 关闭网页扩展包。

---

## 2. 本地 JSONL 树形会话持久化

**Q** 使用 pi v3 只追加 JSONL 树形会话模型，所有会话、分支、压缩摘要与每条回复的遥测指标（`TTFT`、`TPS`、`cacheRate`、`usage`）都直接保存在本地 `.agent-sessions/<safeId>.jsonl`：

- 无需安装或启动任何外部数据库。
- 每条记录通过 `parentId` 串联，切换分支（`branch`）或分叉新会话（`fork`）不会丢失任何历史。
- 上下文压缩（`compact`）严格在工具配对安全边界进行，绝不拆散 `assistant.toolCalls` 与 `toolResult`。
- 模型供应商返回的 Prompt Cache 统计（`prompt_tokens_details.cached_tokens`、`cache_read_input_tokens`、`cache_read_tokens`、`prompt_cache_hit_tokens`、`cached_prompt_tokens`、`cached_input_tokens`）自动计算命中率 `%` 并随回复持久化；同时支持 `prompt_cache_key` 并在 Trace 中记录 `usageKeys`。

---

## 3. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OPENAI_API_KEY` | — | OpenAI 兼容 API 密钥（必需用于真实模型调用） |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI 兼容接口地址 |
| `OPENAI_MODEL` | `gpt-4o-mini` | 默认模型名称 |
| `PORT` | `3000` | HTTP 服务端口 |
| `SESSION_DIR` | `.agent-sessions` | 本地 JSONL 会话文件目录 |
| `ENABLED_TOOL_PACKS` | `all` | 启用的扩展包：`all` 或逗号分隔（`files,web,data,cs-demo`） |
| `MAX_TOOL_ROUNDS` | `8` | 单次请求允许的最大工具调用轮次 |
| `MAX_CONTEXT_MESSAGES` | `40` | 触发按轮次安全裁剪的上下文消息阈值 |
| `KEEP_RECENT_MESSAGES` | `20` | 裁剪时保留的最近消息目标数量（不拆散工具配对） |
| `AGENT_SYSTEM_PROMPT` | 内置提示词 | 可选覆盖基础系统提示词（仍会自动附加 `AGENTS.md`） |
| `GIT_PATH` | 自动检测 | Git 可执行文件路径（Windows 常见路径自动探测） |
| `CHROME_PATH` | 自动检测 | Google Chrome 可执行文件路径 |

---

## 4. 目录结构（3 层架构）

```text
src/
  config.js                 # .env 加载与配置对象
  ai/                       # Layer 1: 统一模型接口与消息类型
    types.js                #   AgentMessage 构造器、metrics 与 normalizeUsage()
    model-client.js         #   OpenAI SSE 流式客户端 + 工具增量拼装
  core/                     # Layer 2: 纯 Agent 核心循环
    context.js              #   transformContext / convertToLlm / normalizeContextForModel / 工具配对保护
    output-truncation.js    #   Token 感知 UTF-8 安全首尾截断
    agent-loop.js           #   单一循环 + 事件流 + steering/followUp 双队列
    agent.js                #   有状态 Agent 封装（订阅、中断、排队）
  runtime/                  # Layer 3: 运行时、树形会话与扩展机制
    session-tree.js         #   pi v3 只追加树模型（分支 / fork / 压缩 / 迁移）
    session-store.js        #   JsonlSessionStore 与路径安全清洗
    prompt-loader.js        #   AGENTS.override.md / AGENTS.md / .pi/AGENTS.md 发现与 32 KiB 预算裁剪
    compactor.js            #   6 段式结构化上下文压缩交接
    exec-policy.js          #   ExecPolicy 命令规则引擎与沙箱/审批策略映射
    codex-events.js         #   Codex 事件适配与脱敏 rollout JSONL 导出
    skills.js               #   SKILL.md 自动发现与 load_skill 扩展
    extensions.js           #   ToolRegistry 与 ExtensionHost 生命周期钩子
    workbench-api.js        #   工作台文件树 / 搜索 / Git / 终端 / 统计 API
    runtime.js              #   AgentRuntime 总协调器
  cs-demo/                  # CS2 Demo 双引擎高光剪辑管线（radar / hlae / HTTP 路由）
    index.js                #   统一导出（env / list / parse / highlights / render / probe）
    http-routes.js          #   /api/cs-demo/* 路由与 HTTP 206 Range 媒体流
    radar-renderer.js       #   2D 战术雷达广播级渲染器（官方 PNG + libass 中文字幕）
    hlae-renderer.js        #   真实 CS2 + HLAE 3D 录制计划与 -insecure 沙箱
    video-pipeline.js       #   任务队列、取消、NVENC/x264 编码与 ffprobe
  tools/                    # 模块化核心工具与扩展包（共 28 个，含 load_skill 共 29 个）
    core.js                 #   read / write / edit / run_command
    pack-files.js           #   文件检索、信息、追加、Git 状态/差异
    pack-web.js             #   网页抓取/搜索、天气
    pack-data.js            #   时间、计算器、JSON、CSV、只读 SQLite
    pack-cs-demo.js         #   7 个 cs_demo_* 高光解析与渲染工具
    index.js                #   AVAILABLE_PACKS 与 createTools()
  server.js                 # HTTP/SSE 服务（createAppServer + 安全静态文件托管）
  cli.js                    # 交互式终端 REPL 与 --print 单次模式
public/                     # Q 单侧栏工作台 Web UI（对齐官方 pi-web 风格）
  index.html                #   单侧栏 + 顶部工作区栏 + 右侧 6 标签检视器 + 底部终端
  style.css                 #   CSS 清单入口（@import 6 个模块化样式文件）
  styles/                   #   tokens / shell / panels / workbench / overlays / cs-demo
  js/                       #   state / api / sidebar / markdown / chat / composer / inspector / cs-demo-studio / terminal / palette / main
desktop/                    # 独立 Electron 桌面客户端（详见 desktop/README.md）
extensions/                 # 示例扩展（safety-guard, audit-logger）
skills/                     # 示例技能（code-review, repo-tour, cs-demo-editor）
scripts/                    # cs-demo.js / smoke-check.js / bench.js / check-env.js / prepare-installer.mjs / eval-harness.mjs
test/                       # node --test 单元与集成测试
```

---

## 5. 工具与扩展包

核心工具**始终启用**；4 个扩展包通过 `ENABLED_TOOL_PACKS` 按需开关。**project 模式**支持通过 `tool_search` 元工具按需延迟加载扩展工具（可在运行时设置中开关）；**chat 模式**严格保持 9 个工具不变。运行时另自动挂载 `skills` 扩展（`load_skill`）：

| 分组 | 工具名称 | 说明 |
| --- | --- | --- |
| **Core（始终启用）** | `read`, `write`, `edit`, `apply_patch`, `run_command` | 精准读取（`offset`/`limit`、50 KB 截断提示）、写入（自动建父目录、200 KB 上限）、原子唯一匹配编辑（支持 `edits[]`）、多文件容错原子补丁（`apply_patch`，支持 `Move to` / EOF 锚点）、PowerShell/sh 命令执行（支持 `AbortSignal` 与流式输出） |
| **元工具（按模式）** | `tool_search` | 仅 **project 模式**在启用延迟加载时挂载，用于按需检索并激活扩展工具 |
| **files（6 + 2 别名）** | `list_files`, `search_files`, `append_text_file`, `get_file_info`, `git_status`, `git_diff`（含兼容别名 `read_text_file`, `write_text_file`） | 目录浏览、内容搜索（`search_files` 支持更快 ripgrep 自动发现与 `.gitignore` 感知回退搜索）、追加文本、元信息、Git 状态与差异 |
| **web（3）** | `web_fetch`, `web_search`, `get_weather` | Playwright 无头 Chrome 渲染（可设 `renderJavaScript: false`）、DuckDuckGo 搜索、`wttr.in` 天气 |
| **data（6）** | `get_current_time`, `calculator`, `read_json_file`, `write_json_file`, `read_csv_file`, `sqlite_query` | 时间、表达式计算、JSON/CSV 读写、`node:sqlite` 严格单语句只读查询（`SELECT`/`WITH`/`PRAGMA`） |
| **cs-demo（7）** | `cs_demo_env`, `cs_demo_list`, `cs_demo_analyze`, `cs_demo_highlights`, `cs_demo_render_plan`, `cs_demo_render`, `cs_demo_probe` | CS2 `.dem` 环境检测、列表、解析、高光检测、安全录制计划、双引擎渲染与 `ffprobe` 校验 |
| **Skills（自动挂载，1）** | `load_skill` | 按需加载 `skills/*/SKILL.md`（内置 `code-review`、`repo-tour`、`cs-demo-editor`） |

### 扩展自定义工具与钩子

- 使用 `createTools({ extensions: [(api) => { ... }] })` 通过 `ExtensionHost` 注册工具（`api.registerTool`）、监听生命周期钩子（`api.on('before_agent_start' | 'tool_call' | 'tool_result' | 'session_compact', fn)`）或注入系统提示词片段（`api.addPromptSection`）。示例见 [extensions/README.md](extensions/README.md)。
- 仓库根目录或上级目录的 `AGENTS.md` / `.pi/AGENTS.md` 会被自动发现并注入系统提示词（按根到叶顺序叠加）。
- `skills/*/SKILL.md` 支持按需发现与加载（见 `src/runtime/skills.js`）。

---

## 6. HTTP 与 SSE API

| 方法与路径 | 说明 | 典型响应 |
| --- | --- | --- |
| `GET /api/health` | 运行状态（模型、工作区路径、存储模式、工具数、上下文文件） | `200` 状态对象 |
| `GET /api/tools` | 当前启用的工具与扩展包 | `200 { tools, enabledPacks }` |
| `GET /api/sessions` | 会话列表 | `200 { sessions }` |
| `POST /api/sessions` | 新建会话 | `201 { sessionId }` |
| `GET /api/history?sessionId=` | 当前分支历史消息（含 `usage`/`metrics`） | `200 { history, leafId }` |
| `POST /api/reset` | 清空指定会话 | `200 { ok: true }` |
| `POST /api/chat` | 非流式对话 | `200 { answer, toolRounds, usage, metrics, sessionId, leafId }` |
| `POST /api/chat/stream` | SSE 流式对话（发送 pi 类型事件） | `text/event-stream` |
| `POST /api/chat/steer` | 运行中注入 **Steering**（跳过剩余工具立即转向） | `202 { queued: "steering", counts }` / 空闲 `409` |
| `POST /api/chat/followup` | 运行中排入 **Follow-up**（当前轮结束后自动续跑） | `202 { queued: "followUp", counts }` / 空闲 `409` |
| `POST /api/chat/abort` | 中断当前运行 | `200 { ok }` |
| `GET /api/sessions/:id/tree` | 获取完整会话树与 `leafId` | `200 { sessionId, header, leafId, entries }` |
| `POST /api/sessions/:id/branch` | 切换活动叶子节点 `{ leafId }` | `200 { sessionId, history, leafId }` |
| `POST /api/sessions/:id/fork` | 从 `{ entryId }` 分叉为新会话 | `201 { sessionId, history, leafId }` |
| `POST /api/sessions/:id/compact` | 按工具配对安全边界压缩上下文 `{ keepRecent? }` | `200 { compacted, entry, history, leafId }` |
| `GET /api/sessions/:id/stats` | 会话遥测统计与曲线数据 | `200` stats 对象 |
| `GET /api/sessions/:id/context-breakdown` | 会话上下文 Token 构成明细（检视器「上下文」标签） | `200` breakdown 对象 |
| `GET /api/sessions/:id/traces` | 获取每轮 LLM Request Trace 诊断记录（检视器「统计」标签） | `200` traces 对象 |
| `DELETE /api/sessions/:id/traces` | 清空指定会话的 LLM Request Trace 诊断记录 | `200 { ok: true }` |
| `GET /api/runtime/settings` | 读取持久化运行时设置（`maxToolRounds` 10–200、`deferredToolsEnabled`、`/v1/responses` 协议开关） | `200` settings 对象 |
| `POST /api/runtime/settings` | 更新并持久化运行时设置（`maxToolRounds` 10–200、`deferredToolsEnabled`、`/v1/responses` 协议开关） | `200` settings 对象 |
| `/api/worktrees*` | Git Worktree 隔离重构工作树管理（upcoming `v1.0.4`） | 依具体子路由而定 |
| `GET /api/workspace/tree` | 工作区文件树（路径安全限制） | `200` tree 对象 |
| `GET /api/workspace/file` | 读取工作区文本文件预览 | `200` file 对象 |
| `GET /api/workspace/search` | 工作区子串搜索 | `200` matches 对象 |
| `GET /api/workspace/git` | Git 分支与变更概览 | `200` git 对象 |
| `GET /api/workspace/git/diff` | 单文件或全量 Git Diff | `200` diff 对象 |
| `GET /api/workspace/skills` | 发现的 `SKILL.md` 列表 | `200` skills 对象 |
| `GET /api/workspace/context` | 发现的 `AGENTS.md` 上下文文件 | `200` context 对象 |
| `POST /api/terminal/exec` | 在工作区执行终端命令 | `200` exec 结果 |

`POST /api/chat/stream` 使用 `data: <JSON>\n\n` 发送以下事件：`agent_start`、`turn_start`、`message_start`、`message_update`（含 `assistantMessageEvent: { type: "text_delta", delta }`）、`message_end`、`tool_execution_start` / `update` / `end`、`turn_end`、`agent_end`、`queue_update`、`loop_warning` / `loop_detected`、`done`、`error`。

**Q** Web UI（对齐官方 `pi-web` 单侧栏极简布局）：
- 单一左侧栏集成 **Sessions / Explorer / Git / Tools / Search** 顶部图标切换，支持折叠与拖拽分栏；顶部栏展示会话标题、工作区路径与 5 个图标操作按钮。
- 底部 Composer 支持多行输入、`@file` 与 `/` 补全、流式 **Steer / Follow-up / Stop**、左下角向上弹出模型选择器、右下角上下文占用百分比进度条（`%/128k`）；触发重复调用或错误死循环检测（`loop_warning` / `loop_detected`）后提供一键 **「继续执行」** 按钮。
- 每条回复下方展示 `TTFT`、`TPS`、供应商缓存命中率 `%`、Token 数、耗时与工具轮次。
- 右侧多标签检视器集成代码预览、彩色 Git Diff、会话树分支/分叉、**「统计」**标签遥测曲线与每轮 LLM Request Trace 诊断、**「上下文」**标签 Token 构成明细及技能预览；底部支持可折叠终端抽屉与 `Ctrl+K` 命令面板。

---

## 7. 终端 CLI 用法

```powershell
# 启动交互式 REPL
npm.cmd run cli

# 指定会话与工具包
node src/cli.js --session my-session --packs files,data

# 单次非交互执行（也支持 -p 简写；-h/--help 查看完整帮助）
node src/cli.js --print "列出当前目录的 src/ 文件结构"
```

REPL 内置斜杠命令：

| 命令 | 说明 |
| --- | --- |
| `/help` | 查看帮助 |
| `/new` | 新建会话 |
| `/sessions` | 列出历史会话 |
| `/tree` | 打印当前会话树 |
| `/branch <entryId>` | 切换活动分支叶子节点 |
| `/fork <entryId>` | 从指定节点分叉新会话 |
| `/compact` | 压缩当前分支上下文 |
| `/tools` | 查看已启用工具 |
| `/status` | 查看运行时状态 |
| `/exit` | 退出 CLI |

按一次 `Ctrl+C`（`SIGINT`）会中断当前运行；空闲时再按一次或输入 `/exit` 安全退出。

---

## 8. CS2 Demo 高光剪辑 Agent

**Q** 内置端到端 **CS2 `.dem` 高光解析与视频剪辑管线**（`src/cs-demo/`），既可通过对话中的 Agent（`cs_demo_*` 工具 + `skills/cs-demo-editor/SKILL.md`）调用，也可在右侧检视器 **Demo** 标签页或独立 CLI 直接使用。

### Demo 文件来源

- 将 `.dem` 文件放入项目根目录的 `demos/`。
- 同时自动发现本机 Steam 的 `game/csgo/replays/*.dem`（只读扫描，去重后按最新排序）。
- **提示**：HLTV 等第三方站点有反爬/人机验证保护，不提供自动抓取；请从自己的 CS2/Steam、5E、完美世界或 FACEIT 下载 `.dem` 后使用。

### 双渲染引擎

| 引擎 | `engine` | 特点 |
| --- | --- | --- |
| **2D 战术雷达（默认推荐）** | `radar` | 无需启动 CS2，无头极速渲染广播级雷达回放：官方雷达 PNG、动态 `LIVE KILLFEED` 进度（`shown / roundTotal`）、大写武器名高光卡片、`libass` 中文字幕与 `h264_nvenc`/`libx264` 编码 |
| **真实 CS2 + HLAE 3D** | `hlae` | 生成并驱动 HLAE + CS2 3D 录制计划（`mirv_cmd` XML + 隔离 `.cfg`），**强制附加 `-insecure` 与独立 `USRLOCALCSGO` 沙箱**，防止误触 VAC |

### CS Demo Studio（Web UI）

- 点击右侧检视器 **`Demo`** 标签页、在输入框执行 `/demo`，或通过 `Ctrl+K` 搜索「打开 CS2 Demo 高光剪辑」即可按需挂载。
- 内置任务队列、进度轮询、取消按钮以及基于 **HTTP `206 Partial Content`** Range 流的 `<video>` 播放器，可直接在界面回看 `renders/` 成片与缩略图。

### 独立 CLI 用法

```powershell
npm.cmd run cs-demo -- env
npm.cmd run cs-demo -- list
npm.cmd run cs-demo -- analyze demos/match.dem
npm.cmd run cs-demo -- highlights demos/match.dem --player <player> --min-kills 3
npm.cmd run cs-demo -- plan demos/match.dem --engine hlae --player <player>
npm.cmd run cs-demo -- render demos/match.dem --engine radar --player <player> --out highlight.mp4
npm.cmd run cs-demo -- probe renders/highlight.mp4
```

### `/api/cs-demo/*` 接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/cs-demo/env` | 检测 FFmpeg/ffprobe、NVENC/x264、CS2、HLAE、`demoparser2` 与 `cs2Running` |
| `GET /api/cs-demo/demos` | 列出 `demos/` 与 Steam `replays/` 中可用的 `.dem` 文件 |
| `POST /api/cs-demo/analyze` | 解析比赛头部、战绩、计分板与回合摘要（带 LRU/TTL 缓存） |
| `POST /api/cs-demo/highlights` | 按选手/击杀数/残局类型筛选高光片段与分镜 |
| `POST /api/cs-demo/plan` | 干运行生成分镜与 HLAE `-insecure` 安全录制计划 |
| `POST /api/cs-demo/render` | 提交异步渲染任务（`202 { job }`） |
| `GET /api/cs-demo/jobs` / `GET /api/cs-demo/jobs/:id` | 查询任务队列与单任务进度 |
| `POST /api/cs-demo/jobs/:id/cancel` | 取消运行中的渲染任务 |
| `GET /api/cs-demo/outputs` | 列出 `renders/` 成片、缩略图与分镜 JSON |
| `GET\|HEAD /api/cs-demo/media/:file` | HTTP `206` Range 流式播放（严格限制在 `renders/` 内） |

---

## 9. 桌面客户端（Electron）

仓库内置独立的 Electron 桌面客户端 **Q Desktop**（`desktop/`，`electron@^45.8.2`），通过系统 `node` 子进程在随机空闲端口启动后端（完整支持 Node v26 `node:sqlite`、零端口冲突、退出自动回收进程树），并在 `/api/health` 就绪前显示启动器界面。

```powershell
cd desktop
npm.cmd install
npm.cmd start
```

或直接双击根目录的 [start-desktop.bat](start-desktop.bat)。支持无头自检：`npm.cmd run smoke-test`。完整说明（工作区切换、IPC 安全边界、`electron-builder` 打包）见 [desktop/README.md](desktop/README.md)。

### 应用内更新（Public GitHub Releases）

当前版本为 **`1.0.11`**。桌面端通过 `desktop/updater.cjs` 与 `electron-updater` 接入 **Public** GitHub 仓库 <https://github.com/ty1dcz/QCode>（`private: false`，仅安装后的桌面版启用检查、下载与覆盖安装），**终端用户无需配置 GitHub PAT 即可直接检查、下载与更新**。

#### 自动化发布（GitHub Actions）

仓库已内置 [.github/workflows/release.yml](.github/workflows/release.yml)（`windows-latest` + Node.js 24）：

- **触发方式**：推送与 `desktop/package.json` 版本号一致的 `v*` 标签（例如 `v1.0.3`、`v1.0.4`），或在 GitHub Actions 页面手动触发 `workflow_dispatch`（可选填写 `tag` 输入项）。
- **自动校验与发布**：验证标签与 `desktop/package.json` 的 `version` 一致，执行 `npm run build:installer`（含白名单暂存与隐私审计），校验并自动创建正式 Release，上传以下 3 个产物：
  - `Q-Setup-<v>-x64.exe`
  - `Q-Setup-<v>-x64.exe.blockmap`
  - `latest.yml`

#### 手动本地打包与自建源配置

1. **本地构建安装包与更新清单**（仓库根目录执行；先经 `scripts/prepare-installer.mjs` 按白名单暂存，再以 `--publish never` 打包至 `desktop/dist/`）：
   ```powershell
   npm.cmd run build:installer
   ```
2. **手动发布 Release（如需离线打包）**：在仓库新建与 `desktop/package.json` 对应的标签（如 `v1.0.3`），将上述 **3 个文件全部作为 Release 附件上传**并发布为正式（非草稿）Release。
3. **客户端可选配置**：Public 仓库默认**免 Token** 更新；仅当切换为私有仓库 fork 或 Generic HTTPS 更新源时，才需在 **设置 → 软件更新** 填入具备 `Contents: Read` 权限的 Fine-grained 只读 GitHub PAT（或设置 `GH_TOKEN` / `GITHUB_TOKEN` 环境变量）或填写提供 `latest.yml` 的 HTTPS 地址。
4. **凭据安全**：保存的 Token 经 **Windows DPAPI**（Electron 45 异步 `safeStorage`）加密写入本地 `.agent-data/updater-token.dpapi`，并自动封装密封 `Q_MASTER_KEY`，绝不会写入仓库或打入安装包。跨平台打包与 Windows Authenticode 代码签名指南见 [desktop/README.md](desktop/README.md)。

---

## 10. 测试与验证

测试套件基于 Node 内置 `node:test` 与确定性 Mock 模型，**无需 API Key，也无任何外部数据库依赖**：

```powershell
# 运行语法与严格 3 层依赖边界校验
npm.cmd run check

# 运行全部单元测试与集成测试
npm.cmd test

# 运行端到端自检（临时端口 + 临时 JSONL 目录 + 路径穿越安全检查）
npm.cmd run smoke

# 运行离线评测脚本
node scripts/eval-harness.mjs
```

仓库 CI 工作流 [.github/workflows/ci.yml](.github/workflows/ci.yml) 在 `windows-latest` + Node.js 24 上执行 `npm test`、`npm run smoke` 与 `desktop/*.cjs` 语法校验。
