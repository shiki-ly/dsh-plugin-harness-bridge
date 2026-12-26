# Harness Bridge 协议（P0–P7 / v0.13.0）

默认端点：`ws://<host>:3085/ws/mobile`。管理面板与 `/api/*` 只绑 `127.0.0.1`。

## 1 传输与鉴权

- WebSocket 子协议：`dsh-mobile-v1` + `dsh-pair.<code>`（首次配对）或 `dsh-auth.<token>`。
- 也接受 `Authorization: Bearer <token>`。
- 设备头：`X-DSH-Device-ID`（安装级 UUID）、`X-DSH-Device-Platform`（可选）。
- token 256-bit，只在配对回执里下发一次；服务端只存 `sha256(token + salt)`。
- 吊销立即关闭该设备所有连接，旧 token 失效。
- WebSocket 握手协商 `permessage-deflate`（v0.13.0）：仅压缩大于 1 KB 的帧；不提供该扩展的客户端（如 iOS `URLSession`）按未压缩收发，行为不变。公网慢链路上文本类流帧通常缩到 1/3～1/5。

## 2 配对载荷（二维码/配对串，`version: 2`）

```json
{
  "version": 2,
  "publicUrl": "ws://192.168.5.3:3085/ws/mobile",
  "pairingCode": "<one-time>",
  "expiresAt": 1787112000000,
  "gatewayId": "<stable uuid>",
  "gatewayName": "MacBook",
  "endpoints": ["ws://192.168.5.3:3085/ws/mobile", "ws://127.0.0.1:3085/ws/mobile"],
  "scopesOffered": ["talk", "decide", "files.read", "notify"],
  "bridgeVersion": "0.8.0"
}
```

## 3 核心帧（`dsh-mobile-v1`）

### 3.1 服务端推送

| `kind` | 说明 |
|---|---|
| `paired` | 配对成功，含一次性 token、device、gatewayId/Name、scopes |
| `hello` | `protocol: 3`、`dshVersion`、`historyFormatVersion`、`capabilities`、`hbMethods`、`scopes` |
| `sessions` | 会话摘要列表 |
| `session-created` | 新建会话回执（含 `requestId`、`agentPreset`） |
| `subscribed` | 订阅回执（含 `subscriptionId`、`streamId`） |
| `sent` | 消息已入队（`mode: queue|steer`） |
| `history` | 历史分页（`cursor`、`events`、`hasMore`、`nextBeforeSeq`） |
| `session-snapshot` | 订阅开场快照；v0.13.0 起 `mode: full\|delta`，delta 附 `fromSeq` 且 `events` 只含 `seq > fromSeq` 的缺口 |
| `event` | 持久会话事件（`seq`、`time`、`event`） |
| `assistant-stream` | 临时流式帧（不持久）；合批窗口内只有一帧时保持此形状 |
| `assistant-stream.batch` | 合批流帧（v0.13.0）：`frames[]` 为按序应用的多个流帧，见 §3.3 |
| `stream-backlog` | 积压通知（v0.13.0）：lossy 订阅的实时流帧已开始丢弃，视图出现空洞 |
| `stream-resync` | 积压已排空（v0.13.0，含 `dropped` 计数）；客户端应重新 `subscribe`（带自己的 `afterSeq`）取新基线 |
| `session-stream-reset` | 跟随流结束/需要重订阅 |
| `session-cancelled` | 停止回执 |
| `approval-requested` / `approval-resolved` | 审批通道 |
| `question-requested` / `question-resolved` | 问答通道 |
| `files.changed` | watch 事件（`watchId`、`workspaceId`、`path`、`change`、`exists`、`version?`） |
| `run.output` | 命令输出增量（`runId`、`chunks[{at, channel, text, gapBefore?}]`、`next`、`lossy`） |
| `run.state` | 命令结束（`runId`、`status`、`exitCode`、`signal`、`durationMs`）；run 视图含 `pid`（可能为 `null`） |
| `run.approval-requested` | 桌面逐条批准开启时，命令进入待批准队列（`approvalId`、`command`、`label`、`workdir`、`deviceName`、`requestedAt`、`expiresAt`） |
| `run.approval-resolved` | 队列决定（`approvalId`、`approved`、`actor`、`reason?`、`at`）；拒绝/超时/断线也会推 |
| `run.terminal.frame` | 终端帧（`attachmentId`、`sessionId`、`terminalId`、`frame`） |
| `run.terminal.ended` | attachment 结束（`attachmentId`、`sessionId`、`terminalId`） |
| `notify.raised` | 新通知（`notification` 完整条目、`at`）；只推给有 `notify` scope 的连接 |
| `notify.unread` | 连接建立时的未读数（`unread`） |
| `device.presence` | 设备上下线（`deviceId`、`deviceName`、`online`、`at`）；只推给 `control.read` |
| `scopes-updated` | 面板改权限后实时通知 |
| `pong` / `error` | 保活/错误 |

### 3.2 客户端请求

