# dsh-plugin-harness-bridge

自研的 dsh 远程桥：把 dsh 的会话、审批、设备与审计通过一条带作用域的 WebSocket 暴露给
Harness 客户端，并自带一个 loopback 管理面板。

这是设计文档 `PLAN-20261021-harness-bridge.md` 的
**P0 + P1 + P2 + P3 + P4 + P5 + P6 + v0.7.0 后续批次**，不是对第三方 `dsh-plugin-mobile-gateway` 的复制：

- **兼容**：实现 `dsh-mobile-v1` 核心帧，现有 Harness 客户端可以不改一行接上；
- **自研**：宿主适配、鉴权、scope、设备库、审计、WS 网关与面板全部自己实现；
- **更强**：P0 打通会话/实时流/HITL，P1 补管理面（服务端 scope 强制、`hb1` 信封、
  自动批准规则、设备权限编辑、审计筛选）与 dsh 内嵌面板，P2 开放工作区只读与 Git 读，
  P3 开放工作区写入/上传/watch 与 Git 写，P4 开放命令执行、后台任务观察、真实 PTY 终端与定时任务，
  P5 开放主机状态、插件/模型/供应商/设置/日志管理，P6 开放站内通知与 `notify_phone` /
  `send_file_to_phone` Agent 工具；v0.7.0 补上**桥内命令端口探测、桌面逐条命令批准、
  mDNS 广播、面板内绑定/端口/公网 URL 热改与 3085 面板发现**；v0.9.0 补上
  **主机资源采样 `control.metrics`**（CPU/内存/GPU/磁盘/网络/电池/进程，2 秒一采、空闲自停）；
  v0.10.0 补上**托管 Cloudflare 隧道**（面板内启停，局域网仍是主路径）。

## 当前已实现（P0–P6 + v0.7.0 + v0.8.0 用量 + v0.9.0 资源）

- 配对：一次性 Base64URL 配对串、二维码、5 分钟 TTL、设备 ID
- 鉴权：Bearer / `dsh-auth.*` 子协议，token 只存 SHA-256 哈希，可吊销
- 会话：`sessions`、`session-create`、`subscribe`、`unsubscribe`、`history`、`message`、`session-cancel`
- 实时流：`session-snapshot`、`event`、`assistant-stream`、`session-stream-reset`
- HITL：`approval-requested` / `approval-response` / `approval-resolved`、
  `question-requested` / `question-answer` / `question-resolved`，重放去重、单胜方
- **scope 强制**：核心帧按 `talk` / `decide` 在服务端校验，越权回 `forbidden` 并记审计；
  面板改权限对在线连接立即生效
- **`hb1` 信封**：`{type:"hb", id, method, params, idempotencyKey}` →
  `hb.result` / `hb.error`；变更方法强制幂等键，10 分钟去重。
  已实现 `bridge.info`（任意已配对设备）、`bridge.audit` / `bridge.devices`（`control.read`）、
  `bridge.devices.revoke`（`control.write`）、`session.command`（`talk`，执行 `/permission`
  等斜杠命令；会话需先由一次 turn 激活）、`models.catalog` / `session.selectModel`（`talk`，
  桌面可路由模型目录与持久选择）、`workspace.list` / `files.*`（`files.read`）、
  `git.status/diff/log`（`git.read`）
- **自动批准规则**：按工具名精确匹配，尾部 `*` 为前缀；只按 `toolName` 匹配（审批请求
  不携带参数），命中仍返回 `allowed-once` 并写 `approval.auto` 审计
- **工作区只读（P2）**：`workspace.list`、`files.stat/list/read/search`；文本 256 KB、
  二进制 512 KB 分块，`offset/nextOffset` 续读；`..` 与 symlink 逃逸在服务端拒绝
- **工作区写入（P3）**：`files.write` / `files.edit`（字面替换）/ `files.delete` /
  `files.rename`。已有文件必须带 `expectedVersion`（来自 `stat`/`read`/上一次写入），
  不匹配返回 `files/version-conflict`（含 `currentVersion`），不静默覆盖；新文件要
  `create:true`，强制覆盖要显式 `force:true`。编辑遇到多处匹配要求 `replaceAll:true`，
  不替用户猜。写入先落同目录临时文件再 `rename`，崩溃/断线不会留下半截文件
- **上传（P3）**：`files.upload.begin/chunk/finish/cancel`；默认 256 KB 分块、单文件
  32 MB（`maxUploadBytes` 可配）、`sha256` 校验、`overwrite` 显式才覆盖；完成后原子
  落到目标路径，10 分钟无活动自动清理
- **watch（P3）**：`files.watch` / `files.unwatch`，每个连接最多 8 个 watch、每个 watch
  最多 32 个路径；`fs.watch` 事件按文件防抖后推 `files.changed`
  （`{watchId, workspaceId, path, change, exists, version?, type?, size?}`）；目录递归、
  文件只报自身；连接断开自动清理
- **Git 只读（P2）**：`git.status`（porcelain v2）、`git.diff`（unified，512 KB 截断）、`git.log`；
  需要 `git.read`，默认不授予
- **Git 写（P3）**：`git.revert`（按路径 `git checkout --`，未跟踪文件逐条回报原因）、
  `git.commit`（`git add -A` + `git commit -m`，尊重 hooks；无改动返回
  `committed:false, reason:"nothing-to-commit"`）；需要 `git.write`，默认不授予
