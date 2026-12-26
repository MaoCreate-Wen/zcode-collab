# zcode-collab 协议参考

网关基址：`http://127.0.0.1:3081/api/zcode-bridge`（`ZCODE_BRIDGE_HOST/PORT` 可改）。
统一响应：成功 `{ "ok": true, ... }`；失败 `{ "ok": false, "error": { "code", "message" } }`，HTTP 4xx/5xx。
所有请求/响应均为 UTF-8 JSON；`GET /stream` 为 SSE。

## 1. HTTP API

### 1.1 状态

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/status` | 返回 `{version,pid,uptimeSec,workspace,zcodeCjs,zcodeCli,tasks:{...},running,peers,pendingAsks,pendingPeerCalls}` |

### 1.2 任务

| 方法 | 路径 | 请求体 / 查询 | 响应 |
|---|---|---|---|
| POST | `/tasks` | `{prompt*, cwd?, lane?, mode?, resume?, attach?[], target?, workflowMode?, surface?, commit?, raw?, timeoutSec?, wait?, waitSec?}` | `{taskId, timedOut, task}`；`wait:false` → 202 `{taskId,status}` |
| GET | `/tasks` | `?status=&lane=&limit=` | `{tasks:[...]}` |
| GET | `/tasks/:id` | — | `{task}` |
| POST | `/tasks/:id/cancel` | — | `{task}` |
| GET | `/tasks/:id/events` | `?since=&limit=` | `{taskId, seq, events}` |
| GET | `/tasks/tree/:id` | — | `{tree}`（rootTaskId 树：status/agent/sessionId/usage/children） |
| GET | `/tasks/:id/children` | — | `{children:[task]}` |
| GET | `/tasks/:id/subagents` | — | `{nativeSubagents:[{childSessionId,title,taskType,permission,outcome}]}` |
| POST | `/tasks/wait` | `{taskIds[], since?, timeoutSec?, mode:any|all}` | `{state, doneCount, total, since, events, asks, peerCalls, tasks}` |
| GET | `/agents` | — | `{agents:[{name,description,source,path}]}` |
| GET | `/tasks/:id/wait` | `?since=&timeoutSec=1..30` | `{state, since, events, ask, peerCalls, task}`；有新事件/ask/peer/终态立即返回 |
| POST | `/tasks/:id/extend` | `{addSec}` | `{task}`（deadlineAt 延长） |
| POST | `/tasks/:id/steer` | `{text}` | `{mode:"inbox", inboxId}`（worker 用 `zcode_bridge_inbox` 领取） |
| POST | `/review` | `{cwd?, diff?, focus?, timeoutSec?, waitSec?}` | `{taskId, timedOut, task}` |

超时模型：`maxDurationSec`（默认 3600s）+ `idleTimeoutSec`（默认 600s，下限 300s）；达 80% 或 deadline 时若任务最近 120s 内有活动（hook / bridge.notify / session 心跳 / 进程输出 / 日志），自动延长 `max(300s, 当前跨度×50%)`，最多 4 次，并发 `task.auto_extended` 事件；否则发 `task.soft_timeout` 或按 `deadline`/`idle` 终止。超时任务保留 `sessionId`、`reason`、`resumable`、`partial:{changedFiles,lastText,textParts}`、`providerHint`。

任务对象关键字段：`id, status(queued|running|succeeded|failed|timeout|cancelled), kind, prompt, cwd, lane, mode, resume, sessionId, response, turnResponses, usage, projection, eventCount, durationMs, exitCode, error, commit, createdAt, startedAt, finishedAt`。

`diff` 取值：`"git"`（网关在 cwd 执行 `git diff HEAD`）、`"@<file>"`（读文件）、其余按字面 diff 文本；省略则由审查者自行 `git diff`。

### 1.3 共享工作区

| 方法 | 路径 | 参数 | 响应 |
|---|---|---|---|
| GET | `/fs/read` | `path, offset(行,1起), limit` | `{path,size,sha256,totalLines,offset,limit,truncated,content}` |
| POST | `/fs/write` | `{path, content, mode:overwrite|append|create, dryRun?}` | `{path,mode,dryRun,bytesBefore,bytesAfter,sha256}` |
| GET | `/fs/list` | `path` | `{path,entries:[{name,type,size,mtime}]}` |
| GET | `/fs/grep` | `pattern, path?, max?, ignoreCase=1` | `{pattern,hits:[{file,line,text}],truncated}` |
| POST | `/exec` | `{command, cwd?, timeoutSec?, maxBytes?}` | `{cwd,code,stdout,stderr,timedOut,truncated,durationMs}` |

路径解析：相对路径基于共享工作区；绝对路径必须在工作区内（`ZCODE_BRIDGE_ALLOW_OUTSIDE=1` 可放开）。

### 1.4 会话（ZCode Protocol）

| 方法 | 路径 | 请求 | 说明 |
|---|---|---|---|
| GET | `/sessions` | `?workspace=&limit=` | 调 `session/list` |
| GET | `/sessions/:id` | `?limit=` | 调 `session/resume` 加载并返回 `messages` |
| POST | `/sessions/:id/act` | `{action, payload}` | action ∈ `resume/fork/compact/close/setModel/setMode/setThoughtLevel/goal/send` |

`payload` 示例：`{mode:"yolo"}`、`{model:"..."}`、`{content:"继续"}`、`{objective:"..."}`。

### 1.5 技能 / MCP

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/skills` | `zcode skills list --json` + `zcode commands list --json` |
| POST | `/skills/invoke` | `{name, args?, cwd?, mode?, timeoutSec?}` → 以 `/<name> <args>` 作为 prompt 起任务 |
| GET | `/mcp` | 读 `~/.zcode/cli/config.json` 的 `mcp.servers` |
| GET | `/mcp/tools` | `?server=` → MCP `tools/list` |
| POST | `/mcp/call` | `{server, tool, args}` → MCP `tools/call`（stdio 或 HTTP 服务器） |