| `type` | 必需 scope | 说明 |
|---|---|---|
| `ping` | — | 回 `pong` |
| `hb` | 见 §4 | 扩展信封 |
| `sessions` | `talk` | 列出会话 |
| `session-create` | `talk` | 新建（`workspaceId` 或 `cwd`） |
| `subscribe` / `unsubscribe` | `talk` | 跟随/取消；`subscribe` 可选 `afterSeq`、`coalesce`/`coalesceMs`、`lossy`（§3.3） |
| `message` | `talk` | `sessionId` 可空=新建；`text`/`images`/`mode`/`clientTimeZone` |
| `history` | `talk` | `beforeSeq`/`maxMessages` |
| `session-cancel` | `talk` | 停止当前轮 |
| `approval-response` | `decide` | `outcome: allowed-once|rejected` |
| `question-answer` | `decide` | `answers[].id/selected/custom` |
| `question-cancel` | `decide` | 取消整批 |

越权：`{kind:"error", code:"forbidden", message, requestType, requiredScope}`，并写审计。

### 3.3 流式帧的合批、续订与积压降级（v0.13.0）

三个能力都是**订阅级可选**：不请求时保持逐帧直发的旧行为，老客户端无感。动机是公网
慢链路（Cloudflare 隧道）下逐 token 小帧的每帧代理开销，以及接收端追不上的积压。

- **合批**：`subscribe` 带 `coalesce: true`（用网关默认窗口 `streamCoalesceMs`，50 ms）
  或 `coalesceMs: <10..500>`。窗口内到达的多个流帧合并为一帧
  `{kind:"assistant-stream.batch", frames:[…]}`，客户端按序应用；窗口内只有一帧时
  仍按原 `assistant-stream` 形状发送。**任何其他帧（事件、审批、pong…）发出前都会
  先冲刷未决批次**，因此 `turn/end` 不会越过它所结束的 chunk。单批上限 64 帧。
- **断点续订**：`subscribe` 带 `afterSeq: <客户端已持有的最后事件 seq>`。快照能覆盖
  缺口时回 `mode:"delta"`（`events` 只含缺口，`fromSeq` 回显切点）；客户端的切点早于
  窗口起点、或 cursor 小于 `afterSeq`（会话可能已重建）时回 `mode:"full"` 完整快照。
  公网掉线重连的标准流程：带 `afterSeq` 重新 `subscribe` → 应用 delta → 流视图以本次
  快照的 `assistantStream` 基线为准。
- **积压降级（lossy）**：`subscribe` 带 `lossy: true`。发送队列积压超过
  `streamBacklogBytes`（默认 256 KB）时，网关丢弃后续实时流帧并推一帧
  `stream-backlog`；实时流是临时装饰，落盘正文走持久 `event` 通道，因此丢流帧不丢
  轮次内容。积压回落到 1/4 阈值以下时推 `stream-resync`（含 `dropped` 计数），客户端
  收到后应重新 `subscribe`（带自己的 `afterSeq`）取新基线。未开启 lossy 的订阅
  永不丢帧；持久事件帧在任何模式下都不丢弃。

## 4 `hb1` 扩展信封

```json
// 请求
{ "type": "hb", "id": "01J...", "method": "bridge.audit",
  "params": { "limit": 50 }, "idempotencyKey": "optional" }

// 成功
{ "kind": "hb.result", "id": "01J...", "result": {}, "serverTime": 1787112000000 }

// 失败
{ "kind": "hb.error", "id": "01J...",
  "error": { "code": "forbidden", "message": "设备未授予「control.read」权限", "retryable": false },
  "serverTime": 1787112000000 }
```

规则：

1. `id` 每条连接内唯一；迟到回执可直接忽略。
2. 未知方法 → `hb.error{code:"unsupported"}`，不断连。
3. 变更方法必须带 `idempotencyKey`；服务端 10 分钟内按
   `(deviceId, method, key)` 去重，重复请求回 `replayed: true` 与同一结果。
4. 每个结果带 `serverTime`。

### 已实现方法