- **命令运行（P4）**：`run.commands.start/list/logs/kill`；通过宿主 `ctx.shell` 执行，
  拒绝名单（`sudo`/`rm -rf /`/`shutdown` 等）与 `run.command` scope 在服务端校验，
  启动还必须带 `confirm:true`。输出按偏移读取进 512 KB 环形缓冲，实时推
  `run.output`，结束时推 `run.state`（状态/退出码/信号/耗时）；默认 10 分钟超时，可配
- **后台任务（P4）**：`run.jobs.list/logs/kill` 桥接宿主的 `jobController`；
  `logs` 用 `job/follow` 的绝对偏移读取，不移动模型侧游标；kill 需要 `sessionId`
- **交互终端（P4）**：`run.terminal.list/shells/create/rename/close/attach/detach/input/resize`
  桥接宿主 `terminalController` 的真实 PTY。`attach` 用一条逻辑流 + 上行队列，
  screen snapshot 与增量输出以 `run.terminal.frame` 推送；输入/尺寸由服务端维护
  单调 `sequence`，断开连接即回收 attachment
- **定时任务（P4）**：`run.schedule.list`（带 sessionId 查会话任务，否则查全机 catalog）、
  `run.schedule.delete`、`run.schedule.update`（`expected` 原样回传做 compare-and-update）
- **主机控制（P5）**：`control.host`（版本/CPU/内存/磁盘/会话数）、`control.logs.tail`、
  `control.plugins.list/inspect/install/setEnabled/setBundleEnabled/remove`（宿主
  `pluginInventory` + `pluginManager`）、`control.models.list/setDefault`、
  `control.providers.list`（永不返回 API Key）、`control.usage`（逐条消息的 token 用量，
  按会话 `updatedAt` 增量折叠并落盘缓存）、`control.skills.list`、`control.settings.describe/update`
  （只读脱敏；写入必须命中 `settingsWritable` 键白名单）、`control.devices.list`、
  `control.audit.tail`。写操作要 `control.write`，安装/移除还要显式 `confirm:true`
- **用量（v0.8.0）**：`control.usage` 把每个会话的持久日志折成逐条消息行
  （用户消息 / 助手消息 + `usage` + 当时的 `provider`/`model`），按会话 `updatedAt`
  增量缓存并落盘 `usage-index.json`；首轮全扫受 `budgetMs` 限制、回
  `complete:false` 续扫。手机侧「电脑 › 统计」直接复用本机统计页的四张卡与
  聚合纯函数
- **资源采样（v0.9.0）**：`control.metrics`（`control.read`，只读）返回桥所在机器的
  CPU（总/用户/系统/每核/负载）、内存（App/联动/压缩/缓存/可用）、GPU 利用率与显存、
  磁盘空间与读写速率、网络收发速率、电池（电量/健康/循环/功率）、进程内存与能耗榜，
  以及 1 分钟–1 小时的降采样时序。macOS 走 `vm_stat` / `netstat -ibn` / `ioreg` /
  `pmset` / `ps` + `top -l 2`；Linux 走 `/proc`（无 GPU/电池）；Windows 只有 CPU/内存。
  **只在有人请求时采样，10 分钟空闲自动停**；逐进程能耗是按 CPU 占比分摊的估算
- **分块下载（P2 补齐）**：`files.download.begin/chunk/finish/cancel`；256 KB 分块、
  `sha256` 校验、可续传、10 分钟 TTL、最多 16 个并发会话；文件被固定 fd 持有，
  不会被中途 rename 掉包
- **通知与触达（P6）**：`notify.list/ack/ackAll/raise` + 持久化收件箱（`notify.json`，
  默认 200 条）；`notify.raised` 实时推送；设备上下线推 `device.presence`。
  宿主工具注册表里注册 **`notify_phone`** 与 **`send_file_to_phone`**（`agentTools`
  可关），工具调用会写进同一个收件箱，客户端可用 `files.download.*` 拉取文件
- 设备：每设备 scope、最后在线、IP、吊销、面板内编辑权限
- 审计：`audit.jsonl`（0600），支持按动作/结果/设备名筛选；记录配对、模式、设备变更、
  规则增删、越权拒绝、自动批准、文件写/上传、Git 写、命令启停、终端创建/关闭、
  定时任务删改（含结果与关键参数）
- 面板：概览 / 配对 / 设备 / 能力 / 安全与审计 / 监控 / 用量 / 网络 / 诊断，绑定 `127.0.0.1`；
  **dsh 侧边栏底部（账号上方）直接打开**，在应用内以浮层加载，不再跳浏览器
- **面板（v0.6.1 补完）**：跟随宿主深浅色（client 解析 dsh token 注入 iframe，直接打开时跟随系统）；
  **外观按 FlClash 的设计语言重做**：结构靠填充分层（page → card → block → inset，每级只差一个
  明度阶），颜色只标状态；卡片圆角 32、内块 20、分段 16、表头 12、徽标 14；阴影两层（e1 卡片 /
  e2 浮层），各带明暗两套；字号沿用 iOS Dynamic Type 阶，数字用 tabular + -0.02em 字距；
  主色 `#4BA64A`（FlClash 自己的绿）。**原先的两套皮肤（白瓷 / 陶白）随之下线**，
  面板现在只有一套外观，明暗两面都跟随宿主；
  审计/日志/诊断包导出（JSONL / 文本 / 脱敏 JSON）、日志级别与全文筛选、设备搜索、
  本机/局域网/公网连通性探测（无凭据 WS 握手，401 即监听正常）、配对码过期态、
  危险区（输入 `REVOKE` / `RESET` 确认后吊销全部设备或重置网关身份）；
  键盘焦点环、`prefers-reduced-motion`、API 失败整页重试
