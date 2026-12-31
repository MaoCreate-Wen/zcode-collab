# 架构设计

## 1. 目标

让任意外部 MCP Lead（Codex / ChatGPT / Claude / 自研客户端）**完整地**驱动一台本机上的 ZCode：

- **A→B**：派发任务、给上下文、续跑会话、读写共享工作区、执行命令、管理 ZCode 会话、调用 ZCode 的 skill / 斜杠命令 / MCP 工具。
- **B→A**：ZCode 会话能主动汇报进度、阻塞式提问、把子任务反向委派回 Lead，并由 5 个钩子自动上报生命周期事件。
- **独立审查**：审查与实现不在同一会话，读真实文件、真跑构建/测试。
- **双端对称**：两端都有 MCP 工具面（A 端 24 / B 端 12），任意一端都能发起通信。

## 2. 进程与组件

```
           ┌──────────────────────────────────────────────────────────┐
           │ A 端进程（Codex / Claude / ChatGPT Connector / CLI）      │
           │  mcp/zcode-mcp.mjs  ──HTTP/SSE──▶  gateway               │
           └──────────────────────────────────────────────────────────┘
                                   │
                                   ▼
           ┌──────────────────────────────────────────────────────────┐
           │ gateway/zcode-bridge.mjs  (127.0.0.1:3081)               │
           │  ├─ Store            tasks.json / events.ndjson / ...    │
           │  ├─ FsOps            workspace 越界保护                   │
           │  ├─ Exec             有界 shell                           │
           │  ├─ WorkerPool       lane 串行 + 并行，spawn zcode -p     │
           │  ├─ ZcodeAppServer   spawn zcode app-server（JSONL RPC）  │
           │  └─ ZcodeMcpClient   复用 ~/.zcode/cli/config.json 的 MCP │
           └──────────────────────────────────────────────────────────┘
                                   │  spawn
                                   ▼
           ┌──────────────────────────────────────────────────────────┐
           │ ZCode 无头会话（zcode -p --json）  /  ZCode app-server    │
           │   └─ zcode-plugin：B 端 12 工具 + 5 hooks + skill/command │
           └──────────────────────────────────────────────────────────┘
```

### 2.1 为什么网关是独立守护进程而不是「宿主插件」

dsh-collab 的 gateway 是 DSH 宿主组合插件（`cordis.patch.yml`）。ZCode 的宿主不提供同等的进程内插件注册点；但它提供三类稳定扩展面：**MCP server、hooks、无头 CLI/app-server**。因此：

- 网关做成零依赖 Node 进程 → 可被 Codex/Claude 与 ZCode 同时访问，不依赖 ZCode 桌面进程存活；
- ZCode 侧通过**插件**把 B 端工具（MCP）与钩子（hooks）挂进会话；
- 任务执行走 `zcode -p --json`（有明确 JSON 结果契约），会话管理走 `zcode app-server`（双向 RPC）。

### 2.2 为什么同时要 `-p` 与 `app-server`

| 场景 | 传输 | 原因 |
|---|---|---|
| 派发编码 / 审查任务 | `zcode -p --json` | 结果契约稳定（`{type:"result",response,sessionId,usage}`），天然隔离，退出即结束 |
| 列会话 / 读会话 / fork / compact / setModel / send | `zcode app-server` | `-p` 做不到；app-server 暴露 `session/*` 全量方法 |
| 调 ZCode 配置里的 MCP 工具 | 直接 spawn MCP server | `mcp/call` 未出现在协议方法表；直接按 MCP 协议调用最通用 |

## 3. 任务生命周期

```
POST /tasks
  └─ store.createTask(status=queued) ─▶ event task.created
       └─ acquireLane(lane)  // 同 lane 串行，不同 lane 并行
            └─ status=running ─▶ event task.started
                 └─ spawn(node, [zcode.cjs, -p, prompt, --cwd, --mode, --json, ...])
                      │  env: ZCODE_BRIDGE_URL, ZCODE_BRIDGE_TASK_ID
                      │  stdout: 最终 result 行
                      │  stderr: 诊断
                      │  超时 → taskkill /T /F → status=timeout
                      ├─ parsed.type==="result" → status=succeeded（可选 git commit）
                      └─ 否则 → status=failed（error 取 stderr 尾部）
            └─ releaseLane() ─▶ event task.finished | task.failed
  └─ wait=true：轮询 store 直到终态或 waitSec
```

`taskId` 同时通过环境变量 `ZCODE_BRIDGE_TASK_ID` 注入 worker，B 端 `zcode_bridge_*` 工具据此把 notify / ask / inbox / delegate 绑定到具体任务。

## 4. 双向通信的三条路径

### 4.1 B→A 阻塞提问（`zcode_bridge_ask`）