### 1.6 双向通道

| 方法 | 路径 | 请求 | 说明 |
|---|---|---|---|
| POST | `/asks` | `{taskId?, sessionId?, question, options?, timeoutSec?}` | 创建提问并**阻塞等待**回答；返回 `{askId, answer, timedOut}` |
| GET | `/asks` | — | 列出 pending 提问 |
| GET | `/asks/:id` | — | 提问详情 |
| POST | `/asks/:id/answer` | `{answer}` | A 端回答，唤醒阻塞方 |
| POST | `/inbox` | `{taskId?, sessionId?, text, kind?}` | A→B 投递消息 |
| GET | `/inbox` | `?taskId=&sessionId=&drain=1` | 列出未读；`drain=1` 标记已读 |
| POST | `/peers/register` | `{name, tools:[{name,description,inputSchema}]}` | A 端声明可被 B 端调用的 peer 工具 |
| GET | `/peers` | `?peer=` | 列出 peer + pending 调用 |
| GET | `/peers/pending` | `?peer=` | A 端 `poll` 领取调用请求 |
| POST | `/peers/result` | `{id, result?, error?}` | A 端 `respond` 回结果 |
| POST | `/peers/call` | `{peer, tool, args?, timeoutSec?}` | B 端发起反向委派并等待结果 |