- **面板（v0.14.0 桌面补全）**：电脑端第一次能看到手机端早就有的两块能力——
  - **监控页**（`GET /api/metrics`）：CPU / 内存 / 磁盘 / 网络 / 电源 + 进程表。直接复用手机
    协议的 `MetricsSampler`（同 2 秒采样、同空闲自停），不另写一份采集器，两端读数不会漂移。
    内存与进程按 macOS `top` 的 **footprint** 口径，界面上写明「非 RSS」——两者在这台机器上
    差约一个数量级。电池条按「剩余」判色而不是「充满」，满电不是警告。
  - **用量页**（`GET /api/usage`）：按会话聚合 token，复用 `UsageIndex` 的预算 / 断点续扫 /
    折叠缓存。行按 sessionId 聚合后与宿主会话摘要 join，显示会话标题而不是十六进制 id；
    预算未用尽时显示「剩余下次续扫」而不是一张空表；读不动的旧版会话单独提示，不混进合计。
  - 两条路由都走 `admin.mjs` 既有的 `isLoopback` + `hostAllowed` + 非 GET 的 `originAllowed`
    三道闸，且都是只读——面板不持有任何设备 scope，也拿不到能改远端状态的能力。
  - 首屏改成「连接状态 + 待办」并排；速率卡移走并改名「协议帧率」（网关只按帧计数，插件内
    没有任何字节计数器，写成「上行/下行」会被读成带宽）；临时模式倒计时改由每秒 tick 驱动，
    不再烤死在 `head.innerHTML` 里不倒计时；轮询加在途闸；侧栏只在自身内容变化时重绘
    （原先每 4 秒重建一次，点按会落空、键盘焦点会丢）；五处危险确认统一为面板自己的弹层；
    权限勾选行合并为一处实现，配对页把基础授权收成 chip、只留真正需要决策的那几项。
- **端口探测（v0.7.0）**：桥内 `run.commands.start` 的 bash 先把 `$$` 写进
  `~/.dsh/harness-bridge/run-pids/<runId>.pid`，`run.commands.ports` 再沿进程树
  （`ps` → `lsof` / `ss` / `/proc`）反查 TCP LISTEN 端口；返回 `{pid, pids, ports, alive,
  supported, method}`。**宿主后台 job 仍不暴露 pid，因此没有 `run.jobs.ports`**
- **桌面逐条批准（v0.7.0）**：`commandApproval: desktop` 时，每条桥内命令先进入
  本机面板的待批准队列，只有桌面点击「允许」才交给宿主 `ctx.shell`；拒绝/超时/
  发起设备断线都会取消。手机侧同步收到 `run.approval-requested` / `run.approval-resolved`，
  所有决定写审计。默认 `confirm` 保持原有「scope + `confirm:true` + 拒绝名单」链路
- **mDNS 广播（v0.7.0）**：可选（默认关闭）在 `_harness-bridge._tcp.local` 广播
  `PTR/SRV/TXT/A`，TXT 带版本、gatewayId、`path=/ws/mobile`、模式；面板可开关并显示
  监听状态。已用 macOS `dns-sd -B/-L` 实测可发现并解析；配对串/二维码仍是权威入口，
  不自称“客户端会自动发现”
- **网络热改（v0.7.0）**：面板「网络」页可切换绑定地址（`0.0.0.0` 所有网卡 /
  `127.0.0.1` 仅本机）、修改端口并重建监听（在线设备会断开），也可写入/清空公网
  `publicUrl`。设置落在 `state.json`，重启插件后继续生效；端口改离 3085 时，
  `127.0.0.1:3085` 会保留一个只读发现入口（`/__bridge` + `/` 302），dsh 侧边栏
  仍能打开正确的新地址
- **托管 Cloudflare 隧道（v0.10.0）**：面板「网络 → 公网隧道」一键启停本机
  `cloudflared`。`quick` 模式免账号（trycloudflare 临时地址，每次启动都变）；
  `named` 模式填 Cloudflare 面板里的 tunnel token + 固定域名（地址稳定）。
  隧道地址自动进入配对载荷并优先于手填 `publicUrl`；**局域网监听与地址不变**，
  客户端在同一网段仍走局域网，换网络才回落到隧道。详见下方「公网隧道」。
- **连接路径可见 + 地址同步（v0.11.0）**：概览页直接写「这台手机正在走：局域网 / 公网」+
  实际地址；设备行带路径与对端地址；网络页有「在线设备 · 走的哪条路」表；隧道卡片单列一行
  「手机当前是否在用」。判定在握手时完成（`cf-connecting-ip` → 公网，回环 → 本机，
  其余 → 局域网）。同一批还让**配对不再冻结地址**：`hello` 带当前地址表，地址变化时推
  `gateway-endpoints`，手机就地更新——在家连着局域网时顺手拿到新隧道域名，出门不用重新配对。
  quick 模式额外挂一条「临时地址」提示；上次走公网、地址已不在当前候选的设备标
  「地址可能已过期」。
- **连接保活（v0.11.1 / v0.11.2）**：切 WiFi / 切蜂窝会留下半开连接——没有 close 事件、写入
  还“成功”，于是两端都以为还在线。现在客户端要求 pong 回执（两次收不到即判死并重连），
  切网后先发一次 4 秒探测 ping；服务端每轮给所有连接发 WS `ping`，45 秒无帧也无 pong 才清理；
  **同一设备的新连接一到，旧连接立即让位**，面板与 presence 当场翻转。被拒绝的 upgrade 会
  记日志（`via lan/tunnel from <peer>`），排查「手机有没有打到隧道」不用猜。

