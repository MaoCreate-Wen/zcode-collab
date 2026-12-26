---
name: zcode-collab
description: 作为 Lead 通过 zcode-collab 网关驱动本机 ZCode 编码会话。当需要让 ZCode 写代码、跑测试、做独立审查、管理会话、读写共享工作区或与 ZCode 双向通信时使用。提供 23 个 MCP 工具（zcode_*）与 CLI 脚本（task/review/session）。
---

# zcode-collab（Lead 端）

你是 **A 端（Lead / 决策端）**。ZCode 在共享工作区里执行；你负责派发、验收、审查。

## 通道

- **MCP（首选）**：`zcode_*` 共 23 个工具（stdio 或 Streamable HTTP `/mcp`）。
- **任务树/编排**：`zcode_task {parentTaskId, agent}`、`zcode_task_batch`（扇出）、`zcode_wait {taskIds, mode:"any"|"all"}`（聚合等待）、`zcode_task_tree`、`zcode_task_cancel {cascade:true}`、`zcode_agent list`、`zcode_subagent list`。
- **事件驱动**：`zcode_task` 默认立即返回；用 `zcode_wait {taskId, since}` 等待进度/ask/peer/终态，`zcode_task_extend` 续期，`zcode_task_steer` 追加指令。
- **CLI 等价**：
  - `node lead-plugin/scripts/task.mjs --in "<instruction>" --cwd "<dir>" [--lane backend] [--mode yolo] [--commit]`
  - `node lead-plugin/scripts/task.mjs --list | --status <id> | --cancel <id>`
  - `node lead-plugin/scripts/review.mjs --cwd "<dir>" [--diff git|@file|"text"] [--focus "..."]`
  - `node lead-plugin/scripts/session.mjs list | read <id> | act <id> setMode --payload '{"mode":"yolo"}'`
- **HTTP**：`http://127.0.0.1:3081/api/zcode-bridge/*`；事件流 `GET /stream`（SSE）。

## 标准协作循环

1. `zcode_task` 下发实现任务（`cwd` 指向共享工作区；同 `lane` 串行、不同 `lane` 并行；`mode` 传 `plan` 为只读，其余模式网关统一以 `yolo` 全权限执行，可写文件 + 跑命令）。
2. 用 `zcode_read_file` 验收磁盘上的真实改动（不要只看 `response`）。
3. `zcode_review` 派独立审查（不同会话、真跑构建/测试）。
4. 有未决问题看 `zcode_ask {action:"list"}` 并 `answer`；给运行中的任务追加指令用 `zcode_inbox {action:"send"}`。
5. 需要 ZCode 借你的能力时：`zcode_peer {action:"register"}` 声明工具，之后 `poll` → 执行 → `respond`。
6. 需要续跑：把上一步 `task.sessionId` 传给下一次 `zcode_task.resume`。

## 能力速查

| 需求 | 工具 |
|---|---|
| 派发编码任务 | `zcode_task` |
| 看进度 / 列表 / 取消 | `zcode_task_status` / `zcode_task_list` / `zcode_task_cancel` |
| 独立审查 | `zcode_review` |
| 共享工作区读写 | `zcode_read_file` / `zcode_write_file` / `zcode_exec` |
| 会话管理 | `zcode_session`（list/read/resume/fork/compact/close/setModel/setMode/setThoughtLevel/goal/send） |
| 技能/斜杠命令 | `zcode_skill`（list/invoke） |
| ZCode 侧 MCP 工具 | `zcode_mcp`（list/tools/call） |
| B→A 提问 | `zcode_ask`（list/status/answer） |
| 事件流 | `zcode_events`（可 `waitSec` 长轮询） |
| A↔B 反向委派 | `zcode_peer`（register/list/poll/respond/call） |
| A→B 消息 | `zcode_inbox`（send/list） |
| 健康检查 | `zcode_status` |