### 1.7 事件

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/events` | `?since=<seq>&limit=&taskId=` → `{seq, events:[...]}` |
| POST | `/events` | `{type, taskId?, sessionId?, data}` 注入事件（钩子 / B 端 notify 用） |
| GET | `/stream` | SSE：`event: <type>\ndata: <json>\n\n`，每 15s `: ping` |

事件结构：`{seq, ts, type, taskId?, sessionId?, data?}`。
事件类型：`task.created|task.started|task.finished|task.failed|task.cancelled`、`bridge.notify|bridge.ask|bridge.ask.answered`、`hook.SessionStart|hook.UserPromptSubmit|hook.PreToolUse|hook.PostToolUse|hook.Stop`、`peer.registered|peer.call|peer.result`、`inbox.push`、`fs.write`、`exec`、`session.act`。

## 2. MCP 接口

- 传输：stdio（默认）或 Streamable HTTP（`--http 127.0.0.1:4800`，端点 `POST/GET/DELETE /mcp`，`Mcp-Session-Id` 头）。
- 协议版本：`2025-06-18`（按客户端请求回显）。
- 方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
- `tools/call` 返回 `{content:[{type:"text",text:"<JSON>"}], structuredContent:<对象>, isError}`。
- A 端 19 工具见 README；B 端 8 工具见 `zcode-plugin/mcp/bridge-server.mjs`。

## 3. ZCode Protocol（`zcode app-server`）实测接口（0.17.1）

帧格式：一行一个 JSON，**无 `jsonrpc` 字段**。

- 客户端 → 服务端：`{"id":1,"method":"session/list","params":{}}`
- 服务端 → 客户端响应：`{"id":1,"result":{...}}` 或 `{"id":1,"error":{"code":-32602,"message":"..."}}`
- 通知：`{"method":"session/lifecycle/changed","params":{...}}`
- 服务端 → 客户端**请求**：`{"id":"server-1","method":"session/requestRuntimePreferences","params":{...},"trace":{...}}`，客户端必须回 `{"id":"server-1","result":{...}}`

### 3.1 已使用的方法

| 方法 | 参数 | 返回 / 说明 |
|---|---|---|
| `runtime/capabilities` | `{}` | `{sessionWorkspaceRouting, independentPlanState, historyFirst, sessionDirectorySource, residentRowsRange, genUiContext}` |
| `session/list` | `{}` | `{sessions:[{sessionId,title,status,mode,workspace:{workspacePath,workspaceKey},updatedAt,...}]}` |
| `session/resume` | `{sessionId}` | `{messages:[...]}`（同时把会话置为 active） |
| `session/read` | `{sessionId}` | 需先 resume；返回 `{messages}` |
| `session/send` | `{sessionId, content}` | 向活动会话发送输入 |
| `session/setMode` | `{sessionId, mode}` | mode ∈ `plan|build|edit|yolo|guarded|auto` |
| `session/setModel` | `{sessionId, model}` | 切换模型 |
| `session/setThoughtLevel` | `{sessionId, ...}` | 思考等级 |
| `session/fork` | `{sessionId, ...}` | 分叉会话 |
| `session/compact` | `{sessionId, ...}` | 压缩上下文 |
| `session/goal` | `{sessionId, ...}` | 设置会话目标 |
| `session/close` | `{sessionId}` | 关闭会话 |
| `session/create` | `{workspace:{workspacePath, workspaceKey}}` | 创建会话 |
| `mcp/list` | `{}` | ZCode 侧 MCP 列表 |
| `skills/referenceCatalog` / `plugins/referenceCatalog` | `{}` | 技能 / 插件目录 |

### 3.2 服务端反向请求（网关自动应答，可覆写）

| 方法 | 网关默认应答 |
|---|---|
| `session/requestRuntimePreferences` | `{nativeSearchEnhancementsEnabled:false}` |
| `interaction/requestPermission` | `{optionId:"deny", freeText:"denied by zcode-collab default policy"}` |
| `interaction/requestUserInput` | `{action:"decline"}` |
| `interaction/requestProviderRuntimeHeaders` | `{}` |
| `interaction/requestOfficialMcpAuthHeaders` | `{}` |
| `interaction/browserList` / `interaction/browserExecute` | `{}` |

自定义：`new ZcodeAppServer({ onServerRequest: async (method, params) => ({...}) })`，返回 `undefined` 时回退到默认表。

### 3.3 无头 CLI（任务执行）

```
node zcode.cjs -p "<prompt>" --cwd <dir> --mode <plan|build|edit|yolo|guarded> --json
     [--resume sess_xxx] [--attach <file>]... [--target "<goal>"]
     [--workflow-mode disabled|onDemand|alwaysOn] [--surface terminal|desktop]
```

成功时输出结果 JSON（实测 0.17.1 两种形态、可能走 stdout 或 stderr），网关两种都解析：
1. 单行紧凑：`{"type":"result","sessionId":"sess_...","response":"...","usage":{...},...}`
2. 多行美化：`{"sessionId":"sess_...","traceId":"...","turnId":"...","response":"...","usage":{...},"eventCount":N,"projection":{...}}`（无 `type` 字段）

```json
{
  "type": "result",
  "sessionId": "sess_...",
  "traceId": "...",
  "turnId": "...",
  "response": "<最终回答>",
  "turnResponses": ["..."],
  "usage": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } },
  "eventCount": 12,
  "projection": { "status": "...", "turnCount": 1, "totalTokenCount": 0, "contextUsed": 0, "contextWindow": 0 }
}
```
解析实现：`gateway/worker.mjs` `extractJsonObjects()` + `parseResult(stdout, stderr)`（括号配平的 JSON 对象提取，不依赖单行）。

## 4. 钩子事件

`zcode-plugin/hooks/hooks.json` 注册 5 个事件，`bridge-hook.mjs <Event>` 读 stdin JSON 并 POST 到 `/events`：

```json
{
  "type": "hook.PreToolUse",
  "taskId": "<ZCODE_BRIDGE_TASK_ID 或 null>",
  "sessionId": "<session_id>",
  "data": { "session_id": "...", "cwd": "...", "tool_name": "Bash", "toolInput": { "command": "ls -la" } }
}
```