## 未实现（后续批次）

- 宿主后台 job 的端口探测：`jobController` 不暴露进程 id，当前无法按 job 反查监听端口；
  桥内命令已支持 `run.commands.ports`
- 自建中转 / 自行签发证书：仍然不做。v0.10.0 托管的是**本机 cloudflared 进程**
  （出站连接 + 真实证书），不是自研隧道协议；「客户端不接受自签证书」这条约束没变
- mDNS 客户端侧自动发现：插件只负责广播；Harness 客户端目前仍用配对串/扫码接入
- 面板内的绑定地址编辑只允许 `0.0.0.0` / `127.0.0.1` 两档；绑定到某个具体网卡地址会使
  回环面板不可达，因此不在 UI 暴露

面板会如实显示这些能力为“后续批次”，不会给假开关。

## 安装

插件仓库：<https://github.com/shiki-ly/dsh-plugin-harness-bridge>

### 桌面版（DeepSeek Harness 应用，推荐）

桌面版 profile 由 Electron 应用独占管理，直接运行 `dsh plugin --profile desktop` 会被拒绝，
安装走应用内「插件」页：

1. 打开 DeepSeek Harness 桌面版，左侧栏进入**插件**；
2. 点页头的**添加插件**，粘贴仓库地址
   `https://github.com/shiki-ly/dsh-plugin-harness-bridge`，点**安装**；
3. 安装完成后点**立即启用**；
4. 重启 DeepSeek Harness（宿主不热载插件）。

> 从 GitHub 安装需要本机能访问 github.com 并装有 Git；GitHub 地址不经过插件的安装源。
> 也可以把仓库根目录的 `index.json` 作为插件索引源加到**插件 → 发现 → 添加索引源**
> （填仓库地址 `https://github.com/shiki-ly/dsh-plugin-harness-bridge` 即可），
> 然后在「发现」里搜索 Harness Bridge 一键安装。

### 命令行（web / headless 等自管 profile）

```bash
dsh plugin --profile web add https://github.com/shiki-ly/dsh-plugin-harness-bridge
```

`package.json` 里的 `dsh.bundle.patch` 会把插件插到 host plane；安装后启动
`dsh --profile web` 即可。

### 本地开发包

```bash
dsh plugin --profile web add /absolute/path/to/dsh-plugin-harness-bridge
```

桌面版则在**添加插件**里填本地目录的绝对路径（或按应用插件管理器的同一格式，把包加入
`~/.dsh/profiles/desktop/package.json` 的 `dependencies` 与 `dsh.profile.bundles`，再重启应用）。

### 兼容性

`engines.dsh` 声明为 `>=0.4.0-alpha.2 <0.5.0-0`。dsh 版本不在范围内时安装会被拒绝
（`incompatible-version`），需要更新插件或对精确版本授权豁免。

### 插件索引（可选）

仓库根目录的 `index.json` 是一份格式 1 插件索引（图标内联，来源为 Git 提交）。
在**插件**页的**发现**里选择**添加索引源**，填仓库地址
`https://github.com/shiki-ly/dsh-plugin-harness-bridge`（索引文件路径留空，默认读
默认分支根目录的 `index.json`），即可搜索并一键安装。发布新版本时，把 `versions` 中
Git 来源的 `commit` 更新为新的完整提交 SHA，并同步 `version` 与 `publishTimestamp`。

启动后：

- 网关默认监听 `0.0.0.0:3085`（与第三方 3081 可并存）；之后以面板/`state.json` 为准；
- 管理面板：dsh 侧边栏底部「Harness Bridge」（账号上方），也可直接访问
  <http://127.0.0.1:3085/>（只绑回环）。
- 如果端口被改离 3085，`127.0.0.1:3085` 会保留一个只读发现入口：`/__bridge` 返回
  当前面板地址，`/` 直接 302 过去；dsh 侧边栏仍可用。

> dsh 内的面板是一个应用内浮层，iframe 指向 `127.0.0.1:3085`；它不再调用
> `window.open`。设置页里的同名卡片也在同一浮层内打开。宿主不热载插件，升级后需重启 dsh。

## 面板

`http://127.0.0.1:3085/`；在 dsh 里是侧边栏底部的应用内浮层（iframe）。七个分区：
概览、配对、设备、能力、安全与审计、网络、诊断。

- **概览**：FlClash 式仪表盘，四列栅格（窄屏降到两列 / 一列）：
  网关状态大卡（状态、地址、在线数，右侧云朵形按钮直接启停网关）、上行 / 下行两枚流量卡
  （面板按帧计数增量算出每秒速率，画迷你折线并给出峰值与累计）、网关模式分段、
  mDNS 与桌面逐条批准两张开关卡、局域网地址、公网入口、宿主服务状态格、审计表与设备表。
  待批准命令卡每条显示命令、设备、工作目录、倒计时和「允许 / 拒绝」。
  轮询只更新倒计时与运行时长，不重建按钮，避免点按被 4 秒刷新打断。
- **网络**：绑定地址（所有网卡 / 仅本机）、端口热改（保存后重建监听并自动跳到新地址）、
  公网 `publicUrl` 写入（非私网地址强制 `wss://`）、mDNS 开关与广播状态、
  本机/局域网/公网连通性测试。
- **安全与审计**：命令审批模式（`confirm` / `逐条批准`）、自动批准规则、审计筛选与导出。

面板与宿主页面跨源，读不到 dsh 的 CSS 变量。client 打开面板时把
`--dsw-alias-bg-base` / `label-*` / `border-*` / `state-*` 解析成实际颜色（含 `var()` 与
`color-mix()` 链），经 `?theme=dark|light&tokens=<base64url>` 注入；宿主换主题后下次打开生效。
直接访问面板时跟随系统深浅色。