| 方法 | scope | 说明 |
|---|---|---|
| `bridge.info` | —（已配对） | 网关信息、自身设备与 scopes、能力、方法表 |
| `bridge.audit` | `control.read` | `{limit, action, result, q, since}` |
| `bridge.devices` | `control.read` | 设备列表（无 token） |
| `bridge.devices.revoke` | `control.write` | 需幂等键；`{deviceId}` |
| `session.command` | `talk` | 需幂等键；`{sessionId, line}`；执行斜杠命令（会话需已由一次 turn 激活）；返回 `{matched, commandId, result}`；审计只记命令名 |
| `models.catalog` | `talk` | `{sessionId?}` → `{default, selection, providers[], failures[]}`；桌面端当前可路由的模型目录（provider 分组），带该会话的持久模型选择（`modelSelection.next ?? lastUsed`）；`default`/`selection` 为 `{provider, model, reasoningEffort?}` |
| `session.selectModel` | `talk` | 需幂等键；`{sessionId, provider, model, reasoningEffort?}` → `{selected}`；与桌面模型选择器同一个 `session/selectModel` 调用，写入会话的 `model/selection` 事件并把选择存为桌面默认 |
| `workspace.list` | `files.read` | dsh Workspace 基线（`workspaceId/title/path/sessions`） |
| `session.attachment` | `files.read` | `{sessionId, attachmentId}` → `{attachment, data}`（base64）；只读、走同一份 `session/attachment`：宿主要先证明该会话日志引用过这张图才读附件库。手机镜像 dsh 会话图片的来源 |
| `session.files.read` | `files.read` | `{sessionId, path, offset?, maxBytes?}` → `{path, name, size, offset, bytes, nextOffset, data}`；`path` 必须是绝对路径且落在任一 dsh workspace 或该会话 cwd 内（realpath 复检，符号链接不能越界）；`nextOffset:null` 表示读完。512 KB/次，用于 `deliverables/presented` 交付件（PDF/HTML/svg/图片） |
| `files.stat` | `files.read` | `{workspaceId, path}` → 类型/大小/mtime/version |
| `files.list` | `files.read` | `{workspaceId, path?}` → 目录优先排序的条目（最多 500） |
| `files.read` | `files.read` | `{workspaceId, path, offset?, length?, encoding?}`；文本 256 KB / base64 512 KB，返回 `nextOffset` |
| `files.search` | `files.read` | `{workspaceId, query, path?, maxResults?, caseSensitive?}`；跳过 `node_modules/.git/dist/build` 与二进制 |
| `files.watch` | `files.read` | `{workspaceId, paths?}`；目录递归、文件只报自身；每连接 ≤8 个 watch、每 watch ≤32 路径 |
| `files.unwatch` | `files.read` | `{watchId}` → `{removed}` |
| `files.write` | `files.write` | 需幂等键；`{workspaceId, path, text, expectedVersion?, create?, force?}`；已有文件必须带版本 |
| `files.edit` | `files.write` | 需幂等键；`{workspaceId, path, oldString, newString, replaceAll?, expectedVersion}`；多处匹配需 `replaceAll` |
| `files.delete` | `files.write` | 需幂等键；`{workspaceId, path, recursive?}`；删除目录必须 `recursive:true` |
| `files.rename` | `files.write` | 需幂等键；`{workspaceId, from, to, overwrite?}`；默认不覆盖 |
| `files.upload.begin` | `files.write` | 需幂等键；`{workspaceId, path, size, sha256?, overwrite?}` → `{uploadId, chunkBytes, expiresAt}` |
| `files.upload.chunk` | `files.write` | 需幂等键；`{uploadId, offset, data}`（base64），必须顺序续传 |
| `files.upload.finish` | `files.write` | 需幂等键；`{uploadId, sha256?}`；校验后原子替换目标 |
| `files.upload.cancel` | `files.write` | 需幂等键；`{uploadId}` |
| `files.download.begin` | `files.read` | `{workspaceId, path}` → `{transferId, name, size, chunkBytes, sha256, expiresAt}`；文件 fd 固定 |
| `files.download.chunk` | `files.read` | `{transferId, offset, maxBytes?}` → `{offset, nextOffset, eof, data}`（base64） |
| `files.download.finish` | `files.read` | `{transferId}` → `{completed:true, sha256}`；释放 fd |
| `files.download.cancel` | `files.read` | `{transferId}` → `{cancelled}` |
| `git.status` | `git.read` | porcelain v2 + 分支 |
| `git.diff` | `git.read` | `{workspaceId, path?, staged?}`；unified 3，512 KB 截断 |
| `git.log` | `git.read` | `{workspaceId, limit?}`（1–100） |
| `git.revert` | `git.write` | 需幂等键；`{workspaceId, paths[]}`；逐条 `git checkout --`，未跟踪文件回 `reason:"untracked"` |
| `git.commit` | `git.write` | 需幂等键；`{workspaceId, message, paths?}`；尊重 hooks；无改动回 `committed:false` |
| `run.commands.start` | `run.command` | 需幂等键；`{workspaceId \| cwd, command, label?, env?, timeoutMs?, confirm:true}` → run 视图；`confirm` 必填。`commandApproval:"desktop"` 时先进入面板审批队列，拒绝/超时回 `run/approval-rejected` / `run/approval-timeout` |
| `run.commands.list` | `run.command` | 最近命令（新→旧，最多 20 条）；每条含 `pid`（未捕获为 `null`） |
| `run.commands.logs` | `run.command` | `{runId, from?, maxBytes?}` → `{chunks, next, earliest, lossy, status, exitCode, pid}`；环形缓冲 512 KB |
| `run.commands.ports` | `run.command` | `{runId, waitMs?}` → `{runId, pid, pids, ports:[{address,port,pids}], alive, supported, method, error}`；沿该 run 的进程树读 TCP LISTEN，`waitMs` ≤ 5000 |
| `run.commands.kill` | `run.command` | 需幂等键；`{runId}` → `{requested, status}` |
| `run.jobs.list` | `run.command` | `{sessionId}` → 宿主 `job/list` 的首帧（`{type:"rows", jobs[]}`） |
| `run.jobs.logs` | `run.command` | `{sessionId?, jobId, from?}` → `job/follow` 的下一段 `{chunks, next, lossy, waiting}`；不移动模型游标 |
| `run.jobs.kill` | `run.command` | 需幂等键；`{sessionId, jobId}` → `{outcome:"requested"\|"already-finished"}` |
| `run.terminal.list` | `run.terminal` | `{sessionId}` → 该会话的终端列表 |
| `run.terminal.shells` | `run.terminal` | `{sessionId}` → 宿主可发现的 shell（`{path,args,name}`） |
| `run.terminal.create` | `run.terminal` | 需幂等键；`{sessionId, cols?, rows?, shellPath?, title?, terminalId?}`；id 省略时服务端生成 |
| `run.terminal.rename` | `run.terminal` | 需幂等键；`{sessionId, terminalId, title}` |
| `run.terminal.close` | `run.terminal` | 需幂等键；`{sessionId, terminalId}`；同时关闭本连接上的 attachment |
| `run.terminal.attach` | `run.terminal` | `{sessionId, terminalId}` → `{attachmentId}`；随后推 `run.terminal.frame`（snapshot/output/state/ack） |
| `run.terminal.detach` | `run.terminal` | `{attachmentId}` → `{detached}`；abort 上游流并结束上行队列 |
| `run.terminal.input` | `run.terminal` | 需幂等键；`{attachmentId, data}` → `{accepted, sequence}`；服务端维护单调 sequence |
| `run.terminal.resize` | `run.terminal` | 需幂等键；`{attachmentId, cols, rows}` → `{accepted, sequence}` |
| `run.schedule.list` | `run.command` | `{sessionId?}`；有 sessionId 查该会话任务，否则查全机 `schedule/catalog` |
| `run.schedule.delete` | `run.command` | 需幂等键；`{sessionId, id}` |
| `run.schedule.update` | `run.command` | 需幂等键；`{sessionId, id, expected, title?, prompt?, change?}`，`expected` 为 `run.schedule.list` 观察到的完整记录 |
| `control.host` | `control.read` | 网关/宿主版本、CPU/内存/磁盘、会话数、服务探针 |
| `control.metrics` | `control.read` | `{range?: "1m"\|"5m"\|"15m"\|"1h"}` → 实时资源读数 + 时序（见 §8） |
| `control.logs.tail` | `control.read` | `{source?: "bridge"\|"audit", limit?}` |
| `control.plugins.list` | `control.read` | 合并 `pluginInventory` 与 `pluginManager`：`{managementAvailable, entries[], presets[], plugins[], bundles[]}`；`bundles[].rows[]` 是包挂载的条目（按 `entryId` 与 entries 连好运行状态） |
| `control.plugins.inspect` | `control.read` | `{spec, options?}`；安装前预检 |
| `control.plugins.install` | `control.write` | 需幂等键；`{spec, confirm:true, options?:{enabled?,saveExact?,registry?}}`；`approvedBuilds` 一律不转发 |
| `control.plugins.setEnabled` | `control.write` | 需幂等键；`{id, enabled}` |
| `control.plugins.setBundleEnabled` | `control.write` | 需幂等键；`{name, enabled}` |
| `control.plugins.remove` | `control.write` | 需幂等键；`{name, confirm:true}` |
| `control.models.list` | `control.read` | `{default, current, routableProviders, providers[], failures[]}` |
| `control.models.setDefault` | `control.write` | 需幂等键；`{provider, model, reasoningEffort?}`；写宿主 `agentDefaultModel` |
| `control.usage` | `control.read` | `{since?, refresh?, budgetMs?}` → `{generatedAt, complete, sessionsTotal, scannedSessions, pendingSessions, entries[], failures[]}`；逐条消息的 token 用量（见 §7） |
| `control.providers.list` | `control.read` | `{providers[], configurable[]}`；永不返回 API Key |
| `control.skills.list` | `control.read` | `{items:[{name, description, whenToUse?, path?, provider, source, modelInvocable, userInvocable}]}` |
| `control.settings.describe` | `control.read` | 脱敏的分层设置 + 桥的 `settingsWritable` 白名单 |
| `control.settings.update` | `control.write` | 需幂等键；`{ns, patch, expectedRevision?}`；只允许白名单键，否则 `control/settings-key-denied` |
| `control.devices.list` | `control.read` | 设备列表（无 token） |
| `control.audit.tail` | `control.read` | `{limit?, action?, result?, q?, since?}` |
| `notify.list` | `notify` | `{unreadOnly?, limit?}` → `{items[], unread}` |
| `notify.ack` | `notify` | 需幂等键；`{id}` → `{acked, unread}` |
| `notify.ackAll` | `notify` | 需幂等键；全部置读 |
| `notify.raise` | `notify` | 需幂等键；`{title, body?, level?, sessionId?}` → 条目 + `delivered` |

