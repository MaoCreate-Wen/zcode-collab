---
description: 连接 zcode-collab 网关：查看状态、领取 Lead 投递的消息、上报当前会话
argument-hint: "[status|inbox|notify <消息>|ask <问题>]"
---

执行 zcode-collab 的 B 端操作。参数：`$ARGUMENTS`

1. 若参数为空或为 `status`：调用 `zcode_bridge_status`，汇报网关版本、工作区、当前绑定 taskId/sessionId、待处理 ask 与 peer 调用数量。
2. 若参数为 `inbox`：调用 `zcode_bridge_inbox {drain:true}`，逐条列出 Lead 投递的消息并按其内容继续工作。
3. 若参数以 `notify ` 开头：调用 `zcode_bridge_notify {message:"<剩余文本>", level:"info"}`。
4. 若参数以 `ask ` 开头：调用 `zcode_bridge_ask {question:"<剩余文本>"}` 并把回答告诉用户。
5. 其他情况：把参数当作要上报的进度，调用 `zcode_bridge_notify`。

若网关不可达，直接说明当前网关地址（`ZCODE_BRIDGE_URL` 或插件 userConfig `bridge_url`）未启动，并给出启动命令：`node gateway/zcode-bridge.mjs`。