管理 API（全部只绑回环；写操作校验 Origin，并写审计）：

| 端点 | 方法 | 用途 |
|---|---|---|
| `/__bridge` | GET | 面板发现（跨源只读，返回 `panelUrl`/`gatewayId`/版本） |
| `/api/status` / `/api/network` / `/api/diagnostics` | GET | 状态、网络、诊断 |
| `/api/mode` / `/api/capabilities` | POST | 网关模式、默认授予 |
| `/api/pairing` | POST | 生成一次性配对码（二维码 + Base64URL） |
| `/api/devices` / `/api/devices/:id` | GET / PATCH | 设备列表、改名、改 scope |
| `/api/devices/:id/revoke` / `/api/devices/revoke-all` | POST | 吊销单台 / 全部（后者要 `confirm:"REVOKE"`） |
| `/api/identity/reset` | POST | 更换 `gatewayId` 并吊销全部设备（要 `confirm:"RESET"`） |
| `/api/rules` / `/api/rules/:id` | GET/POST/DELETE | 自动批准规则 |
| `/api/approvals` / `/api/approvals/:id/approve` / `/api/approvals/:id/deny` | GET / POST | 桌面命令审批队列 |
| `/api/approval-mode` | POST | `{mode:"confirm"\|"desktop"}` |
| `/api/network` | POST | 改绑定/端口（`confirm:true`，重建监听） |
| `/api/network/public-url` | POST | 写入/清空公网入口（公网强制 wss） |
| `/api/network/mdns` | POST | 开关 mDNS 广播 |
| `/api/audit` / `/api/audit/export` | GET | 审计筛选 / JSONL 导出 |
| `/api/logs` / `/api/logs/export` | GET | 日志筛选 / 文本下载 |
| `/api/diagnostics/export` | GET | 脱敏诊断包（版本、服务、计数、日志、审计） |
| `/api/diagnostics/probe` | POST | 本机/局域网/公网连通性；无凭据 WS 握手，401/403 视为监听正常，不创建设备或会话 |

危险动作必须输入关键字（`REVOKE` / `RESET`），且没有「关闭审计」或「一键全部允许」。
新增执行/管理类 scope（`run.terminal`、`control.write`）在保存前会再确认一次。

## 配对

1. 打开面板 →「配对」；
2. 选择 scope（基础：talk/decide/files.read/notify；扩展：写入/执行/终端/管理）；
3. 生成配对码，复制 Base64URL 字符串或扫码；
4. 在 Harness 客户端粘贴/扫码；
5. 面板「设备」可编辑该设备的 scope 或吊销。

## 公网隧道（v0.10.0）

手机和电脑不在同一网段时（换了路由器、用蜂窝网），局域网地址不存在，桥需要第二条路。
插件托管本机 `cloudflared`，用**出站连接**换一个带真实证书的公网地址，不用公网 IP、
不用端口转发：

```
手机 ── wss://…/ws/mobile ──▶ Cloudflare 边缘 ◀── 出站 ── cloudflared ──▶ 127.0.0.1:3085
```

**局域网不受影响**：监听地址、端口、配对载荷里的 LAN 候选都没变。客户端按
「局域网 → 公网」顺序尝试，在家走局域网，出门才用隧道。

### 两种模式

| 模式 | 需要什么 | 地址 | 适合 |
|---|---|---|---|
| `quick` | 只装 cloudflared | `wss://<随机>.trycloudflare.com/ws/mobile` | 先跑通、临时用 |
| `named` | 域名托管在 Cloudflare + 面板里建好隧道 | `wss://bridge.example.com/ws/mobile` | 日常使用 |

`quick` 的主机名每次启动都会变，变了之后旧配对串里的地址就失效，需要重新配对；
`named` 用固定域名，重启、换网络都不用动手机。

### 安装 cloudflared

```bash
brew install cloudflared
```

brew 不可用（例如 Xcode 协议未接受）时用官方二进制，面板会自动在 `PATH` 与
`~/.local/bin` 里找：

```bash
curl -fL -o /tmp/cloudflared.tgz \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz
tar -xzf /tmp/cloudflared.tgz -C /tmp
install -m 0755 /tmp/cloudflared ~/.local/bin/cloudflared
```

### 使用

1. 面板「网络 → 公网隧道」选模式：`quick` 直接启动；`named` 先填公网域名与
   Cloudflare 面板里的 tunnel token（token 写 `stateDir/tunnel-token`，0600，
   不进 `state.json`/日志/审计）。
2. 点「启动隧道」，等到状态变成「已连接」并显示 `wss://…/ws/mobile`。
3. 生成新的配对串，手机「重新配对」。配对把隧道地址一起带下去，之后手机自己会在
   局域网与隧道之间选路。
4. 命名隧道的出口规则在 Cloudflare 面板里配：Public hostname → 服务填
   `http://localhost:3085`。**桥的端口改了要同步改这里**（`quick` 模式由插件自己带
   `--url`，不用管）。

行为细节：

- 进程退出会按 5/10/20/40/60 秒退避自动重启，最多重试到 60 秒一拍；面板显示最近日志尾。
- 停掉插件（或退出 dsh）时隧道一起停，不留孤儿进程。
- 隧道建立失败不会影响局域网：面板显示失败原因，局域网照连。
- 「手填公网入口」仍然保留，给 Tailscale Serve / 反代用；**隧道运行时会覆盖它**。