### P4 运行语义

- **命令**：必须给 `workspaceId` 或 `cwd`；`cwd` realpath 后必须落在某个 dsh 工作区内。
  启动要求 `confirm:true`，否则 `run/confirmation-required`。通过宿主 `ctx.shell` 执行，
  输出用非消费型偏移读取器进桥内环形缓冲（超出丢头并标 `lossy`），实时推 `run.output`，
  结束推 `run.state`。默认超时 10 分钟（可配、最长 30 分钟），超时按 kill 处理。
- **桌面逐条批准**：`commandApproval:"desktop"` 时，`run.commands.start` 先创建
  `run.approval-requested`（同时推给所有 `run.command` 连接），命令停在桥队列里，
  只有回环面板 `POST /api/approvals/:id/approve` 才执行；`deny`、120 秒超时或发起连接
  断开都会回 `run/approval-rejected` / `run/approval-timeout`。桥内命令不属于任何
  agent turn，宿主 approval waterfall 在 turn 外会直接抛错，因此不复用它。
- **端口探测**：启动时 bash 先把 `$$` 写入 `run-pids/<runId>.pid`；`run.commands.ports`
  用 `ps` 找该 pid 的后代，再依次尝试 `lsof -iTCP -sTCP:LISTEN`、`ss -ltnp`、
  `/proc/net/tcp{,6}` + `/proc/<pid>/fd`。`supported:false` 表示宿主没有可用探针；
  `alive:false` 表示命令已退出。宿主 `jobController` 不暴露 pid，所以没有 `run.jobs.ports`。
