# 双端能力全表

约定：**A 端** = Lead（外部 MCP 客户端）；**B 端** = ZCode（执行端）。
实现位置：A 端 `mcp/zcode-mcp.mjs`，B 端 `zcode-plugin/mcp/bridge-server.mjs`，网关 `gateway/zcode-bridge.mjs`。

## 1. A 端（Lead）能力

| 能力 | MCP 工具 | 关键参数 | 网关端点 | 实现 |
|---|---|---|---|---|
| 健康检查 / 能力探测 | `zcode_status` | — | `GET /status` | `zcode-bridge.mjs` |
| 网关进程管理 | `zcode_gateway` | `action(status|start|stop|restart), waitMs` | 客户端直连 / `POST /gateway/stop` | `launcher.mjs` |
| 下发任务 | `zcode_task` | `prompt, title, cwd, lane, mode, resume, attach, target, workflowMode, commit, timeoutSec, idleTimeoutSec, wait, waitSec, freshSession, noDigest, refreshDigest, parentTaskId, agent, maxDepth, tokenBudget, idempotencyKey, resultJson` | `POST /tasks` | `worker.mjs` |
| 查任务 | `zcode_task_status` | `taskId` | `GET /tasks/:id` | `store.mjs` |
| 列任务 | `zcode_task_list` | `status, lane, limit` | `GET /tasks` | `store.mjs` |
| 取消任务 | `zcode_task_cancel` | `taskId, cascade` | `POST /tasks/:id/cancel` | `worker.mjs` |
| 事件驱动等待 | `zcode_wait` | `taskId, since, timeoutSec<=30` | `GET /tasks/:id/wait` | `zcode-bridge.mjs` |
| 延长超时 | `zcode_task_extend` | `taskId, addSec` | `POST /tasks/:id/extend` | `worker.mjs` |
| 追加指令 | `zcode_task_steer` | `taskId, text` | `POST /tasks/:id/steer` | `zcode-bridge.mjs` |
| 独立审查 | `zcode_review` | `cwd, diff(git|@file|text), focus, timeoutSec` | `POST /review` | `worker.mjs` |
| 读文件 | `zcode_read_file` | `path, offset, limit` | `GET /fs/read` | `fs-ops.mjs` |
| 写文件 | `zcode_write_file` | `path, content, mode, dryRun` | `POST /fs/write` | `fs-ops.mjs` |
| 执行命令 | `zcode_exec` | `command, cwd, timeoutSec` | `POST /exec` | `exec.mjs` |
| 会话列表 | `zcode_session list` | `workspace, limit` | `GET /sessions` | `zcode-driver.mjs` |
| 会话读取 | `zcode_session read` | `sessionId, limit` | `GET /sessions/:id` | `zcode-driver.mjs` |
| 会话动作 | `zcode_session <act>` | `action + payload`（resume/fork/compact/close/setModel/setMode/setThoughtLevel/goal/send） | `POST /sessions/:id/act` | `zcode-driver.mjs` |
| 技能 / 命令列表 | `zcode_skill list` | — | `GET /skills` | `zcode-bridge.mjs` |
| 调用技能 / 命令 | `zcode_skill invoke` | `name, args, cwd, timeoutSec` | `POST /skills/invoke` | `worker.mjs` |
| 列出 ZCode MCP | `zcode_mcp list` | — | `GET /mcp` | `zcode-mcp.mjs` |
| 查看 MCP 工具 | `zcode_mcp tools` | `server` | `GET /mcp/tools` | `zcode-mcp.mjs` |
| 调用 MCP 工具 | `zcode_mcp call` | `server, tool, args` | `POST /mcp/call` | `zcode-mcp.mjs` |
| 处理 B 端提问 | `zcode_ask` | `action(list|status|answer), askId, answer` | `GET/POST /asks*` | `store.mjs` |
| 读事件流 | `zcode_events` | `since, limit, waitSec` | `GET /events` / SSE `/stream` | `store.mjs` |
| A 端 peer 能力 | `zcode_peer` | `action(register|list|poll|respond|call), name, tools, peer, tool, args, requestId, result` | `POST /peers/register`、`GET /peers`、`GET /peers/pending`、`POST /peers/result`、`POST /peers/call` | `store.mjs` |
| A→B 消息 | `zcode_inbox send` | `taskId, sessionId, text, kind` | `POST /inbox` | `store.mjs` |
| 查看未读消息 | `zcode_inbox list` | `taskId, sessionId, drain` | `GET /inbox` | `store.mjs` |

## 2. B 端（ZCode）能力