### 验证

```bash
node scripts/e2e-tunnel.mjs
```

起一个临时网关 + 真 `cloudflared` 快速隧道，从公网侧验证四件事：未鉴权的 WS 升级
被拒（401）、管理面板不可达（404，只绑回环）、配对载荷下发隧道地址且仍带 LAN 候选、
**在隧道上完成配对并收到 `hello.protocol = 3`**。

## 配置（P5/P6 + v0.7.0 相关）

| 键 | 默认 | 说明 |
|---|---|---|
| `settingsWritable` | `[]` | `control.settings.update` 的键白名单，形如 `llm-deepseek.temperature`；`ns.*` 可匹配整个命名空间。空数组 = 全部拒绝 |
| `agentTools` | `true` | 是否在宿主工具注册表里注册 `notify_phone` / `send_file_to_phone` |
| `notifyMaxItems` | `200` | 站内收件箱上限（1–2000），超出丢最旧 |
| `maxDownloadBytes` | 256 MB | 单个下载会话的最大文件 |
| `maxUploadBytes` | 32 MB | 单个上传会话的最大文件 |
| `commandApproval` | `confirm` | `confirm` = scope + `confirm:true` + 拒绝名单；`desktop` = 额外要求本机面板逐条允许 |
| `commandApprovalTtlMs` | `120000` | 桌面审批等待上限（5 秒–15 分钟），超时按拒绝处理 |
| `mdnsEnabled` | `false` | 是否广播 `_harness-bridge._tcp.local`（面板可开关，设置落盘） |
| `panelDiscoveryEnabled` | `true` | 端口改离 3085 后，是否在 `127.0.0.1:3085` 保留 `/__bridge` 发现入口 |
| `lanHost` / `lanPort` | `0.0.0.0` / `3085` | 首次启动的监听默认值；之后以面板写入的 `state.json` 为准 |
| `tunnelEnabled` | `false` | 插件启动时是否拉起托管隧道（面板可开关，设置落盘） |
| `tunnelMode` | `quick` | `quick`（免账号）/ `named`（固定域名 + token） |
| `tunnelHostname` | `""` | `named` 模式的公网域名，例如 `bridge.example.com` |
| `cloudflaredPath` | `""` | 显式指定二进制路径；空 = `PATH` 与 `~/.local/bin` 自动查找 |

> 面板写入的绑定地址、端口、`publicUrl`、`commandApproval`、`mdnsEnabled`、隧道开关与
> 域名存在 `~/.dsh/harness-bridge/state.json`，优先级高于 profile 里的插件配置；命名隧道的
> token 单独存在同目录 `tunnel-token`（0600）。要恢复配置默认值，在面板里改回，或删除
> `state.json` 里的 `settings` 块后重启。

设置写入示例（在 profile 的插件配置里）：

```yaml
settingsWritable:
  - llm-deepseek.temperature
  - session-titles.*
```

## 安全

- 配对码一次性、5 分钟过期；
- token 只在配对时下发一次，服务端只存哈希；
- 管理 API 只接受回环地址 + 同源 Origin；
- 局域网是明文 `ws://`，只建议可信网络；公网必须 `wss://`（托管 Cloudflare 隧道 /
  Tailscale / 反向代理 + 真实证书）；
- 隧道只搬字节、不做鉴权：公网侧唯一的门仍是设备 token + 一次性配对码。管理面板
  （`/`、`/api/*`）在隧道那一侧不可达（只绑回环，实测 404）；命名隧道的 token 落
  `stateDir/tunnel-token`（0600），不进 `state.json`、日志与审计；
- 暴露到公网后建议收窄每台设备的 scope、定期吊销不用的设备，并在 Cloudflare 侧对
  `/ws/mobile` 加限流规则；
- 客户端不接受自签证书，插件不提供“跳过校验”；
- 高危能力（写入/执行/终端/管理）默认不授予，必须在面板预授权；
- 设置写入默认全部拒绝：只有 `settingsWritable` 里逐键列出的路径可写，其余（包括
  provider 凭据）一律 `control/settings-key-denied`；
- 插件安装/移除需要 `control.write` + 显式 `confirm:true`，并写审计；
- 桌面逐条批准只在本机面板（回环 + 同源）操作；拒绝/超时/发起设备断线都不会执行。
  `ctx.approval.request()` 在 turn 外被宿主禁止，所以桥自己维护队列，不假装复用宿主链路；
- 桥内命令的 pid 文件落在 `stateDir/run-pids`（0700），命令结束即删除；端口探测只沿
  该 pid 的进程树读 LISTEN 端口，不扫描全机端口；
- mDNS 只广播服务类型、端口、gatewayId、路径和模式，不含 token/设备/文件名；默认关闭；
- 网络热改只允许 `0.0.0.0` / `127.0.0.1` 两档绑定，写操作要 `confirm:true` 并写审计；
  `publicUrl` 对非私网主机强制 `wss://`；
- `/__bridge` 是跨源只读发现端点，只返回当前面板 URL、gatewayId 和版本，便于端口改变后
  侧边栏继续可用；它不提供任何管理 API；
- Agent 工具只能写本机收件箱，不经过任何外部推送服务；`send_file_to_phone` 的文件
  仍受工作区围栏与 10 分钟下载 TTL 约束；
- 所有面板写操作写审计；审计只追加。

## 测试

```bash
npm test
```

测试覆盖：