- **拒绝名单**：默认 `sudo`/`shutdown`/`reboot`/`halt`/`poweroff`/`mkfs` 按命令词匹配，
  以及 `rm -r*f /` 形式；命中回 `run/command-denied`。名单可在配置 `denyCommands` 调整。
- **host jobs**：只观察宿主已注册的 job；`job/follow` 是长流，`run.jobs.logs` 每次最多等
  4 帧/1.5 秒后断开，返回 `waiting:true` 表示暂无新输出。宿主 job 不暴露进程 id，
  因此没有 `run.jobs.ports`。
- **终端**：`attach` 打开一条宿主逻辑流并把客户端输入折成上行队列；`input`/`resize`
  的服务端 `sequence` 从 1 递增，宿主 ack 原样转发。连接断开、`detach`、`close` 都会
  abort 上游流。客户端不直接发送 sequence，避免多端竞态。
- **schedule**：`update` 是 compare-and-update，必须回传观察到的 `expected` 记录；
  不做本地重试合并。

### P5 控制语义

- `control.plugins.list` 的条目按白名单字段归一化；宿主缺 `pluginInventory` 时该能力不列出。
  `title`/`description` 取包的 `LocalizedText`
  （`locale/zh.json` 等）并**解析成纯字符串**：`zh` → `en` → 其他语言 → 空串，
  空串表示包没有声明显示名，客户端回落到包名。bundles 同样带 `title`（可缺）。
- `icon` 是包自己的图（宿主已合成的 `data:image/…` URL），随条目下发并受两级上限：
  单个 ≤ 64 K 字符、整次响应 ≤ 512 K 字符；超限或没有图时是空串（`hasIcon` 仍表示
  宿主有没有这张图），客户端回落自己的字形。
- `bundles[].rows[]` = `{rowId, moduleName, title, enabled, phase, entryId?}`。条目本身
  不带运行状态，bridge 用同一次 `pluginInventory.list` 的结果按 `entryId` 连上
  `enabled`/`fiberPhase`（与桌面 `packageView` 同一条连接），没有 `entryId` 或宿主
  里查不到的条目因此报 `enabled:false, phase:null`。`title` 先取行自己的 meta，再退
  回条目 meta。
- 安装/移除是**远程发起的高危动作**：除 `control.write` 外还要求 `confirm:true`；
  `options` 只接受 `enabled` / `saveExact` / `registry`，`approvedBuilds` 和
  `requestId` 被丢弃，脚本批准必须留在电脑上做。
- `control.settings.update` 默认全拒：`settingsWritable` 为空 → `control/settings-disabled`；
  逐键匹配 `ns.key`（支持 `ns.*`），未命中 → `control/settings-key-denied`（`data.denied[]`）。
  `describe` 里的 `secrets` 只报 `set` 布尔值，永不返回值。
- `control.host` 的磁盘读 `$HOME` 所在卷；CPU 用 `os.loadavg()`（Windows 恒为 0）。
- 变更动作：install/remove/setEnabled/setBundleEnabled/setDefault/settings.update 全部写审计。

### P6 通知语义

- 收件箱在桥的状态目录 `notify.json`（0600），默认最多 200 条，超出丢最旧；`ack` 只置读。
- `notify.raised` 只发给有 `notify` scope 的**在线**连接；离线设备上线时补 `notify.unread`。
  没有系统级远程推送。
- Agent 工具 `notify_phone` / `send_file_to_phone` 由插件注册到宿主工具表；`agentTools:false`
  可关。工具写入同一收件箱，`sessionId` 缺省用调用方会话。