```
ZCode 会话 ──POST /asks {question, options, timeoutSec}──▶ gateway
gateway: store.createAsk + event bridge.ask + waitAsk(id, timeoutSec)  （挂起 HTTP 响应）
Lead     ──zcode_events / SSE 看到 bridge.ask──▶ zcode_ask {action:"answer", askId, answer}
gateway: store.answerAsk → 唤醒 waitAsk → 返回 {answer}
```

### 4.2 B→A 反向委派（`zcode_bridge_delegate`）

```
Lead: zcode_peer {action:"register", name:"lead", tools:[{name:"web_search",...}]}
ZCode: zcode_bridge_delegate {peer:"lead", tool:"web_search", args:{q:"..."}}
       ──▶ gateway POST /peers/call（阻塞等待）
Lead: zcode_peer {action:"poll"} → 拿到 pcall_xxx
Lead: 执行自己的工具
Lead: zcode_peer {action:"respond", requestId:"pcall_xxx", result:{...}}
       ──▶ gateway POST /peers/result → 唤醒 /peers/call → ZCode 拿到结果
```

### 4.3 A→B 消息与事件

- `zcode_inbox {action:"send", taskId, text}` → `POST /inbox`；B 端 `zcode_bridge_inbox {drain:true}` 领取。
- 钩子：`PreToolUse` 等 5 个事件 → `bridge-hook.mjs` → `POST /events` → `hook.*` 事件 → SSE / `zcode_events`。

## 5. 安全与边界

- 网关只监听 `127.0.0.1`（`ZCODE_BRIDGE_HOST` 可改，但默认不暴露）。
- `fs-ops` 用 `realpath` 校验路径必须落在共享工作区内；越界返回 400。
- `exec` 有超时、输出截断与进程树清理；无白名单，默认 `yolo` 模式由 Lead 自行控制派发内容。
- app-server 的服务端反向请求默认**保守拒绝**（`requestPermission` → deny，`requestUserInput` → decline），需要放开时通过 `onServerRequest` 覆写。
- 落盘数据在 `~/.zcode-collab/`（tasks/events/peers/inbox/asks），无凭据。

## 6. 扩展点

| 位置 | 扩展方式 |
|---|---|
| `gateway/worker.mjs` `buildZcodeArgs` | 追加 `zcode` 新 CLI 参数 |
| `gateway/zcode-driver.mjs` `DEFAULT_SERVER_REQUESTS` / `onServerRequest` | 自定义交互应答（审批转发给 Lead 等） |
| `gateway/zcode-bridge.mjs` 路由表 | 新增 HTTP 端点 |
| `mcp/zcode-mcp.mjs` `TOOLS` + `callTool` | 新增 A 端工具（改 `smoke-test` 的工具数断言） |
| `zcode-plugin/mcp/bridge-server.mjs` | 新增 B 端工具 |
| `zcode-plugin/hooks/hooks.json` | 增加钩子事件 |

## 7. 事件驱动双工与超时（v0.2）

### 7.1 为什么从「阻塞 RPC」改成「事件循环」

v0.1 的 `zcode_task` 是阻塞调用：A 卡在一次 `tools/call` 里，B 端 `zcode_bridge_ask` / `zcode_bridge_delegate` 又在等 A 回答，两边互等直到超时。v0.2 改为：

```
zcode_task(wait:false) → {taskId}
loop:
  zcode_wait(taskId, since) →
      running      → 继续 wait（since 用返回值）
      needs_answer → zcode_ask {action:"answer"}
      needs_peer   → zcode_peer {action:"respond"}
      done         → 结束
```

- `GET /tasks/:id/wait`：任一新事件 / pending ask / pending peer call / 终态立即返回；单次最多 30s，远小于 MCP 客户端超时；
- `GET /tasks/:id/events`：按 taskId 过滤事件；
- `zcode_task` 在 MCP 层默认 `wait:false`；HTTP 层保留 `wait:true` 兼容旧调用。

### 7.2 任务状态与心跳

- `lastActivityAt` 由三类来源刷新：`hook.*` 事件（含 `taskId`）、`bridge.notify`、以及 `session.time_updated`（模型思考期间每 2s 心跳一次）；
- `softTimeoutAt = startedAt + 80% * maxDuration`，到点发 `task.soft_timeout` 事件，A 可用 `zcode_task_extend` 续期；
- `idleTimeoutSec`（默认 300s）：连续无活动才判卡死；`deadlineAt`：硬上限，默认 3600s；
- 超时/失败/取消：保留 `sessionId`（hook `SessionStart` 即时落库）、`reason`、`partial.changedFiles`，可直接 `zcode_task {resume: sessionId}` 续跑。

### 7.3 并发与排队

- 全局并发槽 `ZCODE_BRIDGE_CONCURRENCY`（默认 2）；lane 默认 = 任务 `cwd`，同目录串行、不同目录并行；
- `queued` 状态独立，`GET /tasks/:id` 返回 `queuePosition`；排队时间不计入任务超时。