- 配对码一次性/过期、token 哈希/吊销、状态持久化；
- 会话摘要与 snapshot 映射；
- 假宿主上的完整 WS 配对、会话列表、订阅流、历史、审批回执；
- scope 强制、`hb1` 方法/越权/幂等、面板改权限对在线连接生效；
- 工作区路径围栏（`..`/symlink 逃逸）、目录排序、分块读取、搜索跳过 vendored 树、真实 Git 仓库读写；
- P3 写入：`create`/`expectedVersion`/冲突数据、字面编辑的多义与无匹配、删除/重命名的
  根与 symlink 围栏、分块上传的 offset/sha256/overwrite、watch 事件、Git revert/commit；
- P4 运行：命令确认/拒绝名单/输出与退出码、host jobs 列表/日志/kill、终端 attach 的
  snapshot/输入/尺寸上行、schedule catalog/delete；`run.commands.ports` 的 pid 捕获与
  `ps`/`lsof`/`ss`/`/proc` 解析（含真实监听端口探针）；
- **v0.7.0**：桌面审批的挂起/允许/拒绝/超时字段、面板批准后命令才进 shell、拒绝写审计；
  网络 API 的 `confirm` 校验、端口重建后旧端口关闭/新端口可访问、`publicUrl` 私网 ws 放行
  与公网 ws 拒绝、配对载荷使用 `publicUrl`、mDNS 开关、`/__bridge` 的 CORS 与地址；
  DNS-SD 记录编码（PTR/SRV/TXT/A）与查询匹配；
- P5/P6：主机状态、插件库存归一化、安装确认、模型/供应商、设置脱敏与键白名单、
  通知收件箱持久化/上限/已读、`notify_phone`/`send_file_to_phone` 工具、设备 presence、
  下载分块/校验/围栏；
- 用量折叠：用户/助手消息行、路由归属（`request/context`/`request/header`）、
  无 usage 步骤、缓存失效（`updatedAt`）、预算内续扫、索引落盘与损坏回退；
- 自动批准规则匹配、审计筛选、并发状态写入；
- **v0.10.0 隧道**：`https→wss` 地址换算、域名清洗（拒绝 scheme/路径/端口残留）、
  快速隧道的 URL 捕获与就绪状态、命名隧道缺 token/域名的失败文案、token 不出现在
  日志、二进制缺失退化为 `missing` 而不是崩溃、进程组回收、设置与 token 落盘后
  重载（`state.json` 不含 token、`tunnel-token` 为 0600）；
- **v0.10.1 / v0.11.0 路径与地址同步**：`cf-connecting-ip` → 公网、代理只转发自身回环不算隧道、
  局域网与 IPv4-mapped 地址、`x-forwarded-proto` 强制 wss、缺 Host 头不生成残 URL、
  设备重载后仍记住上次走的路径；`hello` 的 `route`/`endpoints` 解析（老桥缺字段时为空）、
  `gateway-endpoints` 推送的过滤与「未知帧不当成推送」；
  E2E 里真隧道换域名后，**仍连着局域网的那台手机**收到新地址且列表仍带局域网入口；
- 管理面板 HTML 与 `/api/pairing`、`/api/mode`、`/api/rules`、`/api/audit`；
  审计/日志/诊断包导出、日志筛选、连通性探测（本机 401）、危险区关键字校验与
  吊销全部/身份重置；
- HITL 的 mobile-vs-desktop 竞速、问答校验、重放、自动批准。

面板外观自查（不需要真实宿主，也不碰正在跑的桥）：

```bash
node scripts/panel-preview.mjs   # 起一个只读的面板预览：真 panel.html + 假数据
open http://127.0.0.1:4599/?theme=light   # 也可以 ?theme=dark
node scripts/panel-probe.mjs     # 需要真实行为时用这个：起真的网关 + 管理员 + 隧道
```

真实宿主（桌面版正在运行时）：

```bash
node scripts/live-check.mjs     # 配对 → 会话 → 订阅 → 历史 → 真实模型轮
node scripts/live-hitl.mjs      # 触发 ask_user，从“手机侧”回答，等 turn 结束
node scripts/live-approval.mjs  # 切 workspace-write，触发 bash 升级审批（允许/拒绝）
node scripts/live-files.mjs     # 工作区列表、文件读/搜索、git status/diff/log
node scripts/live-run.mjs --workspace Harness
                                # P3 写/冲突/编辑/删除 + 命令 + 端口探测 + 终端 + jobs + schedule
node scripts/live-control.mjs --workspace Harness [--tool]
                                # P5 主机/插件/模型/设置 + 下载 + 通知；--tool 跑一轮真实
                                # agent turn 调 notify_phone / send_file_to_phone
node scripts/live-usage.mjs     # v0.8.0 用量折叠：逐轮扫到 complete，打印行数/模型分布，
                                # 并与会话投影的 tokenUsage 对账（首轮全扫耗时就在这里看）
```

脚本默认走 `127.0.0.1:3085`，`--cleanup` 会在结束时吊销测试设备。
`live-run` 必须显式给 `--workspace`（按路径或标题匹配）：它会写入一个探针文件并在结束时删除，
同时创建一个空白测试会话（终端 Remote 需要 sessionId），会话 id 会打印出来。

## 实现约束

- **HITL 监听必须 `prepend`**：桌面 UI 的 answerer 在 waterfall 里直接认领请求且不调用
  `next()`；后注册的监听永远收不到。桥接器用 `{ global: true, prepend: true }` 抢到最前，
  再与 `next()`（桌面链）竞速；手机先答时 abort 桥接自己的 signal 撤回桌面卡。