- `send_file_to_phone` 只创建下载会话，不内联文件；通知的 `file` 字段带
  `workspaceId/path/sha256/transferId/expiresAt`，会话过期后客户端可用 `workspaceId+path`
  重新 `files.download.begin`。
- 设备上下线推 `device.presence`（只给 `control.read`）。

### P7 网络、mDNS 与面板发现（v0.7.0）

> v0.8.0 新增 `control.usage`（见 §7）；v0.9.0 新增 `control.metrics`（见 §8）；
> v0.10.0 新增托管 Cloudflare 隧道；**v0.11.0 新增连接路径与地址同步**（下方第三、四条）；
> v0.13.0 新增流式合批、积压降级与 `afterSeq` 续订（见 §3.3）。其余与 v0.7.0 相同。

- 绑定默认 `0.0.0.0:3085`；面板写入的 `lanHost`/`lanPort`/`publicUrl` 落
  `state.json`，优先级高于插件配置。面板只允许 `0.0.0.0`（所有网卡）或
  `127.0.0.1`（仅本机）两档绑定。
- `POST /api/network` 要 `confirm:true`：先返回新 `panelUrl`，再关闭旧监听并重建。
  失败会回滚设置并用旧地址重启；成功/失败都写审计。切换会断开所有在线设备。
- `POST /api/network/public-url`：`publicUrl` 只接受 `ws://` / `wss://`；非私网主机
  （非 loopback/RFC1918/`.local`）强制 `wss://`。配对载荷的 `publicUrl` 优先用它；
  没有公网地址且只有回环时留空，不把 `127.0.0.1` 当公网地址下发。
- **托管 Cloudflare 隧道（v0.10.0）**：`POST /api/network/tunnel`
  `{enabled?, mode?: 'quick'|'named', hostname?, token?, clearToken?}` →
  `{ok, tunnel, effectivePublicUrl}`；`POST /api/network/tunnel/restart` 只重启进程。
  `GET /api/network` 与 `/api/status.network` 增加 `tunnel`（状态/地址/日志尾/是否装好）
  与 `effectivePublicUrl`。**运行中的隧道地址优先于手填 `publicUrl`**：手填值可能是上次
  会话留下的死地址，隧道地址则是刚刚握手成功的那个。命名隧道的 token 写在
  `stateDir/tunnel-token`（0600），不进 `state.json`、不进日志、不进审计。
  隧道是**附加**通道：局域网监听不变，配对载荷的 `endpoints` 仍是「隧道地址 + 各网卡」；
  客户端按局域网优先、公网回退的顺序逐个尝试。`quick` 的主机名每次启动都变，变了之后
  旧配对串里的地址即失效（需要重新配对）；`named` 用固定域名不受影响。
- **连接路径（v0.11.0）**：`/api/status.clients[]` 增 `route` / `peer` / `endpoint`。
  `route` 在握手时判定：带 `cf-connecting-ip`（或非回环的 `x-forwarded-for`）为 `tunnel`，
  回环为 `local`，其余为 `lan`。判定顺序有意如此——cloudflared 也从 127.0.0.1 发起连接，
  先看回环会把所有公网设备错报成「本机」。`peer` 是隧道路径下的真实客户端地址，
  `endpoint` 是客户端实际拨的 URL（Host 头 + 转发协议还原）。设备记录同步保存
  `lastRoute` / `lastEndpoint`，面板据此把「上次走公网、而该地址已不在当前候选」的设备
  标成「地址可能已过期」。
- **地址同步（v0.11.0）**——配对不再冻结地址：
  - `hello` 增 `route`（本次走的哪条）与 `endpoints`（当前全部可达地址，公网优先）。
    老桥不发这两个字段，老客户端也会忽略未知字段。
  - 新推帧 `{kind:"gateway-endpoints", endpoints:[...], at}`：地址表变化时（隧道换域名、
    端口重建、网卡变化）沿**现有连接**下发；列表未变则不发。老客户端按既有规则忽略未知
    `kind`，不会报错。
  - 手机收到后替换本地地址表，下次重连按新表尝试（局域网仍优先）。这样「在家开着局域网
    时拿到新隧道地址」成为常态，出门不需要重新配对。注意：**正在走隧道的连接会随隧道
    重启一起断开**，所以这条推送服务的是「另一条路上还活着的手机」；隧道内设备只能等
    隧道重连后重新握手。
- **连接保活（v0.11.1 / v0.11.2）**：客户端每 25 秒发一次 `ping`、服务端回 `pong`；**连续两次
  收不到回执即判定半开连接死亡**（切网络不产生 close 事件，`send` 也会假装成功，pong 是唯一
  证据）。服务端每轮向所有连接发一次 WS 层 `ping`，**45 秒既没有入站帧也没有 `pong`** 即
  `terminate`（`clientIdleMs` 可配，测试可缩短到百毫秒级），清理走与真实断开相同的 close
  路径（presence / watch / 审批一并收）。空闲但活着的连接不会被误杀：pong 本身就是探针。