### 7.4 B 端无人值守

- `zcode_bridge_ask {question, defaultAnswer, timeoutSec:45}`：超时按默认答案继续，不拖死任务；
- `zcode_bridge_delegate {fallback}`：A 不在线时返回兜底结果；
- worker 提示词引导开工先 `zcode_bridge_inbox`，里程碑 `zcode_bridge_notify`。

## 8. 任务树与子 agent（v0.3）

- 任务对象新增 `parentTaskId / rootTaskId / depth / children / agent / maxDepth / tokenBudget / idempotencyKey / resultJson`；
- A 端：`zcode_task_batch`（扇出）、`zcode_wait {taskIds, mode:"any"|"all"}`（聚合等待）、`zcode_task_tree`、`zcode_agent list`、`zcode_subagent list`、`zcode_task_cancel {cascade:true}`；
- B 端：`zcode_bridge_spawn`（子任务，可带 agent 角色）、`zcode_bridge_children`、`zcode_bridge_wait_child`、`zcode_bridge_message`（任务间 inbox）；
- 角色：`gateway/agents.mjs` 扫描 ZCode 插件缓存里的 `agents/*.md`（内置 general-purpose/Explore + code-reviewer/zcode-bridge 等），`zcode_task {agent}` 把角色正文注入 worker prompt；
- lane 策略：显式 lane > 子任务独立 lane（`child:<parentId>`，避免父子同 lane 死锁）> 只读任务 `cwd#ro`（可并行）> 写任务 `cwd`（串行）；
- 原生 subagent：`GET /tasks/:id/subagents` 读 session 库 `parent_id + task_type=subagent_child`；hook 事件遇到 subagent 会话自动标注 `isSubagent/parentSessionId`；
- 取消默认级联；并发默认 3；超预算结果保留并标 `budgetExceeded`。

## 9. 上下文窗口与会话复用（v0.3.1）

### 9.1 统一读取真实上下文窗口

`gateway/context-window.mjs` 解析当前模型窗口，优先级：`ZCODE_BRIDGE_CONTEXT_WINDOW` → `provider_config.json` 的 `providerModelRules[].config.properties.contextWindow` → `v2/config.json` 的 `provider[].models[].limit.context` → 200000。每个任务记录 `contextWindowInfo:{window,source,provider,model}`；`usagePct/usageRatioPct/windowBudget` 都以该窗口计算，不再用任务自带的 200k 记录。会话写满由 ZCode 原生压缩处理，网关只按占用比例决定是否换新会话。

### 9.2 会话亲和（默认复用）

`decideSessionReuse(tasks, opts)` 是纯函数（`node scripts/test-reuse.mjs` 21 项单测）：

- 按 `cwd + agent + 实际 mode` 聚合已完成任务，按 `sessionId` 合并，取最近完成的会话；
- 默认 `reuse`；只有 `freshSession / raw / 子任务 / 空闲超龄 / 次数超限 / 占用超阈值 / 上次失败 / 复用被关闭` 才新开会话；
- 阈值用未取整比例判定，避免四舍五入边界误判；
- 新会话（`fresh*`）注入 `digest.mjs` 生成的项目画像与最近交接摘要，复用会话则跳过画像（`digestInfo=null`）；
- 事件 `task.session_reuse_planned` / `task.session_fresh_planned` / `task.session_reused` 记录判定依据。

### 9.3 项目画像 / 交接

`gateway/digest.mjs` 缓存于 `~/.zcode-collab/digests/<sha1(cwd)>.json`，内容为路径、技术栈、git 状态与最近提交、深度≤3 目录树、最近交接摘要；git HEAD 变化或 TTL 过期自动重建；任务结束写交接摘要。


## 10. 网关主动拉起（v0.3.2）

网关是独立进程，可能在机器重启、手动关闭或崩溃后缺失。A 端 MCP 提供主动拉起能力：

- `gateway/launcher.mjs`：`gatewayStatus()` / `ensureGateway()` / `stopGateway()` / `restartGateway()`；`~/.zcode-collab/gateway.lock` 原子文件锁保证并发只拉起一个进程；`~/.zcode-collab/gateway.pid` 记录 pid/host/port/version，退出自动清理；
- 显式工具 `zcode_gateway {action:"status|start|stop|restart", waitMs}`；
- 隐式自动拉起：MCP 的 `gw()` 捕获连接类错误（`ECONNREFUSED` / `fetch failed` / socket hang up）且网关为 loopback 时，调用 `ensureGateway()` 后再重试原请求一次；
- 网关新增 `POST /gateway/stop` 优雅退出路由（先响应再 `process.exit(0)`），`stop` 在超时后再按 pid 终止进程树；
- 远端地址（非 loopback）只查询不 spawn，避免误拉本地进程；
- 关闭：`ZCODE_BRIDGE_AUTOSTART=0`。