- **审批请求不携带工具参数**：自动批准只能按工具名匹配。桥内命令不属于任何 agent turn，
  `ctx.approval.request()` 在 turn 外会被宿主直接拒绝，所以不能用宿主 waterfall；
  `commandApproval: desktop` 用桥自己的待批准队列，本机面板是唯一批准方。
- **桌面审批是阻塞式 hb 调用**：`run.commands.start` 会等本机面板决定（默认 120 秒，
  可配 5 秒–15 分钟），超时/拒绝/发起设备断线都回 `run/approval-*` 错误；批准后才调用
  `ctx.shell`。手机端可收到 `run.approval-requested` / `run.approval-resolved`，但批准按钮
  只在回环面板出现。
- **pid 用 `$$` 包装捕获**：宿主 `ctx.shell` 不返回进程 id，桥在用户命令前追加
  `printf '%s' "$$" > <pidfile>`（只写文件，不产生输出），再沿该 bash 的进程树找监听端口；
  兼容 `exec` 与 npm/node 多级子进程。pid 文件 0700，结束即删。
- **scope 在服务端校验**：不能依赖客户端自律；旧客户端看不到 `scopes` 也照样会被拒。
- **写入以版本为前置**：`files.write`/`files.edit` 对已存在的文件要求 `expectedVersion`；
  缺少时回 `files/version-required`，不匹配回 `files/version-conflict`（带 `currentVersion`）。
  只有显式 `force:true` 才跳过版本检查。
- **删除/重命名不跟随末端 symlink**：写文件跟随链接（编辑链接就是编辑目标），但删除/重命名
  作用于链接本身，避免借链接删掉工作区外的文件。
- **上传先落盘再原子替换**：分块写入 `~/.dsh/harness-bridge/uploads/<id>.part`，
  `finish` 校验大小与 sha256 后 `rename`；跨卷时退化为同目录临时文件 + `rename`。
- **下载固定 fd**：`files.download.begin` 打开文件并算一次 sha256，后续 chunk 从同一
  fd 按 offset 读，文件被 rename 也不会换包；会话 10 分钟无活动自动关闭。
- **设置写入 fail-closed**：`settingsWritable` 为空时 `control.settings.update` 全部拒绝；
  只有逐键命中（`ns.key` 或 `ns.*`）的补丁才转发给宿主 `settings` Remote。
- **通知只在本机**：收件箱落 `~/.dsh/harness-bridge/notify.json`，在线才推
  `notify.raised`；不做系统级远程推送。`send_file_to_phone` 只发下载会话，不内联文件。
- **命令工作目录必须落在 dsh 工作区内**：`workspaceId` 或 `cwd` 二选一；绝对路径会
  realpath 后逐个工作区根校验，越界回 `run/outside-workspace`。
- **终端上行由服务端编号**：客户端只发 `data`/`cols/rows`，桥维护单调 `sequence` 并转发
  ack；每条 WebSocket 连接持有自己的 attachment，断线即 abort 上游流。
- **host jobs 不提供进程 id**：因此没有 `run.jobs.ports`；桥内命令走 pid 捕获，已支持
  `run.commands.ports`。host job 日志按绝对字节偏移轮询，不会移动模型侧的 job 游标。
- **监听重建是“先应答、后切换”**：`POST /api/network` 先返回新面板地址，再关闭旧监听、
  建立新监听；失败会回滚 `state.json` 并用旧地址重启。切换会断开所有在线设备。
- **3085 是稳定入口不是唯一监听**：端口改离 3085 后，额外起一个只绑 `127.0.0.1:3085`
  的发现服务，`/__bridge` 返回真实面板地址、`/` 302 过去并保留 `?theme` 查询串；
  它不代理任何 API。
- **mDNS 只广播不浏览**：`MdnsAdvertiser` 绑定 `5353`（`reuseAddr`）加入组播，
  应答 `_harness-bridge._tcp.local` 的 PTR/SRV/TXT/A；`stop()` 发 TTL=0 goodbye。
  gateway 关闭模式或插件停止时广播随之停止。

## 目录

```
lib/
  index.mjs       Cordis 入口（ctx.inject 等待 host 服务；注册 Agent 通知工具）
  config.mjs      Schemastery 配置
  store.mjs       设备/配对/规则/审计/状态（含面板写入的 network/approval/mDNS 设置）
  workspace.mjs   工作区路径围栏、读/写/编辑/上传/下载、watch、Git 读写
  run.mjs         命令运行器（ctx.shell）、pid 捕获、输出环、终端 attachment 与上行队列
  ports.mjs       pid 进程树 + lsof/ss//proc 的监听端口探测
  approval.mjs    桌面逐条命令批准队列（超时/断线取消/单胜方）
  mdns.mjs        自研 DNS-SD responder（PTR/SRV/TXT/A）
  discovery.mjs   3085 面板发现与 302 跳转
  control.mjs     主机控制（状态/插件/模型/供应商/设置/日志）
  notify.mjs      通知收件箱与 notify_phone / send_file_to_phone 工具定义
  host.mjs        typertGateway + connection Peer 适配
  gateway.mjs     LAN WS 网关（dsh-mobile-v1 核心帧 + hb1 信封 + scope 强制 + 热重建监听）
  hitl.mjs        审批/问答 waterfall 桥（prepend + 竞速）
  admin.mjs       loopback 管理 API（状态/配对/设备/策略/网络/审批/导出/探测/危险区）
  panel.html      独立管理面板（跟随宿主主题）
client/client.js  dsh 侧边栏入口 + 应用内面板浮层 + 设置卡片
assets/icon.svg   插件页图标
scripts/          真实宿主 E2E 脚本（live-check / live-hitl / live-approval / live-files / live-run / live-control）
```
