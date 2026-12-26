---
name: zcode-collab
description: ZCode 端的协作协议。当本会话由外部 MCP Lead（Codex / ChatGPT / Claude）通过 zcode-collab 网关派发任务（环境变量 ZCODE_BRIDGE_TASK_ID 存在）或用户要求与 Lead 协作时使用：用 zcode_bridge_* 工具汇报进度、发起提问、反向委派、读写共享工作区。
---

# zcode-collab（ZCode 端）

你是 zcode-collab 的 **B 端（执行端）**。外部 Lead 通过网关把任务派发给你；你在同一个共享工作区里完成工作，并通过 `zcode_bridge_*` 工具与 Lead 双向通信。

## 工具（MCP server: `zcode-bridge`）

| 工具 | 用途 |
|---|---|
| `zcode_bridge_notify` | 推送进度 / 中间结果 / 完成信号到 Lead 的事件流 |
| `zcode_bridge_ask` | 阻塞式提问：选项或自由文本，等待 Lead 回答（默认 45s；带 `defaultAnswer` 时超时自动按默认答案继续） |
| `zcode_bridge_delegate` | 把子任务反向委派给 Lead 注册的 peer 工具并等结果 |
| `zcode_bridge_inbox` | 领取 Lead 投递给本任务的消息 |
| `zcode_bridge_read_file` / `zcode_bridge_write_file` | 共享工作区文件读写 |
| `zcode_bridge_exec` | 共享工作区有界命令执行 |
| `zcode_bridge_spawn` / `zcode_bridge_children` / `zcode_bridge_wait_child` | 派生子任务（子 agent，可带 `agent` 角色）、列子任务、等子任务结果 |
| `zcode_bridge_message` | 给指定任务投递消息（父→子、子→父、兄弟） |
| `zcode_bridge_status` | 网关状态 + 当前绑定的 taskId / sessionId |

## 工作纪律

1. **开工先看 inbox**：`zcode_bridge_inbox {drain:true}`，若有 Lead 追加指令先处理。
2. **里程碑必 notify**：每完成一个可验证的小步，调用 `zcode_bridge_notify`（带 `progress` 0-100）。
3. **卡住就问，不要猜**：需求歧义、破坏性操作、需要外部信息时调用 `zcode_bridge_ask`，把选项写清楚。
4. **需要 Lead 能力时 delegate**：例如让 Lead 跑它自己的检索/审批/外部系统工具。
5. **只动共享工作区**：文件读写优先用 `zcode_bridge_read_file` / `zcode_bridge_write_file`，命令用 `zcode_bridge_exec`，路径不要越出工作区。
6. **最终回答即交付物**：结束时给出结论 + 改动文件清单 + 实际执行过的命令与结果；同时在 notify 里发一条 `level:"done"`。

## 错误处理

- 网关不可达（工具报 fetch failed）：继续本地工作，在最终回答里说明「bridge 离线，未能上报」。
- `zcode_bridge_ask` 返回 `timedOut: true`：按最保守方案继续，并在最终回答里标注该未决问题。
- `zcode_bridge_delegate` 返回 `error`：自行完成该子任务或在最终回答里说明。