| 能力 | 工具 / 钩子 | 参数 | 网关端点 |
|---|---|---|---|
| 进度通知 | `zcode_bridge_notify` | `message, level(info|warn|error|done), progress, data` | `POST /events`（`bridge.notify`） |
| 阻塞提问 | `zcode_bridge_ask` | `question, options[], timeoutSec` | `POST /asks` |
| 反向委派 | `zcode_bridge_delegate` | `peer, tool, args, timeoutSec` | `POST /peers/call` |
| 领消息 | `zcode_bridge_inbox` | `drain` | `GET /inbox` |
| 读文件 | `zcode_bridge_read_file` | `path, offset, limit` | `GET /fs/read` |
| 写文件 | `zcode_bridge_write_file` | `path, content, mode, dryRun` | `POST /fs/write` |
| 执行命令 | `zcode_bridge_exec` | `command, cwd, timeoutSec` | `POST /exec` |
| 状态 / 绑定信息 | `zcode_bridge_status` | — | `GET /status` |
| 派生子任务 | `zcode_bridge_spawn` | `prompt, title, agent, mode, cwd, tokenBudget` | `POST /tasks`（带 parentTaskId） |
| 查看子任务 | `zcode_bridge_children` | — | `GET /tasks/:id/children` |
| 等待子任务 | `zcode_bridge_wait_child` | `taskId, timeoutSec, since` | `GET /tasks/:id/wait` |
| 任务间消息 | `zcode_bridge_message` | `taskId, text` | `POST /inbox` |
| 会话开始 | hook `SessionStart` | stdin JSON | `POST /events`（`hook.SessionStart`） |
| 用户提交 prompt | hook `UserPromptSubmit` | stdin JSON | `POST /events`（`hook.UserPromptSubmit`） |
| 工具调用前 | hook `PreToolUse` | `tool_name, tool_input` | `POST /events`（`hook.PreToolUse`） |
| 工具调用后 | hook `PostToolUse` | `tool_name, tool_input` | `POST /events`（`hook.PostToolUse`） |
| 回合结束 | hook `Stop` | stdin JSON | `POST /events`（`hook.Stop`） |
| 系统通知 | 斜杠命令 | `/zcode-collab` | `status|inbox|notify <msg>|ask <q>` | 走 B 端工具 |
| 协作协议 | skill `zcode-collab` | 自动注入上下文 | — |
| 执行子 agent | agent `zcode-bridge` | `Agent(subagent_type:"zcode-bridge")` | — |

## 3. 对称性对照

| 能力 | A 端入口 | B 端入口 |
|---|---|---|
| 发消息 | `zcode_inbox send` | `zcode_bridge_notify` |
| 要决策 | `zcode_ask answer`（应答方） | `zcode_bridge_ask`（发起方） |
| 跨端调用 | `zcode_peer call`（调 B）/ `zcode_peer poll+respond`（被 B 调） | `zcode_bridge_delegate` |
| 读 / 写文件 | `zcode_read_file` / `zcode_write_file` | `zcode_bridge_read_file` / `zcode_bridge_write_file` |
| 执行命令 | `zcode_exec` | `zcode_bridge_exec` |
| 看状态 | `zcode_status` | `zcode_bridge_status` |
| 看事件 | `zcode_events` / SSE | hooks 自动上报 |
| 会话控制 | `zcode_session` | `/zcode-collab`、skill、agent |
| 任务生命周期 | `zcode_task*` | 由网关注入 `ZCODE_BRIDGE_TASK_ID` 绑定 |

## 4. 协议级（ZCode Protocol app-server）能力

| 类别 | 方法 |
|---|---|
| 会话 | `session/create`、`session/resume`、`session/list`、`session/read`、`session/messages`、`session/events`、`session/send`、`session/stop`、`session/fork`、`session/compact`、`session/goal`、`session/close`、`session/setModel`、`session/setThoughtLevel`、`session/setMode`、`session/cancelBackgroundTask`、`session/subscribe`、`session/debug`、`session/subagents` |
| 运行时 | `runtime/capabilities`、`session/lifecycle/getState`、`session/lifecycle/ensureReady`、`session/lifecycle/stop`、`session/lifecycle/restart` |
| 工作区 | `workspace/readPresentation`、`workspace/hooks/trustGrant`、`workspace/mcp/trust`、`workspace/updateInteractionPreferences`、`workspace/updateModelIoPreferences`、`workspace/updateOffPeakToolPolicy`、`workspace/updateDynamicWorkflowPolicy`、`workspace/generateText` |
| MCP | `mcp/list`、`mcp/readResource`、`mcp/uiOpenInstance`、`mcp/uiCallTool`、`mcp/uiSampling`、`mcp/uiListResources` 等 |
| 插件 / 技能 | `plugins/list`、`plugins/referenceCatalog`、`skills/referenceCatalog`、`plugins/setEnabled` 等 |
| 工作流 | `workflows/list`、`workflows/get`、`workflows/runs`、`workflows/save`、`workflows/delete` |
| 交互（服务端→客户端） | `interaction/requestPermission`、`interaction/requestUserInput`、`interaction/requestProviderRuntimeHeaders`、`interaction/requestOfficialMcpAuthHeaders`、`interaction/browserList`、`interaction/browserExecute` |
| 其它 | `provider/refreshRegistry`、`provider/updateAccountConfig`、`provider/testModelConnectivity`、`usage/stats`、`session/usage`、`offPeak/create`、`offPeak/list`、`automation/*`、`process/childProcesses`、`process/networkCapture` |

当前网关已封装：会话（list/read/resume/send/fork/compact/close/setModel/setMode/setThoughtLevel/goal）、`runtime/capabilities`、MCP（list/tools/call，直连 MCP server）、技能/命令（CLI）、交互（默认应答 + `onServerRequest` 可覆写）。其余方法可按 `ZcodeAppServer.request(method, params)` 直接调用扩展。
