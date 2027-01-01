# dsh-mesh

[English](README.en.md) · 中文 · [日本語](README.ja.md)

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/%40dsh--mesh%2Fplugin-0.1.21-4f6ef7" alt="@dsh-mesh/plugin">
  <a href="docs/personal-agent-swarm.zh.md"><img src="https://img.shields.io/badge/Personal%20Agent%20Swarm-文档-8a5cf6" alt="个人 AI 蜂群文档"></a>
</p>

**DSH Orb「Personal Agent Swarm · 个人 AI 蜂群」架构的互联与记忆底座。**

`dsh-mesh` 让装在不同电脑、手机、平板和云电脑上的 DeepSeek Harness（DSH）Agent 连成一张端到端加密的设备网络：**共享跨端超级记忆、互相传文件与互相操控、在原机离线时按备份记录接力**——多设备不再只是「能远程连一下」，而是形成共享记忆、互相协作、离线接力的**蜂群智慧**。

本仓库包含三部分核心产物：

1. **蜂群互联核心引擎与 DSH 插件**（`packages/mesh` → `@dsh-mesh/mesh`，打包产物为 `packages/mesh-plugin` → `@dsh-mesh/plugin`）：设备配对与多设备树、跨端超级记忆引擎与零知识密文信箱、记忆驱动的确定性文件备份与高速传输、Orb Drop 隔空快传、跨端直连文件/命令工具与远程键鼠输入路由。
2. **互联服务端**（`apps/server`，`@dsh-remote/server`）：账号与配对认证、设备发现、WebRTC 信令与 TURN 凭据、Noise 密文中继（Relay）、双部署模式（`personal` / `account`）以及可选的记忆密文信箱。服务器只转发密文，默认不存任何记忆数据。
3. **扩展后的 Remote 协议与传输底座**（`packages/plugin`、`packages/protocol`、`packages/crypto`、`packages/webrtc`、`packages/client-core` 等）：本仓库是 [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) 的 fork（保留其 `ds-harness-remote` 包与 Remote 远程工作区能力），在其 Noise IK 端到端加密协议、Host/Client 运行时与 WebRTC 传输之上扩展了 `mesh.*` RPC、二进制备份/快传协议、远程输入等能力。

> **和上游是什么关系？** 根目录的 `package.json`（包名 `ds-harness-remote`）与 `packages/plugin` 仍然保留了上游 Remote 插件的完整形态（侧栏 Remote 入口、远程工作区、ACP / Codex 工作区支持等），方便协议互通与上游同步；而面向 DSH Orb 蜂群的「互联 / 超级记忆 / 快传」能力由独立的 `@dsh-mesh/plugin` 提供，**两者入口不同，普通用户不要混装**（见下文「我该装哪个」）。

---

## 我该装哪个？（重要）

从宣传片找过来的用户，**绝大多数情况下不需要单独安装本仓库里的任何插件包**——`@dsh-mesh/plugin` 已经被打包进下面两个产品里：

