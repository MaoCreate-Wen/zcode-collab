# zcode-collab

> ZCode × 任意 MCP Lead（Codex / ChatGPT / Claude / 自研客户端）的**双向**协作桥。
> 参考 [FuJackGao/dsh-collab](https://github.com/FuJackGao/dsh-collab) 的「Lead 派发 → 执行端写码 → 独立审查 → 回传」拓扑，把执行端从 DeepSeek Harness 换成 **ZCode**，并把两端能力全部打通（A 端 24 个 MCP 工具 + B 端 12 个 MCP 工具 + 5 个钩子 + skill/command/agent + ZCode Protocol 双向 RPC）。

```
┌────────────────────────── A 端（Lead）───────────────────────────┐
│ Codex / ChatGPT / Claude / 任意 MCP 客户端                        │
│  · MCP stdio：node mcp/zcode-mcp.mjs                             │
│  · MCP Streamable HTTP：node mcp/zcode-mcp.mjs --http 127.0.0.1:4800 │
│  · CLI：lead-plugin/scripts/{task,review,session}.mjs            │
│  · skill：lead-plugin/skills/zcode-collab/SKILL.md               │
└───────────────┬──────────────────────────────────────────────────┘
                │ HTTP + SSE  http://127.0.0.1:3081/api/zcode-bridge/*
┌───────────────▼─────────────── B 端（ZCode）─────────────────────┐
│ gateway/zcode-bridge.mjs（零依赖 Node 守护进程）                  │
│   ├─ worker.mjs      zcode -p --json --cwd --resume --mode ...   │
│   ├─ zcode-driver.mjs ZCode Protocol app-server 双向 JSONL RPC    │
│   ├─ zcode-mcp.mjs    复用 ZCode 配置里的 MCP 服务器              │
│   ├─ fs-ops.mjs / exec.mjs  共享工作区读写 + 有界命令             │
│   └─ store.mjs       任务 / 事件 / peer / inbox / ask 落盘         │
│                                                                  │
│ zcode-plugin/（安装进 ZCode 的本地插件）                           │
│   ├─ mcp/bridge-server.mjs  B 端 12 个工具 zcode_bridge_*         │
│   ├─ hooks/hooks.json       5 个生命周期钩子 → POST /events       │
│   ├─ skills/zcode-collab    B 端协作协议                          │
│   ├─ commands/zcode-collab  /zcode-collab 斜杠命令                │
│   └─ agents/zcode-bridge    B 端执行子 agent                      │
└──────────────────────────────────────────────────────────────────┘
```

## 目录结构

```
zcode-collab/
├── gateway/
│   ├── zcode-bridge.mjs     HTTP+SSE 网关（入口，bin: zcode-bridge）
│   ├── worker.mjs           任务执行：zcode -p --json（lane 串行/并行、超时、取消、git commit）
│   ├── zcode-driver.mjs     ZCode Protocol app-server 双向驱动（会话/技能/MCP/交互回调）
│   ├── zcode-mcp.mjs        直接调用 ZCode 配置里的 MCP 服务器（stdio + http）
│   ├── fs-ops.mjs           共享工作区 read/write/list/grep（越界保护）
│   ├── exec.mjs             有界命令执行（超时/截断/进程树清理）
│   ├── store.mjs            tasks/events/peers/inbox/asks 落盘
│   └── config.mjs           路径与环境解析（ZCODE_CJS 自动探测）
├── mcp/
│   └── zcode-mcp.mjs        A 端 MCP 服务器（24 工具，stdio + Streamable HTTP）
├── zcode-plugin/            安装进 ZCode 的插件（B 端）
│   ├── .zcode-plugin/plugin.json
│   ├── mcp/bridge-server.mjs
│   ├── hooks/hooks.json + bridge-hook.mjs
│   ├── skills/zcode-collab/SKILL.md
│   ├── commands/zcode-collab.md
│   └── agents/zcode-bridge.md
├── lead-plugin/             A 端（Codex/Claude）skill + CLI 脚本
│   ├── skills/zcode-collab/SKILL.md
│   └── scripts/{task,review,session}.mjs
├── scripts/
│   ├── install-zcode-plugin.mjs   生成 marketplace + validate/add/install/enable
│   └── smoke-test.mjs             20 项端到端冒烟
└── docs/{ARCHITECTURE,PROTOCOL,CAPABILITIES}.md
```

## 双端能力矩阵

### A 端 → B 端（Lead 可用的 24 个 MCP 工具）

| # | 工具 | 能力 | 网关端点 |
|---|---|---|---|
| 1 | `zcode_task` | 下发任务（cwd / lane / mode / resume / attach / target / workflowMode / commit / timeout / wait；`freshSession` / `noDigest` / `refreshDigest`；`parentTaskId` / `agent` / `maxDepth` / `tokenBudget` / `idempotencyKey` / `resultJson`） | `POST /tasks` |
| 2 | `zcode_task_status` | 任务详情（状态、sessionId、response、usage、error、commit） | `GET /tasks/:id` |
| 3 | `zcode_task_list` | 任务列表（按 status / lane 过滤） | `GET /tasks` |
| 4 | `zcode_task_cancel` | 取消排队/运行中任务（默认级联取消子任务） | `POST /tasks/:id/cancel` |
| 5 | `zcode_review` | 独立审查子任务（不同会话、真跑构建/测试、结构化报告） | `POST /review` |
| 6 | `zcode_read_file` | 共享工作区读（行分页 + sha256 + 总行数） | `GET /fs/read` |
| 7 | `zcode_write_file` | 共享工作区写（overwrite/append/create + dryRun） | `POST /fs/write` |
| 8 | `zcode_exec` | 有界命令执行（timeout / maxBytes / 进程树清理） | `POST /exec` |
| 9 | `zcode_session` | 会话 list / read / resume / fork / compact / close / setModel / setMode / setThoughtLevel / goal / send | `GET /sessions`、`POST /sessions/:id/act` |
| 10 | `zcode_skill` | 列出 / 调用 ZCode skill 与斜杠命令 | `GET /skills`、`POST /skills/invoke` |
| 11 | `zcode_mcp` | 列出 / 查看工具 / 调用 ZCode 配置里的 MCP 服务器 | `GET /mcp`、`GET /mcp/tools`、`POST /mcp/call` |
| 12 | `zcode_ask` | 处理 B 端阻塞提问：list / status / answer | `GET /asks`、`GET /asks/:id`、`POST /asks/:id/answer` |
| 13 | `zcode_events` | 事件回放 + 长轮询等待新事件 | `GET /events`（+ `GET /stream` SSE） |
| 14 | `zcode_peer` | A 端 peer 能力：register / list / poll / respond / call | `POST /peers/register`、`GET /peers`、`GET /peers/pending`、`POST /peers/result`、`POST /peers/call` |
| 15 | `zcode_inbox` | A→B 消息投递：send / list（drain） | `POST /inbox`、`GET /inbox` |
| 16 | `zcode_status` | 网关健康 + 能力探测 | `GET /status` |
| 17 | `zcode_wait` | 事件驱动等待：新事件 / ask / peer 调用 / 终态立即返回（≤30s/次） | `GET /tasks/:id/wait` |
| 18 | `zcode_task_extend` | 延长任务硬超时（deadline；活动中的任务会自动延长，也可手动） | `POST /tasks/:id/extend` |
| 19 | `zcode_task_steer` | 向运行中任务投递追加指令（进 inbox） | `POST /tasks/:id/steer` |
| 20 | `zcode_task_batch` | 批量扇出（tasks[] → taskIds），之后 `zcode_wait {taskIds, mode}` 聚合等待 | `POST /tasks`（循环） |
| 21 | `zcode_task_tree` | 任务树（父子/状态/agent/sessionId/usage/children） | `GET /tasks/tree/:id` |
| 22 | `zcode_agent` | 列出可用 agent 角色（builtin + 插件 agents/*.md） | `GET /agents` |
| 23 | `zcode_subagent` | 查看任务会话下的原生 subagent 子会话 | `GET /tasks/:id/subagents` |
| 24 | `zcode_gateway` | 网关进程管理（主动拉起）：status / start / stop / restart；其它工具在网关掉线时也会自动拉起并重试 | 客户端直连 / `POST /gateway/stop` |

### B 端 → A 端（ZCode 会话内 12 个 MCP 工具 + 5 个钩子）

| 类型 | 名称 | 能力 |
|---|---|---|
| 工具 | `zcode_bridge_notify` | 推送进度/中间结果/完成信号到 A 端事件流 |
| 工具 | `zcode_bridge_ask` | 阻塞式提问（选项或自由文本），等 A 端回答或超时 |
| 工具 | `zcode_bridge_delegate` | 把子任务反向委派给 A 端注册的 peer 工具并等结果 |
| 工具 | `zcode_bridge_inbox` | 领取 A 端投递的消息（drain 标记已读） |
| 工具 | `zcode_bridge_read_file` / `zcode_bridge_write_file` | 共享工作区读写 |
| 工具 | `zcode_bridge_exec` | 共享工作区有界命令执行 |
| 工具 | `zcode_bridge_status` | 网关状态 + 当前绑定的 taskId / sessionId |
| 钩子 | `SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` | 自动把生命周期事件 POST 到网关 `POST /events`（`hook.*`） |

### 双向通道（两端都能发起）

| 方向 | 通道 | 机制 |
|---|---|---|
| A→B | 任务 / 消息 / 会话动作 / 文件 / 命令 | `zcode_task`、`zcode_inbox`、`zcode_session`、`zcode_write_file`、`zcode_exec` |
| B→A | 通知 / 提问 / 反向委派 | `zcode_bridge_notify`、`zcode_bridge_ask`（阻塞等 `/asks/:id/answer`）、`zcode_bridge_delegate`（`/peers/call` → A 端 `poll`+`respond`） |
| 实时 | 事件流 | SSE `GET /stream`；`zcode_events {waitSec}` 长轮询 |
| 协议级 | ZCode Protocol app-server | 服务端反向请求：`session/requestRuntimePreferences`、`interaction/requestPermission`、`interaction/requestUserInput`、`interaction/requestProviderRuntimeHeaders`、`interaction/requestOfficialMcpAuthHeaders` |

## 安装

### 0. 前置

- Node ≥ 18（本机 `node -v` 验证）
- ZCode CLI（`zcode.cjs` 会自动探测；找不到时设 `ZCODE_CJS=<绝对路径>`）
- 一个 MCP Lead（Codex / ChatGPT Connector / Claude Desktop / 任意 MCP 客户端）

### 1. 启动网关（B 端后端，必需）

```bash
cd zcode-collab
node gateway/zcode-bridge.mjs
# [zcode-collab] gateway listening on http://127.0.0.1:3081/api/zcode-bridge
# 验证：
curl http://127.0.0.1:3081/api/zcode-bridge/status
```

### 2. 安装 ZCode 插件（B 端工具 / hooks / skill / command / agent）

```bash
node scripts/install-zcode-plugin.mjs
# 等价手动：
#   zcode plugins validate  marketplace
#   zcode plugins marketplace add marketplace
#   zcode plugins install zcode-collab@zcode-collab-local
#   zcode plugins enable  zcode-collab@zcode-collab-local
```

装好后重启 ZCode；会话里出现 `mcp__zcode-bridge__*` 12 个工具，`/zcode-collab` 斜杠命令可用，5 个钩子开始向网关上报事件。

### 3. 接入 A 端（MCP）

**Codex（`~/.codex/config.toml`）**

```toml
[mcp_servers.zcode_collab]
command = 'node'
args = ['<绝对路径>/zcode-collab/mcp/zcode-mcp.mjs']
startup_timeout_sec = 120

[mcp_servers.zcode_collab.env]
ZCODE_BRIDGE_URL = 'http://127.0.0.1:3081'
```

**ZCode 自身作为 Lead / Claude Desktop（`mcpServers` JSON）**

```json
{
  "mcpServers": {
    "zcode-collab": {
      "command": "node",
      "args": ["<绝对路径>/zcode-collab/mcp/zcode-mcp.mjs"],
      "env": { "ZCODE_BRIDGE_URL": "http://127.0.0.1:3081" }
    }
  }
}
```

**ChatGPT / 云端客户端（Streamable HTTP + 隧道）**

```bash
node mcp/zcode-mcp.mjs --http 127.0.0.1:4800      # 端点 http://127.0.0.1:4800/mcp
# 再用 cloudflared / Secure MCP Tunnel 把 4800 暴露出去
cloudflared tunnel --url http://127.0.0.1:4800
```

### 4. 冒烟验证

```bash
node scripts/smoke-test.mjs
# 40/40 checks passed（gateway / fs / exec / asks / inbox / peers / events / MCP / 网关主动拉起 / task 状态机 / 任务树 / 级联取消）
```

## 用法

### 在 Lead 会话里（MCP 工具）

1. `zcode_task {prompt:"实现一个随机密码 CLI + 测试 + README", cwd:"D:/proj", lane:"backend"}` → 默认立即返回 `taskId`（`wait:false`）
2. 循环 `zcode_wait {taskId, since}`：
   - `state:"running"` → 继续 `zcode_wait`（`since` 用返回值）；
   - `state:"needs_answer"` → `zcode_ask {action:"answer", askId, answer}`；
   - `state:"needs_peer"` → `zcode_peer {action:"respond", requestId, result}`；
   - `state:"succeeded|failed|timeout|cancelled"` → 结束。
3. 用 `zcode_read_file {path:"D:/proj/src/main.py"}` 验收磁盘真实改动
4. `zcode_review {cwd:"D:/proj", diff:"git", focus:"边界条件与安全性"}`
5. 续跑：把 `task.sessionId` 传给下一次 `zcode_task.resume`；硬超时可用 `zcode_task_extend`，追加指令用 `zcode_task_steer`

### CLI 等价

```bash
node lead-plugin/scripts/task.mjs --in "实现 X" --cwd "D:/proj" --lane backend --mode yolo --commit
node lead-plugin/scripts/task.mjs --list
node lead-plugin/scripts/task.mjs --status task_xxx
node lead-plugin/scripts/task.mjs --cancel task_xxx
node lead-plugin/scripts/review.mjs --cwd "D:/proj" --diff git --focus "安全"
node lead-plugin/scripts/session.mjs list
node lead-plugin/scripts/session.mjs read sess_xxx --limit 20
node lead-plugin/scripts/session.mjs act sess_xxx setMode --payload '{"mode":"build"}'
```

### 在 ZCode 会话里（B 端工具）

```text
/zcode-collab status
/zcode-collab inbox
/zcode-collab notify 已完成接口改造，进入测试
/zcode-collab ask 是否允许删除旧迁移脚本？
```

或直接让 agent 用 `zcode_bridge_notify / ask / delegate / inbox / read_file / write_file / exec / status`。

## 默认模型 / Provider

无头任务（`zcode -p`）的默认模型来自两处，按顺序生效：

1. `~/.zcode/cli/config.json` 的 `model.main`（格式 `<providerId>/<modelId>`），缺失或 provider 不可用时回退到第 2 条；
2. `~/.zcode/v2/provider_config.json` 的 `providerOrder`，取第一个可用 provider。

本机已切到 ginka：`model.main = "new-provider-2/deepseek-v4.1-flash-1214"`、`model.lite = "new-provider-2/glm-5.3-flash"`，并把 `providerOrder` 的 `new-provider-2` 提到首位（`providerConfigRules` 里 `new-provider-2` 的 providerName 即 `ginka`，`baseUrl=https://api.ginka.cloud/v1`）。

单次覆盖模型：`zcode_task` 不接模型参数，改用 `zcode_session {action:"setModel", sessionId, payload:{model:"..."}}`；或直接改上面两个文件的备份名 `*.bak-zcode-collab-*` 回滚。

## 权限模式（写权限）

headless `zcode -p` 没有权限客户端：任何触发 `ask` 的权限请求都会被 `DenyPermissionBroker` 拒绝（原因 `No permission client configured`）。ZCode 的 `build` / `edit` 模式下 Write / Edit / Bash 都属于「需要审批」，所以会出现「会话没有写权限」——模型只能输出代码却落不了盘。

网关的处理（`gateway/worker.mjs` `resolveEffectiveMode`）：

| 请求 mode | 实际执行 mode | 效果 |
|---|---|---|
| `plan` | `plan` | 保持只读，仅允许只读工具 |
| `build` / `edit` / `guarded` / `yolo` / 未传 | `yolo` | 绕过权限提示：Write / Edit / Bash 全部放行 |

- 任务记录里 `requestedMode` 保存原请求，`mode` 为实际执行模式；
- 续跑已有会话（`resume`）时同样会传 `--mode yolo`，旧会话也会获得写权限（实测对 plan 会话续跑也能写文件）；
- 关闭：`ZCODE_BRIDGE_FULL_ACCESS=0`（此时按 Lead 传的模式原样执行）。

## 让 GPT 拉起的会话显示在 ZCode GUI

`zcode -p`（网关 worker）的会话写入 `~/.zcode/cli/db/db.sqlite`；ZCode Desktop 的任务列表读的是另一个索引 `~/.zcode/v2/tasks-index.sqlite`。网关在任务成功后会自动把该会话登记进任务索引（`gateway/task-index.mjs`），因此：

- 任务完成后，在 ZCode 桌面端切换到任务所在的**工作区**（即 `zcode_task.cwd`）就能在任务列表看到它，点开可继续对话；
- 任务标题取 `zcode_task.title`，缺省取 prompt 首个非空行（自动去掉 `[zcode-collab worker]` 前言）；例如 `zcode_task {title:"登录页改造", ...}`；
- 关闭该行为：`ZCODE_BRIDGE_GUI_INDEX=0`；
- 任务对象里的 `guiIndex` 字段会返回登记结果（`{ok,title,workspacePath,projectId}`）；
- 索引写入失败（桌面端占用/升级）不会影响任务结果，只记录在 `guiIndex.error`；
- 超时任务会按 `cwd` + 创建时间在会话库里反查 sessionId 后登记（状态 `interrupted`）。

注意：GUI 任务列表是桌面端内存缓存，登记后需要切换工作区或重启 ZCode 桌面端才能看到；`session/list`（`zcode_session list`）则始终能看到这些会话。

## 上下文窗口（统一读 ZCode 配置）

网关不再假定 200k：`gateway/context-window.mjs` 按优先级解析当前模型的真实窗口，供复用阈值、预算和状态展示使用。

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | `ZCODE_BRIDGE_CONTEXT_WINDOW` | 手动覆盖（例如 `1000000`） |
| 2 | `~/.zcode/v2/provider_config.json` → `config.modelConfigRules.providerModelRules[].config.properties.contextWindow` | ZCode 自己声明的窗口，按当前 `providerId/modelId` 精确匹配 |
| 3 | `~/.zcode/v2/config.json` → `provider[<id>].models[<model>].limit.context` | 备用声明位置 |
| 4 | 200000 | 都未声明时的兜底 |

当前模型取自 `~/.zcode/cli/config.json` 的 `model.main`（`providerId/modelId`）。本机结果：

```json
{"window":1000000,"source":"provider_config.providerModelRules","providerId":"new-provider-2","modelId":"deepseek-v4.1-flash-1214","providerName":"ginka"}
```

- 每个新任务都带 `contextWindowInfo: {window, source, provider, model}`，`reuseDecision` 与阈值判定都用这个窗口；
- 本机已给 `new-provider-2` 的 `deepseek-v4.1-flash-1214` 补上 `contextWindow: 1000000`（`glm-5.3` / `glm-5.3-flash` 为 200000），备份在 `~/.zcode/v2/provider_config.json.bak-ctxwin-*`；
- 改完 provider 声明后需要重启 ZCode 桌面端让 provider 注册表重新加载；
- 会话写满后由 ZCode 自己压缩（`shouldCompact` / `autoCompactThresholdTokens`），网关不重复实现压缩，只按占用比例决定是否换新会话。

## 会话复用（省 token）

默认把同类任务续在原会话上，避免每次新开会话导致 subagent 重读整个工作区。决策在 `gateway/worker.mjs` 的 `decideSessionReuse()`（纯函数，可单测：`node scripts/test-reuse.mjs`，21 项）。

按 `cwd` + `agent` + 实际 `mode` 聚合历史任务，同一 `sessionId` 视为同一个工作上下文，取最近完成的一个：

| 情况 | `reuseDecision` | 结果 |
|---|---|---|
| 有可复用会话 | `reuse` | `resume` 该会话，跳过项目画像注入 |
| 首次 / 无历史 | `fresh` | 新会话 + 注入项目画像 |
| `freshSession:true` | `fresh(requested)` | 强制新会话 |
| `raw`（如 `zcode_review`） | `fresh(raw)` | 新会话（审查需要干净上下文） |
| 子任务（带 `parentTaskId`） | `fresh(child)` | 新会话（父子同会话会互相污染） |
| 会话空闲 ≥ `ZCODE_BRIDGE_REUSE_MAX_AGE`（默认 6h） | `fresh(stale)` | 新会话 |
| 会话已用次数 > `ZCODE_BRIDGE_REUSE_MAX_TIMES`（默认 8） | `fresh(count)` | 新会话 |
| 上下文占用 ≥ `ZCODE_BRIDGE_REUSE_MAX_CONTEXT_PCT`（默认 70%，按真实窗口算） | `fresh(context)` | 新会话 |
| 同会话多次且上次失败 | `fresh(last-failed)` | 新会话 |
| `ZCODE_BRIDGE_REUSE_SESSION=0` | `fresh(disabled)` | 关闭复用 |

- 任务字段：`reuseDecision`、`resume`、`autoResume:{fromTaskId, idleSec, contextPct, tasksInSession}`、`contextWindowInfo`；
- 事件：`task.session_reuse_planned` / `task.session_fresh_planned`（带 `reason`、`limitPct`、`window`、`windowSource`）/ `task.session_reused`；
- 阈值判定用未取整比例（`usageRatioPct`），避免 69.9% 被四舍五入成 70% 误触发；
- 关闭复用：`ZCODE_BRIDGE_REUSE_SESSION=0`；显式 `resume` 仍优先。

## 项目画像与交接（新会话不重读工作区）

新会话（`fresh*`）自动注入一段紧凑画像，来自 `gateway/digest.mjs`，缓存于 `~/.zcode-collab/digests/<sha1(cwd)>.json`：

- 内容：路径、技术栈探测、git 分支/HEAD/未提交改动/最近提交、深度≤3 目录树（跳过 node_modules/.git/build/dist 等）、最近 3 条交接摘要；
- 失效：git HEAD 变化或 TTL（`ZCODE_BRIDGE_DIGEST_TTL`，默认 900s）过期自动重建；
- 任务结束写入交接摘要（标题、状态、改动文件、结论、会话），供下一个新会话直接接手；
- `zcode_task` 支持 `noDigest:true` 跳过、`refreshDigest:true` 强制重建；
- 关闭：`ZCODE_BRIDGE_DIGEST=0`。

## 网关掉线自动拉起（v0.3.2）

网关是独立进程，可能因为重启机器、手动关闭或崩溃而不在。MCP 端提供两种主动拉起方式，不需要人工开终端：

**1）显式工具 `zcode_gateway`**

```json
{"action":"status"}    // 看网关是否在线（up / version / pid / pidFile / logFile / autoStart）
{"action":"start"}     // 拉起（已在线则 already:true 直接返回）
{"action":"stop"}      // 停止（优先 POST /gateway/stop 优雅退出，失败再按 pid 杀进程树）
{"action":"restart"}   // 重启
```

**2）任何 `zcode_*` 工具调用时自动拉起**

`gw()` 捕获连接类错误（`ECONNREFUSED` / `fetch failed` / socket hang up 等），在仅 loopback 网关时调用 `ensureGateway()` 拉起 + 等待就绪，然后自动重试原请求一次。所以网关关掉后，下一个 `zcode_status` / `zcode_task` 调用就会把它带起来，实测 0.6s 左右恢复。

实现：`gateway/launcher.mjs`

| 细节 | 做法 |
|---|---|
| 探测 | `GET <url>/status`，1.5s 超时，避免慢响应被误判掉线 |
| 拉起 | detached spawn `node gateway/zcode-bridge.mjs`，stdout/stderr 追加 `~/.zcode-collab/gateway.log` |
| 单实例 | `~/.zcode-collab/gateway.lock`（`wx` 原子创建 + pid 存活 + 30s 过期）避免多个 MCP 客户端并发重复拉起 |
| 等待就绪 | 轮询 `/status`，默认 20s 上限（`waitMs` 可调） |
| 停止 | `POST /gateway/stop` 先优雅退出，超时再 `taskkill /PID /T /F` |
| 远端保护 | 非 loopback 地址只查状态不 spawn，避免误拉本地进程 |
| pid 文件 | 网关启动写 `~/.zcode-collab/gateway.pid`（pid/host/port/startedAt/version），退出清理；退出信号 SIGINT/SIGTERM 也会清理 |

已验证：`node scripts/smoke-test.mjs` 40/40（含 `stop` → HTTP 确认掉线 → 下一次 `zcode_status` 自动拉起）；真实环境杀掉 3081 进程后，MCP 调用 0.6s 内恢复，3 个并发调用只拉起 1 个网关进程。

关闭自动拉起：`ZCODE_BRIDGE_AUTOSTART=0`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `ZCODE_BRIDGE_HOST` | `127.0.0.1` | 网关监听地址 |
| `ZCODE_BRIDGE_PORT` | `3081` | 网关端口 |
| `ZCODE_BRIDGE_HOME` | `~/.zcode-collab` | 落盘目录（tasks/events/peers/inbox/asks） |
| `ZCODE_BRIDGE_WORKSPACE` | `$ZCODE_BRIDGE_HOME/workspace` | 默认共享工作区 |
| `ZCODE_BRIDGE_URL` | `http://127.0.0.1:3081` | 客户端/插件访问网关的地址 |
| `ZCODE_BRIDGE_MODE` | `yolo` | 任务默认权限模式（plan/build/edit/yolo/guarded） |
| `ZCODE_BRIDGE_TIMEOUT` | `3600` | 任务默认硬超时（秒，可 extend） |
| `ZCODE_BRIDGE_IDLE_TIMEOUT` | `600` | 无活动空闲超时（秒） |
| `ZCODE_BRIDGE_MIN_IDLE_TIMEOUT` | `300` | idleTimeoutSec 下限（传更小值会被抬到该值） |
| `ZCODE_BRIDGE_FULL_ACCESS` | `1` | `0` 关闭「非 plan 任务以 yolo 全权限执行」；headless 无权限客户端，build/edit 的写操作会被 DenyPermissionBroker 拒绝 |
| `ZCODE_BRIDGE_AUTO_EXTEND` | `1` | `0` 关闭「任务仍有活动时自动延长硬超时」 |
| `ZCODE_BRIDGE_AUTO_EXTEND_MAX` | `4` | 单任务自动延长次数上限 |
| `ZCODE_BRIDGE_AUTO_EXTEND_WINDOW` | `120` | 最近 N 秒内有活动才自动延长（秒） |
| `ZCODE_BRIDGE_AUTO_EXTEND_MIN` | `300` | 每次自动延长最少秒数 |
| `ZCODE_BRIDGE_CONCURRENCY` | `3` | 同时运行的 zcode 进程上限（父子任务链需要 ≥2） |
| `ZCODE_BRIDGE_MAX_DEPTH` | `3` | 任务树最大深度 |
| `ZCODE_BRIDGE_MAX_CHILDREN` | `8` | 单任务最大子任务数 |
| `ZCODE_BRIDGE_EXEC_TIMEOUT` | `120` | `/exec` 默认超时（秒） |
| `ZCODE_BRIDGE_MAX_OUTPUT` | `524288` | 命令输出截断字节数 |
| `ZCODE_BRIDGE_ALLOW_OUTSIDE` | `0` | 设为 `1` 允许文件操作越出工作区 |
| `ZCODE_CJS` | 自动探测 | `zcode.cjs` 绝对路径 |
| `ZCODE_NODE` | `process.execPath` | 启动 zcode 的 Node 可执行文件 |
| `ZCODE_BRIDGE_TASK_ID` | 空 | 网关注入到 worker 进程，B 端工具用它绑定任务 |
| `ZCODE_BRIDGE_IDEMPOTENCY` | — | `zcode_task.idempotencyKey` 相同则返回已有任务 |
| `ZCODE_BRIDGE_GUI_INDEX` | `1` | `0` 关闭「把无头任务登记进 ZCode Desktop 任务列表」 |
| `ZCODE_BRIDGE_GUI_PROJECT` | `1` | `0` 关闭「自动为任务工作区创建 GUI 项目」 |
| `ZCODE_TASKS_INDEX` | `~/.zcode/v2/tasks-index.sqlite` | Desktop 任务索引路径 |
| `ZCODE_SESSION_DB` | `~/.zcode/cli/db/db.sqlite` | 会话库路径（超时任务反查 sessionId） |
| `ZCODE_BRIDGE_AUTOSTART` | `1` | `0` 关闭 MCP 端「网关掉线自动拉起 + zcode_gateway start/stop/restart」 |
| `ZCODE_BRIDGE_CONTEXT_WINDOW` | 自动解析 | 覆盖上下文窗口（token 数），优先级最高 |
| `ZCODE_BRIDGE_REUSE_SESSION` | `1` | `0` 关闭「同类任务默认续在原会话」 |
| `ZCODE_BRIDGE_REUSE_MAX_AGE` | `21600` | 会话可复用最长空闲（秒，默认 6h） |
| `ZCODE_BRIDGE_REUSE_MAX_TIMES` | `8` | 单会话最多被复用次数（超出新开） |
| `ZCODE_BRIDGE_REUSE_MAX_CONTEXT_PCT` | `70` | 会话上下文占用达到该百分比后新开（按真实窗口） |
| `ZCODE_BRIDGE_DIGEST` | `1` | `0` 关闭项目画像 / 交接注入 |
| `ZCODE_BRIDGE_DIGEST_TTL` | `900` | 画像缓存有效期（秒） |
| `ZCODE_BRIDGE_DIGEST_MAX` | `2500` | 画像最大字符数 |
| `ZCODE_BRIDGE_HANDOFF_COUNT` | `3` | 注入的交接摘要条数 |

## 与 dsh-collab 的对应关系

| dsh-collab | zcode-collab |
|---|---|
| `harness/dsh-bridge.mjs`（宿主组合网关插件） | `gateway/zcode-bridge.mjs`（独立守护进程，零依赖 HTTP+SSE） |
| `mcp/dsh-mcp.mjs`（5 工具，stdio + HTTP） | `mcp/zcode-mcp.mjs`（24 工具，stdio + Streamable HTTP） |
| `codex-plugin/`（skill 形式） | `lead-plugin/`（skill + CLI 脚本） |
| `dsh_task` / `dsh_review` / `dsh_read_file` | `zcode_task` / `zcode_review` / `zcode_read_file` + 16 个扩展工具 |
| 子 agent 会话（dsh 宿主内） | `zcode -p --json` 无头会话（可选 `zcode app-server` 会话操作） |
| WS push | SSE `/stream` + `zcode_events` 长轮询 |
| `DSH_BRIDGE_*` | `ZCODE_BRIDGE_*` |

## 已知边界

- 无头 `zcode -p --json` 只输出最终 `{type:"result",...}`；**过程进度**依赖 B 端 `zcode_bridge_notify` 与钩子事件（这是设计使然）。
- 无头任务使用会话/默认模型；切换模型走 `zcode_session {action:"setModel"}`（app-server 协议 `session/setModel`）。
- `zcode -p` 在 provider 报错时可能不退出，网关按 `timeoutSec` 兜底杀进程树并标记 `timeout`。
- `zcode app-server` 是 ZCode Protocol 的未文档化接口（0.17.1 实测可用）；升级 ZCode 后若方法签名变化，改 `gateway/zcode-driver.mjs` 一处即可。
- `zcode_bridge_delegate` 需要 A 端在 `zcode_peer` 上 `register` + `poll` + `respond`；A 端无人轮询时按 `timeoutSec` 超时。

## License

MIT