- **换网络重连（v0.11.2）**：同一设备建立新连接时，**旧连接立即被 `terminate`**——切网络后的
  新连接就是权威，面板与 presence 立刻翻转，不必等清扫。被拒绝的 upgrade（401/503）记日志
  （`via <route> from <peer>`），「手机到底有没有打到隧道」可以直接从日志判断。
  面板每 4 秒轮询，在线设备或隧道状态变化时重绘当前页；用户正在输入时不重绘。
- **面板发现**：端口改离 3085 后，额外起一个只绑 `127.0.0.1:3085` 的只读服务：
  `GET /__bridge` → `{panelUrl, gatewayId, bridgeVersion}`（带
  `Access-Control-Allow-Origin: *`）；`GET /` → 302 到真实面板并保留 `?theme` 查询串。
  它不代理任何 API，也不接受写操作。
- **mDNS**：`mdnsEnabled:true` 时广播 `_harness-bridge._tcp.local`：
  PTR → 实例名，SRV → `<hostname>.local:<port>`，TXT →
  `version=<bridge> id=<gatewayId> path=/ws/mobile mode=<mode>`，A → 各 IPv4 地址；
  TTL 120，启动突发 0/1/3 秒、之后 60 秒刷新，停止时发 TTL=0 goodbye。
  默认关闭；插件只广播，不代替客户端发现。

### P2/P3 路径与限额

- `path` 一律是 **工作区相对路径**；绝对路径、`..`、NUL 字节直接 `files/outside-workspace` /
  `files/invalid-path`。
- 解析会跟随已有链路的 symlink 并重新校验，链接指向工作区外同样拒绝。删除/重命名不跟随
  **末端** symlink，作用于链接本身。
- `files.list` 最多 500 条；`files.search` 最多 100 条结果 / 5000 个文件 / 单文件 1 MB / 深度 12；
  `git.diff` 最多 512 KB（`truncated: true`）。
- 文本写入单次最多 1 MB；上传默认单文件 32 MB、分块 256 KB、10 分钟无活动过期；
  下载默认单文件 256 MB、分块 256 KB、10 分钟无活动过期、最多 16 个并发会话。
- 读取类方法不记审计（与 PLAN §5.5 一致）；写入类（write/edit/delete/rename/upload.finish/
  upload.cancel/git.revert/git.commit）记审计，含目标、结果、字节数/校验和。上传分块不逐块记。

### P3 写入语义

- `files.write` 对已存在文件必须带 `expectedVersion`（`files.stat`/`files.read`/上一次写入返回）。
  缺失 → `files/version-required`；不匹配 → `files/version-conflict`（`data.currentVersion`）。
  `force:true` 是唯一的跳过方式。新文件需 `create:true`，父目录会随创建补齐。
- `files.edit` 是字面替换：0 次 → `files/no-match`；多次且未给 `replaceAll:true` →
  `files/ambiguous-match`（`data.occurrences`）。
- 两种写入都先写同目录临时文件再 `rename`，不会留下半截文件。
- `files.rename` 默认不覆盖；`overwrite:true` 只允许文件替换文件，目录一律先删除。
- 上传 `begin` 在目标已存在且 `overwrite!==true` 时回 `files/already-exists`；
  `chunk` 的 `offset` 必须等于已接收字节数（否则 `files/offset-mismatch`）；
  `finish` 校验大小与 sha256（`files/checksum-mismatch`）后才落盘。
- 上传是**顺序流**：断线后同一 `uploadId` 仍可续传（`offset` 用上次回执的 `received`），
  但会话 10 分钟无活动即过期（`files/upload-not-found`）；重发同一分块请复用同一个
  `idempotencyKey`，服务端会回放上次结果而不是重复写入。
- watch 事件按文件防抖（默认 200 ms）后推送；`files.changed` 的 `kind` 是帧类型，
  底层事件类型在 `change`（`rename` / `change`）。断线后需重新 `watch`，并拉一次 `stat` 校准。

## 5 scope 矩阵

| scope | 默认 | 范围 |
|---|---|---|
| `talk` | ✅ | 会话、消息、历史、订阅 |
| `decide` | ✅ | 审批、问答 |
| `files.read` | ✅ | P2/P3：浏览/预览/下载、搜索、watch |
| `notify` | ✅ | P6：通知/文件推送 |
| `files.write` | ⬜ | P3：写/编辑/删除/重命名/上传 |
| `git.read` / `git.write` | ⬜ | P2 读 / P3 写（revert/commit） |
| `run.command` / `run.terminal` | ⬜ | P4：命令/jobs/schedule；终端（需逐连接 attach） |
| `control.read` / `control.write` | ⬜ | P1/P5：主机状态、插件、模型、供应商、设置、日志、设备、审计 |
| `admin` | ❌ | 仅本机面板，永不下发 |

## 6 审计

`~/.dsh/harness-bridge/audit.jsonl`（0600，5 MB 轮转）。记录：配对码创建、设备配对/改权限/吊销、
网关模式、规则增删、越权拒绝、自动批准（`ruleId`/`toolName`/`callId`）、`hb1` 变更、
工作区写入（write/edit/delete/rename/upload.finish/upload.cancel）、Git revert/commit、
命令启停、终端创建/关闭、定时任务删改、插件安装/启停/移除、默认模型切换、设置写入
（ns + 键名）、设备发起的通知。终端逐键输入、通知已读、下载分块不逐条记审计（量大且无管理价值）。