| 你要做什么 | 去哪里下载 / 安装 | 是否已经内置本仓库的引擎 |
| --- | --- | --- |
| **在电脑上用悬浮球 + 蜂群互联**（macOS / Windows） | 桌面插件 [`dsh-orb`](https://github.com/mini-yifan/dsh-orb-cordis)：DSH 插件页输入 `dsh-orb` 或 `dsh plugin add dsh-orb`（跨端记忆、备份、快传、远程输入推荐 **0.4.0+**） | **已内置**：构建时把 `@dsh-mesh/plugin` 装进 `dsh-orb` 包（作为 `dsh-orb/mesh` 挂载） |
| **在手机上用 DSH + 蜂群互联**（Android 8.0+ arm64） | 手机 App [DSH Orb](https://github.com/mini-yifan/dsh-orb-android)：在 [www.dshorb.top](https://www.dshorb.top/) 或 Releases 下载 APK | **已内置**：构建时把 `@dsh-mesh/plugin` tarball 注入 App 本机 Linux 运行环境 |
| **搭一个自己的蜂群服务器 / 定制分发给团队** | **本仓库**（`apps/server` 与 `packages/mesh-plugin`） | 见下文「自部署互联服务器」与「源码构建与二次集成」 |

> **注意区分另一个 Android App**：本仓库 `apps/android` 目录里是上游 `ds-harness-remote` 的 React Native / Expo 客户端（用于连接上游 Remote Host）；DSH Orb 蜂群宣传片里的手机 App 是独立的 Flutter 应用，源码在 **[mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android)**。同样，`apps/browser`（Chrome/Edge 扩展入口）和 `apps/vscode` 属于上游 Remote 生态组件。

### 生态三仓一览

| 仓库 | 角色 | 许可证 |
| --- | --- | --- |
| [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis) | 桌面 `dsh-orb` 悬浮球插件（Computer Use、双轨 Agent、语音、内置互联与超级记忆 UI） | MIT |
| [mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android) | 手机 DSH Orb App（本机 DSH 引擎、手机操控、悬浮球、互联/超级记忆/远程遥控界面） | AGPL-3.0（`sdk/`、`examples/` 为 MIT） |
| **mini-yifan/dsh-mesh**（本仓库） | 蜂群底层引擎、打包插件 `@dsh-mesh/plugin`、互联服务端与 Remote 加密协议栈 | MIT |

深入阅读：**[Personal Agent Swarm · 个人 AI 蜂群架构与协议说明](docs/personal-agent-swarm.zh.md)**（英文版：[English](docs/personal-agent-swarm.md)）。

---

## 「蜂群」在本仓库是怎么落地的

宣传片提出的三步架构，与本仓库模块一一对应：

### 1. 每一台设备都足够能干（本仓库提供互联与底座，不取代单端能力）

单设备本身的「能干」由桌面插件（13 个 Computer Use GUI 工具 + 后台 `code_agent`）和手机 App（本机 DSH 引擎 + 手机操控无障碍）提供。本仓库负责让这些能干节点互相**看得见、连得上、管得住**：

- **设备树与在线状态**：`MeshService` 维护本机与账号下其他设备的节点列表、工作区与远端会话目录（`tree` / `nodes` / `status`），支持修改「本机名称」（重名自动加序号）与设备在线状态推送（SSE `/.dsh-mesh/v1/events`）。
- **两种入网方式，对应服务端两种模式**：
  - **账号 + 浏览器授权入网**（服务端 `DSH_MESH_MODE=account` 时，也是官方 `dshorb.top` 的方式）：在设备端打开「加入互联」开关 → 客户端调用 `POST /api/v1/link/start` 并打开浏览器授权页 → 用户在网页用邮箱验证码登录并点击同意 → 设备端轮询 `/link/poll` 拿到配对好的身份凭据自动完成配对。**无需手动复制配对码**。
  - **配对串 / 配对码入网**（服务端 `personal` 模式，或任何有配对管理页的部署）：粘贴形如 `dshmesh://<host>/pair?v=1&code=<8位码>[&fp=<证书指纹>]` 的配对串或扫二维码（`parsePairing` 解析并严格校验协议、版本、配对码与指纹格式），或手动填地址 + 配对码 + 指纹。配对是一次性的（`CODE_USED` / `CODE_EXPIRED` 有明确错误码），重复名称自动处理。

### 2. 共享跨端超级记忆（`SuperMemoryManager` + `SuperMemoryStore` + `memory-crypto`）

- **统一数据模型**：本地用 Node 内置 `node:sqlite` 存于独立的 `super-memory.sqlite`（不依赖原生编译 SQLite 模块，与手机「伙伴小屋」数据库完全隔离）：
  - **Episodes（工作事件）**：记录标题、摘要、未收尾事项 `openLoops`、标签、来源设备、文件产物与备份回执；区分类型筛选。
  - **Facts（长期记忆）**：类别为 `profile`（个人画像）、`preference`（偏好习惯）、`project`（项目）、`note`（备忘）；核心常驻画像每次对话注入，其余按相关性召回。
  - **OpLog（操作日志）**：所有写入、更新、删除都落成带来源序号与幂等标识的 OpLog 条目，作为跨端同步的原子单位。
- **混合异步提炼（`memory-distiller.ts`）**：
  - 文件改动、子 Agent 完成、明确笔记即时提炼；纯对话缓冲 3 轮或 15 秒空闲后批量提炼。
  - 一次轻量 `llm.stream` 调用生成摘要、`aliases`（口语同义词，供免向量库的中英文召回）和事实 `add` / `update` 纠偏动作；模型异常自动回退到确定性本地规则兜底，记忆不丢。
  - **事实回执与文字摘要严格分离**：文件备份坐标、`sha256` 和校验状态由后台 Worker **代码**写入（`VERIFIED_BACKUP` 回执），绝不让模型编造路径或回执。
  - 入库前对文本执行 `redactSensitiveText` 脱敏；支持手动 `memory_note` 保存 / 更新 / 全端真删（墓碑 OpLog，可选 `deleteBackup` 联动删备份文件副本）。
- **本地零模型调用召回（`memory-tools.ts` 与召回逻辑）**：发消息前在本机直接拼装三块轻量上下文（设备与备份态势简报、近期跨端活动简报、本地关键词/别名匹配记忆），无额外 LLM 调用、无向量数据库依赖。Agent 也可主动调 `memory_search`（紧凑索引，默认每类 10 条最多 30）再 `memory_get`（按 id 或短前缀取 1–10 条的完整路径、`VERIFIED_BACKUP` 回执、`sha256`、`smartPeek`、`openLoops`）。
- **平等节点同步 + 严格 0 服务器落盘**：
  - `propagateOps` 首先通过各在线设备间的 **Noise IK**（`Noise_IK_25519_ChaChaPoly_SHA256`）加密通道直接推送 `mesh.memory.push`；连接建立或手动同步时通过 `mesh.memory.watermarks` / `mesh.memory.pull` 互换水位双向增量补齐（支持多跳 Gossip 摆渡）。
  - **零存储红线**：`offlineMailboxEnabled` 为 `false`（默认）时，推完在线设备立即 `return`，**一行服务器信箱请求都不会发出**。
- **可选零知识「离线加密暂存信箱」**（`offlineMailboxEnabled = true` 时启用）：
  - 仅把**未在线直推成功**的目标设备的增量 OpLog，用群共享 Sync Key（32 字节，**AES-256-GCM** 信封加密）加密成密文包上传到服务器 `/api/v1/memory/mailbox/put`；Sync Key 通过 Peer 间 Noise E2EE 通道交换（`mesh.memory.keyExchange`）收敛，**服务器永远看不到密钥**。
  - 服务端 `MailboxStore` 强制约束：单信封密文上限 **256 KiB**；仅按 `owner`（账号隔离域）与目标 `nodeId` 存取；离线设备拉取（`pull`）并回执（`ack`）后，将其从 `pendingNodeIds` 移除，**当 `pendingNodeIds` 清空时立即从持久化文件中物理删除该信封**；设备撤销时调用 `removeNode` 清理未投递项；默认 TTL **7 天**（上限 14 天）到期销毁。还有每账号与全局条数/字节配额兜底（单账号最多 200 信封 / 2 MiB，全局最多 4000 信封 / 16 MiB）。
  - **绝不存文件**：信箱 schema 只接受文本增量密文，任何附件或备份文件都不经过信箱。

### 3. 互传文件、互相操控与离线接力

#### 3.1 跨端模型工具（给 Agent 用的「手」）

| 子路径入口 / 工具 | 功能与约束 |
| --- | --- |
| `@dsh-mesh/plugin/device-agent`<br>`device_agent`、`device_agent_devices`、`device_agent_status`、`device_agent_stop` | 把完整任务派到目标设备的 Agent 会话执行（多步代码、文档、构建、操控目标机软件或 App），支持传入本地附件、指定会话 `session_id` 追加修改（`mode: "interrupt"` 默认立即打断执行，`"queue"` 排队）和停止远端任务 |
| `@dsh-mesh/plugin/remote-direct-tools`<br>`remote_fs_roots` / `list` / `search` / `read` / `write` / `manage` / `copy`、`remote_exec` | 不经目标端 LLM 直接操作远端文件系统与 shell。`remote_fs_roots` 发现桌面/下载/文档/盘符或手机 `/sdcard/DCIM` 等常用根目录及存储权限状态；`remote_fs_copy` 省略目标路径时自动落到目标机 `receiveDir`；每次调用强制要求 `purpose` 审计目的 |
| `@dsh-mesh/plugin/memory-tools`<br>`memory_search`、`memory_get`、`memory_note`、`backup_files` | 检索记忆详情、保存/更新/全端真删记忆、显式批量备份本地文件或文件夹（> 50 文件或 > 200 MB 的大文件夹需用户确认后 `confirmed: true`） |
| `@dsh-mesh/plugin/return-files`<br>`mesh_return_files` | 后台跨端任务完成前显式声明要交还给发起方的产物文件路径 |

**`remote_exec` 的两级审批（`command-policy.ts`）**：
- 采用**严格只读白名单 + 语法护栏**（管道两侧均为白名单只读命令才放行），判为 `readonly` 的命令免确认直接执行，但先过 `assertNotSensitiveCommand` 防止白名单命令变体读取密钥；
- 其余一律 `requires_approval`：在发起端弹出「跨设备命令执行确认」卡片展示目的、设备、目录与**脱敏后的命令**（`redactCommand`），用户允许才下发；被拒绝或确认不可用时返回稳定原因码并记入审计。超时上限 `120s`。

#### 3.2 记忆驱动的文件备份（`backup-client.ts` 与 Host 端备份桥）

- **后台确定性 Worker**：串行队列执行备份任务，0 推理 Token。文件到达目标并 **SHA-256 原子校验落盘**后，回执（设备名、目标路径、哈希、大小等）才写入记忆并广播；目标离线或失败如实记为未备份。
- **高速协议（同样被 Orb Drop 复用思路）**：
  - **直连优先**：优先 LAN / P2P 直连（512 KiB 分块），失败回落加密 Relay（256 KiB 分块）；并发窗口固定上限 **4**（给 `MAX_IN_FLIGHT` 控制与聊天消息留出余量，杜绝大文件阻塞交互）；失败有界重试。
  - **去重与增量**：整文件 SHA-256 探测秒传（`already_synced`）；`.pptx` / `.docx` / `.xlsx` 等 ZIP 容器做 **ZIP 条目级差异**（`zip-delta`）；其他文件做 **FastCDC 内容定义块差异**（`block-delta`）；支持基于暂存位图的断点续传（`resumeIndices`）与智能压缩（`smartCompress`）。
  - **二进制载荷**：对端声明能力位 `mesh.backup.binary.v1` 时使用原始 `"DSHB"` 二进制分帧，减少编码开销。
- **接收端治理**：Host 端备份接收桥控制落盘目录（`backupDir`）、单文件上限（桌面 UI 允许 1–500 MB，默认 100 MB）与接收磁盘配额（默认 10 GB）。
- **路由铁律（FR-B5 落地）**：原设备在线优先回原设备；只有原设备离线、记忆中存在该文件的 `VERIFIED_BACKUP` 回执、且备份机当前在线时才调度备份机副本继续干活；没有回执绝不盲目翻备份机目录。

#### 3.3 Orb Drop 隔空快传（`drop-client.ts`）

- 面向桌面「把文件拖到悬浮球」的设备快传条：预扫描（`inspectDropPaths`）统计文件数/体积/类型、过滤 Office 锁文件（`~$*`）、`.DS_Store`、`*.tmp`、`*.part` 等垃圾文件，并对所有路径执行 `RemoteFsGuard` 凭据黑名单与符号链接检查。
- 走与备份同源的高速分块与二进制协议（能力位 `mesh.drop.binary.v1`），**0 LLM Token、绝不写入超级记忆**，接收端落盘到 `receiveDir`（同名自动重命名不覆盖），接收方触发 `onBatchReceived` 发系统通知。
- 大批量保护：快传超过 **200 个文件或 500 MB**、电脑备份超过 **50 个文件或 200 MB** 时需确认。
- 本机接收开关 `prefs.dropEnabled`（默认 `true`）：关掉后 `dropHost` 拒绝接收他端快传，但不影响 AI 对话里用 `remote_fs_copy` 传文件。

#### 3.4 远程键鼠与电脑应用联动（Remote Input）

- 本仓库定义并转发远程输入 RPC（鼠标移动/按下/抬起/点击/滚轮、组合键、文本输入、`releaseAll`、桌面 App 启动、远程悬浮球 `orb` pin/draft/send 与头像快照等），Host 端只有在本机 `prefs.allowIncoming` 为 true 时才暴露 `remoteInput` 桥。
- 具体的键鼠模拟由宿主产品通过 Cordis 服务 **`orbRemoteInput`** 动态注入（桌面 `dsh-orb` 在 macOS / Windows 用 native `koffi` 实现；Android 本机引擎不提供桌面键鼠后端，因此手机主要作为**发起方**去遥控电脑）。
- 手机 App 的「远程遥控」界面直接消费这套能力：触控板手势、快捷键、打字/语音到光标、快捷启动电脑软件、切换电脑悬浮球。

---

## 安全与权限模型（写清边界）

- **传输层端到端加密**：沿用上游 `ds-harness-remote` 固定的 `Noise_IK_25519_ChaChaPoly_SHA256` 套件（详见 [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)）。LAN、P2P、TURN、WebSocket Relay 只是承载密文的不同管道，密码套件不随网络路径变化。
- **双层授权与信任假设**：连接同时要求服务端账号 membership（同账号、未撤销）与本地身份公钥 pinning（已知 `deviceId` 公钥变化即拒绝，报 `identity_mismatch`）。首次与同账号新设备配对时公钥由服务端设备列表分发（首次固定信任），因此使用者需信任所用互联服务端的账号管理；不信任公共服务端可自建。
- **敏感路径硬黑名单（`RemoteFsGuard`）**：跨端文件桥、备份桥、快传桥统一执行。默认拦截 `.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker/config.json`、`.npmrc`、`.netrc`、`~/.dsh/auth*` 族、macOS 钥匙串目录、Windows 凭据目录、`/etc/shadow`、`/proc/self/environ`、`/proc/environ` 以及本插件 `stateDir`；对不存在的写入目标也会解析最近现存祖先目录的真实路径（防符号链接父目录逃逸），命中抛 `SENSITIVE_PATH_DENIED`。
- **入站准入（`admitPeer`）**：`prefs.allowIncoming` 是总开关；`allowedCallers` 是设备 `deviceId` 或名称白名单——**空数组表示允许本账号任意设备**，非空则只放行名单内设备。每次入站连接实时调用 `prefsProvider` 检查，改配置立即生效。
- **互联审计日志（`audit-log.ts`）**：只记录时间、方向（本机访问他端 / 他端访问本机）、对端设备、任务目的 `purpose`、操作类别（读/写/传输/变更/命令）、审批结果（自动只读/用户允许/用户拒绝）与执行结果；**不存文件内容**。本机路由支持查询（`GET /audit`）与清空（`DELETE /audit`）。
- **服务端隐私细节**：`personal` 模式的 Caddy 配置只把设备控制面与 WebSocket 暴露在公网 443，管理页只绑定 `127.0.0.1:8080`（需 SSH 隧道访问），公网访问 `/api/v1/admin/*` 返回 404；`account` 的 Caddy 日志过滤器显式剥除 query string（可能携带 link id）与请求头/TLS 冗余元数据。设备上线凭证 refresh 支持响应丢失恢复与重放保护（见协议文档）。

---

## 自部署互联服务器（`apps/server`）

服务端是独立 Node 进程（不打包在设备插件里），代码在 `apps/server`，容器构建文件在 `apps/server/Dockerfile` 与 `deploy/`。CI 在打 `v*` tag 时会构建 `linux/amd64` 与 `linux/arm64` 多架构镜像并推送到 `ghcr.io/<owner>/dsh-mesh/server`（例如 `ghcr.io/mini-yifan/dsh-mesh/server`）；从源码构建永远可用（`deploy/compose*.yaml` 默认就是本地源码 `build`）。

### 两种部署模式怎么选

| 对比项 | `personal`（个人模式，默认） | `account`（账号模式，官方 `dshorb.top` 用的方式） |
| :--- | :--- | :--- |
| 信任域 | 一个部署 = 一个信任域 | 一个邮箱账号 = 一个信任域（多租户隔离） |
| 入网方式 | 管理员密码登录管理页生成**一次性配对码 / 配对串**，设备端用「手动配对」或粘贴 `dshmesh://…` 入网 | 设备端「加入互联」→ 浏览器打开门户用**邮箱验证码登录并授权**（设备授权轮询 `/api/v1/link/*` 自动完成配对）；门户里也能生成配对串 |
| 网页门户 | 有简易管理页，**仅监听 `127.0.0.1:8080`**（公网 443 的 Caddy 只反代设备控制 API 与 WebSocket，屏蔽 `/admin` 与登录页） | 完整公网 SPA 门户（登录、`/app/login` 授权、设备列表、配对码管理等） |
| 邮件服务 | **不需要** | 需要 SMTP（阿里云邮件推送、SES、Resend、Mailgun 等通用 SMTP）；本地试用可临时用 `console` 打日志（公网地址下默认拒绝 `console` 模式，除非显式设 `DSH_MESH_ALLOW_CONSOLE_MAIL=1`——公网千万别开） |
| 账号与路由差异 | **不挂载** `/api/v1/auth/email/*`、`/api/v1/portal/*`、`/api/v1/link/*`（请求返回 **404 属正常设计**） | 挂载账号、门户与设备授权接口；`accounts.sqlite3` 存账号/验证码挑战/会话，设备状态仍在 `state.json` |
| 密文信箱接口 | **两种模式都支持**（`/api/v1/memory/mailbox/put|pull|ack|clear`，仅用户开信箱开关时才有流量） | 同左 |
| TLS 与指纹固定 | 默认自签证书 + `fp`（SPKI SHA-256）证书指纹固定，无需公网域名 | 公网正式证书（Caddy 自动签发），客户端用系统 CA 校验（`DSH_SERVER_CERT_FINGERPRINT` 留空） |

> **自部署最常见的坑**：搭了 `personal` 服务器却在客户端点「加入互联」等浏览器邮箱登录页——`personal` 模式根本不挂载 `/link/*` 与邮箱登录接口（返回 404），请改用管理页里的**配对串**「手动配对」；想要「打开开关跳网页登录授权」的体验，请部署 `account` 模式。

### 方式一：个人快速自建（`personal`，适合 1–3 台自己的设备，无需域名邮箱）

在服务器上（需 Docker 与 docker compose）：

```bash
git clone https://github.com/mini-yifan/dsh-mesh.git
cd dsh-mesh/deploy

# 1) 生成自签证书并算出 SPKI 指纹（把 SERVER_IP 换成你的公网 IP）
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 3650 \
  -subj "/CN=$SERVER_IP" -addext "subjectAltName=IP:$SERVER_IP"
openssl x509 -in certs/cert.pem -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl base64 -A | tr '+/' '-_' | tr -d '='
# 上面最后一行输出就是 43 位 SPKI 指纹，填进下面 server.env 的 DSH_SERVER_CERT_FINGERPRINT

# 2) 填写配置
cp server.env.example server.env
chmod 600 server.env
```

编辑 `server.env`：
- `DSH_MESH_MODE=personal`（默认即是）
- `DSH_SERVER_PUBLIC_URL=https://<你的服务器IP>`（必须带 `https://`，不带路径）
- `DSH_SERVER_ACCOUNT=<管理员账号标识>`、`DSH_SERVER_PASSWORD=<至少 12 位强密码>`
- `DSH_SERVER_CERT_FINGERPRINT=<上面算出的 43 位指纹>`

启动与验证：

```bash
docker compose up -d --build
curl -k https://127.0.0.1/health     # 期望返回 {"status":"ok","meshApi":1,...}
```

查看管理页、生成配对串（默认公网不暴露管理页，走 SSH 本地转发）：

```bash
ssh -L 8080:127.0.0.1:8080 root@<服务器IP>
# 本地浏览器打开 http://127.0.0.1:8080 ，登录后生成配对码 / 配对串
```

在每台设备（桌面 `设置 → dsh-orb互联` 或手机「互联」页）的「手动配对」里粘贴 `dshmesh://<IP>/pair?v=1&code=…&fp=…`（或填服务器地址 + 8 位配对码 + 指纹）即可连接。换证书时只要保留原私钥（或更新指纹并让设备重新配对），注意客户端固定的是 SPKI 公钥指纹。

详细步骤、参数说明与 SSH 隧道用法见 [deploy/README.md](deploy/README.md)。

### 方式二：完整账号门户（`account`，适合自己团队多人多账号使用）

需要：**一个解析到服务器的公网域名**（80/443 可达，供 Caddy 自动签 TLS）+ **一个 SMTP 发信服务**。

1. 在域名解析商处加 A 记录指向服务器。
2. 准备 `deploy/server.env`：基于 `cp deploy/server.env.example deploy/server.env` 修改：
   - `DSH_MESH_MODE=account`
   - `DSH_SERVER_PUBLIC_URL=https://mesh.你的域名.com`（必须与浏览器访问的 origin 完全一致，含协议与端口、不带路径；否则 Caddy/服务端 Origin 校验会拒绝静态资源或报 403 白屏）
   - `DSH_MESH_ACCOUNT_PEPPER=<至少 32 字符随机密钥>`（生成：`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`；注意**轮换它会使所有未完成的邮箱验证码和网页登录会话失效**，但已配对设备凭据存在哈希里不受影响）
   - 邮件配置：`DSH_MESH_MAIL_TRANSPORT=smtp`，填 `DSH_MESH_SMTP_HOST` / `DSH_MESH_SMTP_PORT`（465 隐式 TLS 或 25/587 STARTTLS）/ `DSH_MESH_SMTP_SECURITY`（`ssl` / `starttls`）/ `DSH_MESH_SMTP_USERNAME` / `DSH_MESH_SMTP_PASSWORD` / `DSH_MESH_MAIL_FROM`；也可用区域快捷变量 `DSH_MESH_MAIL_REGION`（`cn-hangzhou` 等阿里云区域）
   - 可选：`DSH_MESH_INVITE_CODE=<注册邀请码>`（限制陌生人随意注册）、`DSH_MESH_ADMIN_EMAILS=<逗号分隔的管理员邮箱>`
3. **准备 Caddy 配置**：本仓库的 `deploy/Caddyfile.account` 是作者生产环境 `dshorb.top` / `www.dshorb.top` 的专用配置（里面引用了外部官网容器 `dsh-orb-site` 和 `/app/update.json` 等更新下载路由）。自建其他域名时，请把 `deploy/Caddyfile.account` 复制一份改掉，或另写一个简洁的 `Caddyfile.selfhost`，内容只需把你的域名反代到 `server:8080`（保留 WebSocket 支持与 `X-Forwarded-For` 透传），并在 compose 里挂载它：

   ```caddyfile
   mesh.example.com {
       encode zstd gzip
       reverse_proxy server:8080 {
           header_up X-Forwarded-For {remote_host}
           header_up X-Real-IP {remote_host}
       }
   }
   ```

   如果使用 `compose.account.yaml`，将其中的 `./Caddyfile.account` 挂载路径改为你的配置文件路径（`compose.account.yaml` 已默认配置 `DSH_SERVER_HOST=0.0.0.0`、独立账号数据库卷与 `DSH_SERVER_TRUSTED_PROXY_IPS: 172.16.0.0/12` 信任 Docker 内网 Caddy）。
4. 启动与验证：

   ```bash
   cd deploy
   docker compose -f compose.account.yaml up -d --build
   # 检查健康状态（在容器网络内或经域名）
   curl https://mesh.example.com/health
   ```

5. 客户端配置：桌面 `设置 → dsh-orb互联` 选「其他服务器」填 `https://mesh.你的域名.com`（手机端填同一「服务器地址」），打开「加入互联」，浏览器跳转到你的域名门户完成邮箱验证码登录与授权即可。

更多账号模式设计、限流参数（验证码 TTL 600s、60s 发送冷却、每日发信上限等）与运维细节见 **[docs/server-accounts.md](docs/server-accounts.md)**；`deploy/server.env.example` 里有全部环境变量的注释说明（以 `apps/server/src/config.ts` 与 `account-config.ts` 的实际读取为准）。

### 自建服务器补充：STUN/TURN 与 Relay 限速

- 默认不配 ICE 时保持 Relay（服务器中继）能力；配置 `DSH_SERVER_STUN_URLS` 后有助于跨公网打通 P2P 直连。
- 如需 TURN 兜底（对称 NAT 环境），配置 `DSH_SERVER_TURN_URLS` 并搭配 coturn REST API 共享密钥（`DSH_SERVER_TURN_SECRET`，或静态 `DSH_SERVER_TURN_USERNAME` / `DSH_SERVER_TURN_PASSWORD` 二选一，不能同时设）：服务端只在双方建连时通过 `GET /api/v1/turn/credentials` 签发短期 TURN 凭据，不向客户端暴露主密钥。
- Relay 流量保护（可选）：`DSH_SERVER_RELAY_MAX_BPS_PER_LINK` 与 `DSH_SERVER_RELAY_MAX_BPS_GLOBAL` 开启基于 TCP 背压的无损字节限速，不丢帧、不打乱 Noise 帧序。

---

## 源码构建、打包与二次集成

### 仓库包结构

| 路径 | 包名 / 身份 | 说明 |
| --- | --- | --- |
| `packages/mesh` | `@dsh-mesh/mesh` | 蜂群核心 TypeScript 源码：`MeshService`、`MeshHost`、`SuperMemoryManager`、`BackupClient`、`DropClient`、记忆 SQLite 存储与加密、工具实现、本机 HTTP 路由 `registerMeshRoutes` |
| `packages/mesh-plugin` | `@dsh-mesh/plugin` | **对外分发单元**：`src/index.ts` 再导出 `@dsh-mesh/mesh`，tsdown 打包成无外部依赖麻烦的 `bundle/`，再确定性打包成 `dist-phone/dsh-mesh-plugin-<version>.tgz` |
| `packages/plugin`（及根目录） | `ds-harness-remote` | fork 自上游的 DSH Remote Host 插件运行时与内部桥接实现（`ds-harness-remote/internal` 导出 `HostPluginRuntime`、`RemoteFsBridge`、`BackupHostBridge`、Drop/RemoteInput 桥、`RemoteFsGuard` 等） |
| `packages/protocol` / `crypto` / `webrtc` / `client-core` | `@dsh-remote/*` | 线协议定义、Noise 加密、WebRTC 数据通道与自适应传输客户端核心 |
| `apps/server` | `@dsh-remote/server` | 互联服务端（Node HTTP/WebSocket + Vite 构建的门户 SPA） |

### 构建与打包 `@dsh-mesh/plugin`

环境：Node.js **24.x**（开发与 CI 基线为 `24.9.0`，代码使用内置 `node:sqlite`）与 `pnpm` **9.15.4**（根 `package.json` `packageManager` 字段钉死，可用 `corepack` 启用）。

```bash
pnpm install --frozen-lockfile

# 1) 先编译核心包 @dsh-mesh/mesh（src -> dist）
pnpm --filter @dsh-mesh/mesh build

# 2) 用 tsdown 打 bundle —— tsdown 二进制在仓库根 node_modules，必须在根目录上下文运行
cd packages/mesh-plugin
../../node_modules/.bin/tsdown --config tsdown.config.ts

# 3) 打成确定性的 phone tarball（固定 mtime/uid/gid、排序、零 gzip mtime，字节可复现）
pnpm pack:phone    # 运行 python3 scripts/pack-phone.py，产出 dist-phone/dsh-mesh-plugin-<version>.tgz
```

> **发新版纪律（极其重要）**：
> - `package.json` 与 `packages/mesh-plugin/dsh-plugin.json` 的 `version` **必须同步递增**；手机运行环境解包时校验 `DSH_PLUGIN_VERSION` 与包内 `package.json` 一致，不一致直接拒绝。
> - **只改版本号不等于交付**：两个消费方都不会自己重新构建这个包。打包后必须把它同步进桌面和手机仓库，否则它们还在静默打旧包：
>   - **桌面端**：把 tarball 同步到 `dsh-orb-cordis`——进入 `dsh-orb-cordis/packages/bundle` 运行 `node scripts/sync-mesh.mjs`（它会自动挑选 `../dsh-mesh/packages/mesh-plugin/dist-phone/` 下版本号最高的 `.tgz` 解压刷新 `vendor/mesh`；注意残留旧 `.tgz` 时要确认选到的是目标版本，建议 `diff -rq` 核对），随后重新 `pnpm --filter dsh-orb run pack` 打桌面插件包。
>   - **手机端**：把新 tarball 放入 `dsh-orb-android` 的运行时打包配置并更新 SHA-256 钉死值，重建 rootfs（见 `dsh-orb-android` 仓库 `runtime/` 与手机测试文档），重新构建 APK 或运行时包。
> - 完整的发布约束（为什么保留每个被引用的历史 tarball、两处 Agent prompt 必须同步改等）请读 **[packages/mesh-plugin/README.md](packages/mesh-plugin/README.md)**。

### 桌面与手机消费方是怎么接的

- **桌面 `dsh-orb`**：`packages/bundle/cordis.patch.yml` 把打包产物以内置子路径 `dsh-orb/mesh` 挂载：
  - 应用级（Host）行：`- id: dsh-mesh  name: 'dsh-orb/mesh'`（配置 `defaultServer: 'https://dshorb.top'` 等）；
  - Agent 工具行（Computer Use preset）：`dsh-orb/mesh/device-agent`、`dsh-orb/mesh/remote-direct-tools`、`dsh-orb/mesh/memory-tools`；后台回传预设挂载 `dsh-orb/mesh/return-files`；
  - 桌面 Host 另外提供 `orbRemoteInput` 服务供远程键鼠输入桥动态解析，并通过 `packages/host` 把 `/.dsh-orb/mesh/*` 适配到插件的 `/.dsh-mesh/v1/*` 契约，给主窗口设置页与互联 helper 窗口调用。
- **手机 DSH Orb Android**：`runtime/` 构建把 tarball 解进 rootfs 的插件目录，引擎 overlay（`cordis.patch.yml` 与 `phone-background.patch.yml`）把 `@dsh-mesh/plugin` 主入口挂到应用层，把 `device-agent` / `remote-direct-tools` / `memory-tools` / `return-files` 子路径以绝对路径挂进 `orb-phone` 与后台预设，并在提示词里写入跨端工具与记忆的路由规则。Android Flutter 页面通过 App ↔ 引擎 HTTP 桥调用同一套接口。

### 在自定义 Cordis 宿主里挂载（高级开发者）

如果你的环境本身运行着带 `typertGateway` 的 DeepSeek Harness Host（`@dsh-mesh/plugin` 运行依赖官方 `typertGateway`；本机 HTTP 管理路由额外使用可选的 `webServer` 与 `connection` 服务），可以按包导出直接挂载：

- 应用层插件：`id: dsh-mesh`，`name: '@dsh-mesh/plugin'`
- 模型预设工具子入口：
  - `@dsh-mesh/plugin/device-agent`
  - `@dsh-mesh/plugin/remote-direct-tools`
  - `@dsh-mesh/plugin/memory-tools`
  - （按需）`@dsh-mesh/plugin/return-files`

主要 `MeshConfig` 配置项（默认值见 `packages/mesh/src/config.ts`）：

| 字段 | 类型 / 默认 | 说明 |
| --- | --- | --- |
| `defaultServer` | `string`，默认空 | 界面「默认服务器」预填值；**源码包本身不内置公共服务器地址**（由分发方如 `dsh-orb` 注入 `https://dshorb.top`） |
| `deviceName` | `string` | 默认本机名称（不设则用主机名并规范化；重名会自动加序号） |
| `stateDir` | `string`，默认 `~/.dsh/dsh-mesh` | 身份密钥、配对状态、`memory-sync-key.json`、`super-memory.sqlite`、审计日志的存放根目录（按服务器 scope 分子目录隔离） |
| `receiveDir` | `string` | 默认文件接收目录（不填则按平台推导：桌面下载目录下 `dsh-mesh`，Android `/sdcard/Download/DSH-Go/mesh`） |
| `forceRelay` | `boolean`，默认 `false` | 强制只走服务器 Relay 中继，关闭 LAN/P2P/TURN 自适应直连升级 |
| `serverUrl` / `serverFingerprint` | `string` | 逃生舱配置：仅在本地 `state.json` 被移除等恢复场景下显式指定服务器与指纹，正常用配对/登录流程管理 |
| `mock` | `boolean`，默认 `false` | 纯本地静态假数据模式（仅用于 UI 联调，不产生真实连接或真实快传） |
| `logLevel` | `'debug' \| 'info' \| 'warn' \| 'error'`，默认 `'info'` | 插件日志级别 |

启动后会向 Cordis 上下文提供 **`mesh` 服务**（`MeshService` 实例，供同进程其他插件通过 `ctx.get('mesh')` 调用），并注册本机管理 HTTP 路由 `/.dsh-mesh/v1/*`（含鉴权检查与 loopback/同源保护）：

- 状态与配对：`GET /status`、`POST /pair`、`POST /unpair`、`POST /link`（开始浏览器授权）、`POST /link/poll`、`POST /link/cancel`、`GET /link/status`、`POST /name`
- 偏好与设备树：`GET/PUT /prefs`、`GET /nodes`、`GET /tree`、`GET /events`（SSE）、`GET /interactions`、`GET /tasks`、`GET/DELETE /audit`
- 超级记忆：`GET /memory/status`、`GET/PUT /memory/prefs`、`POST /memory/incognito`、`GET/POST /memory/items`、`POST /memory/sync`
- 备份与快传：`GET /backup/status`、`PUT /backup/prefs`、`POST /backup/files`、`POST /drop/inspect`、`POST /drop/send`、`GET /drop/jobs`、`GET /drop/events`

---

## 测试与验证命令

根 `package.json` 没有统一 `scripts` 脚本，请使用 `pnpm --filter` 指定包运行（这也是本仓库 CI 的方式）：

```bash
# 核心蜂群引擎测试（vitest）
pnpm --filter @dsh-mesh/mesh test
pnpm --filter @dsh-mesh/mesh check

# 类型检查与构建共享包 / Remote 插件（注意宿主机 Node 版本）
pnpm --filter ds-harness-remote build
pnpm --filter ds-harness-remote test

# 服务端类型检查、构建与测试
pnpm --filter @dsh-remote/server check
pnpm --filter @dsh-remote/server build
pnpm --filter @dsh-remote/server test
```

发布包校验脚本在 `scripts/` 下（如 `verify-dsh-plugin.mjs`、`verify-packed-webrtc.mjs` 等）；若本机 monorepo 子包依赖布局导致个别脚本解析失败，先看 `packages/mesh-plugin/README.md` 与 `AGENTS.md` 中记录的既有环境说明。跑跨设备真机验收前请注意：单元测试通过不等于跨公网 NAT、国产 ROM 后台或 Windows 管理员窗口场景已验证。

---

## 协议、兼容与上游文档导航

本仓库同时承载着上游 `ds-harness-remote` 的线协议演进与自定义扩展，阅读旧文档时注意区分「上游 Remote 远程工作区协议」与「DSH Orb 蜂群 `@dsh-mesh/plugin`」两套入口：

### 蜂群（Orb Mesh / Super Memory / Drop）相关

- **[Personal Agent Swarm 架构与协议深入说明](docs/personal-agent-swarm.zh.md)**（[English](docs/personal-agent-swarm.md)）— 本仓库视角的蜂群设计、数据模型、同步/信箱/备份协议、工具契约与安全模型
- [packages/mesh-plugin/README.md](packages/mesh-plugin/README.md) — `@dsh-mesh/plugin` 打包发布、版本与跨仓同步纪律（权威发布说明）
- [packages/plugin/README.md](packages/plugin/README.md) — `ds-harness-remote` 宿主插件与 Remote Tool 上下文注入说明（上游 Remote 工具与本仓库内部桥接的基础）
- [docs/device-pairing-v1.md](docs/device-pairing-v1.md) — 设备配对设计说明
- [docs/PRIVACY.md](docs/PRIVACY.md) — 上游 Remote 的隐私口径说明；蜂群超级记忆的「默认服务器 0 落盘 / 密文信箱」口径以本 README 与 [docs/personal-agent-swarm.zh.md](docs/personal-agent-swarm.zh.md) 为准

### 底层加密、网络与协议（上游基座 + 本仓库扩展）

- [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md) — Noise IK 加密套件、密钥与身份固定、双层授权及首次公钥信任边界（权威解释）
- [docs/network.md](docs/network.md) — 出站连接、LAN / P2P / TURN / Relay 自适应选路、NAT 与降级恢复
- [docs/protocol.md](docs/protocol.md) — Remote Protocol v1 线协议规范（Host/Client/Server 控制与数据通道基础）
- [docs/server-accounts.md](docs/server-accounts.md) — `DSH_MESH_MODE=account` 多账号服务端详细设计（与本仓库当前代码一致）
- [deploy/README.md](deploy/README.md) — `personal` 自签证书部署分步指南
- [docs/compatibility.zh.md](docs/compatibility.zh.md)（[English](docs/compatibility.md)）— 上游 Remote 插件与 DSH `0.2.x` 的 carrier/Session 兼容说明；DSH Orb 桌面 `dsh-orb@0.4.0` 本身按 `0.4.0-rc.1` 构建、声明兼容 `>=0.1.7-rc.2 <0.5.0-0`（蜂群 Host 插件运行依赖 `typertGateway` 等官方 carrier）
- [docs/README.md](docs/README.md) — 全部文档索引（含上游 `apps/android` / `apps/vscode` / ACP 集成等主题）

---

## 上游来源与致谢（重要）

本仓库基于 **[liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)**（作者：**李国宝 / liguobao**，[MIT License](LICENSE)）二次开发，并与之保持上游历史连接（git remote `upstream` 指向 `https://github.com/liguobao/ds-harness-remote.git`）。

没有上游奠定的 **Noise IK 端到端加密协议、Host/Client Typert 运行时封装、WebRTC (LAN/P2P/TURN) 自适应传输、Relay 中继与设备凭据模型**，就没有今天的 DSH Orb 蜂群互联底座。在此向作者李国宝及上游贡献者致谢。

本 fork 在其之上主要新增/修改了：

- 新增 `packages/mesh`（`@dsh-mesh/mesh`）与 `packages/mesh-plugin`（`@dsh-mesh/plugin`）作为独立打包分发的蜂群插件，不复用上游侧栏 UI；
- 新增跨端超级记忆引擎、AES-256-GCM 零知识信箱协议与后台备份 Worker，并在服务端扩展 `/api/v1/memory/mailbox/*` 密文信箱路由与约束；
- 在 Remote 底层桥中新增跨端直连文件/命令桥（`RemoteFsBridge` / `RemoteExecBridge`）、备份 Host 桥、Orb Drop 快传桥、远程键鼠输入桥与 `"DSHB"` 二进制高速帧、ZIP/块级增量传输；
- 服务端扩展 `DSH_MESH_MODE` 双模式（`personal` 与 `account` 多租户邮箱验证码账号体系、设备授权轮询、门户与账号隔离 SQLite 存储），以及 Relay 无损限速与连接选择日志等增强；
- 上游 Remote 原有的多后端远程工作区（ACP 接入 Codex、Cursor、Antigravity 等）与远程侧栏能力在根包 `ds-harness-remote` 中继续保留与维护，但其具体验证范围以上游文档与各版本 CI 为准，不等同于 DSH Orb 蜂群 UI 的验收范围。

## 许可证

[MIT](LICENSE)。上游衍生部分仍归原作者及贡献者所有并遵循 MIT 许可证；各子包内的第三方依赖遵循其各自许可证声明。

DSH Orb 与 dsh-mesh 均为社区开发者维护的开源项目，与 DeepSeek 无隶属、认可或合作关系。DeepSeek 名称与标识归其各自权利人所有。