## 7 用量语义（`control.usage`）

- 数据来自每个会话的**持久日志**，不是新统计：`user/message` 出一条消息行，
  `assistant/message` 带 `data.usage` 时出 token 字段，`request/context` /
  `request/header` 决定该消息归属的 `provider`/`model`。
- 行按 `at`（毫秒）升序；`inputTokens` 是**未命中缓存的输入**，与投影
  `tokenUsage.uncachedInputTokens` 同义。`cacheReadTokens`/`cacheWriteTokens`
  只在非零时出现；`totalTokens` 缺省时按 input + output 计。
- 每会话按 `session.list` 的 `updatedAt` 缓存，只重扫变脏的会话；索引落
  `stateDir/usage-index.json`（0600），重启后未变的会话不再扫描。
- 首轮全扫受 `budgetMs`（默认 12 s，可配 1–60 s）限制：用尽即回
  `complete:false` + `pendingSessions`，下一次调用接着扫（缓存保证单调推进）。
  `since` 只裁剪出参，不省扫描；单帧最多 50000 行，超出回 `complete:false`。
- 单个会话读失败只记 `failures`，其余会话照常返回；失败会话沿用上一次缓存。
- 只读、不写审计。设备需要 `control.read`。

## 8 主机资源（`control.metrics`）

- **采样归属**：读的是**桥所在的这台机器**（`os`、`vm_stat`、`netstat`、`ioreg`、`pmset`、`ps`/`top`），
  不是 dsh 进程自己的统计。macOS 是完整读；Linux 走 `/proc`（无 GPU/电池）；Windows 只有 CPU 与内存。
- **节奏**：首次请求立即采一次，之后每 2 s 一采；**10 分钟无人请求就停**（页面关掉即零开销）。
  电池每 6 tick 读一次（电量变化慢）。进程两块分开：**能耗榜**与卡片同拍，用两次 `ps` 的累计
  CPU 时间差算占比（`top` 的 POWER 列在 Apple Silicon 上恒等于 CPU 占比，而 `top -l 2` 要一秒多）；
  **内存榜**每 15 s 读一次 `top -l 1 -n 600 -o mem`，取 MEM 列（footprint，与活动监视器同一口径），
  `ps` 只负责按 pid 还原被 top 截断的名字。
- **时序**：环形缓冲保留约 66 分钟，`range` 只裁剪出参并**降采样到最多 60 点**（逐桶平均）。
  序列键固定：`cpu`/`memory`/`gpu`/`battery` 为百分比，`diskRead`/`diskWrite`/`netDown`/`netUp` 为字节/秒。
- **字段**：
  - `cpu`: `usagePct/userPct/systemPct/perCore[]/coreCount/load1|5|15`
  - `memory`: `totalBytes/usedBytes/usedPct/appBytes/wiredBytes/compressedBytes/cachedBytes/freeBytes`
  - `gpu`: `name/usagePct/rendererPct/vramBytes`
  - `disk`: `totalBytes/freeBytes/usedPct/readBytesPerSec/writeBytesPerSec/readBytes/writtenBytes`
    （后两个是累计值，取自启动卷所在驱动）
  - `network`: `iface/downBytesPerSec/upBytesPerSec/receivedBytes/sentBytes`（`en0` 优先，其余取最忙的非环回口）
  - `battery`: `present/percent/onAC/charging/remaining/watts/adapterWatts/healthPct/cycles`
  - `processes`: `memory[{name,bytes}]`、`memoryTotal`（全部进程合并后的合计）、`memoryAt`、
    `cpu[{name,cpuPct,count}]`（前 12，`count` 为合并的进程数）、
    `energy[{name,cpuPct,power}]`、`energyUnit`
  - `series`: 上述八条序列的降采样数组
- **口径**：内存沿用「活动监视器」的拆法——App（匿名页）+ 联动（wired）+ 已压缩 = 已使用；
  文件缓存与空闲单列，且 `freeBytes` **不含缓存**（App+联动+压缩+缓存+可用 = 物理总量）。
  构成环就是按这五段画的，别再让「可用」把缓存算第二遍。
- **能耗是估算**：macOS 没有免 root 的逐进程瓦特读数；桥按「进程 CPU 占用 ÷ 全部核心算力 ×
  当前系统功率（`PowerTelemetryData.SystemPowerIn`）」分摊，客户端标注为估算。
  没读到系统功率时 `energyUnit` 退回 `cpu`，`power` 即 CPU 占比。
- **进程内存是 footprint**：同一 App 的多个进程按名字合并后相加，`memoryTotal` 是全部进程的
  合计。RSS（`ps`）比它小得多（ControlCenter 约 350 MB vs footprint 约 4 GB），不要拿 RSS 当
  这个榜的数字。
- 只读、不写审计；设备需要 `control.read`；能力串 `metrics-v1`。

