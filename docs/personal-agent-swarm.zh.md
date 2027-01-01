# Personal Agent Swarm · 个人 AI 蜂群架构与协议深入说明

[English](personal-agent-swarm.md) · **简体中文**

> **文档定位**：面向开发者、自部署运维和深度用户的**蜂群底座技术说明**。解释 `dsh-mesh` 仓库里的核心引擎、打包插件与互联服务端如何协同实现「共享记忆、互相协作、离线接力」。
>
> **事实来源**：以本仓库当前 `main` 分支源码为准——契约常量主要定义在 `packages/plugin/src/*contract.ts`，核心逻辑在 `packages/mesh/src/`，服务端逻辑在 `apps/server/src/`。若与其他早期设计稿有出入，以这些文件为准。
>
> **面向最终用户的上手说明**请看产品仓库：
> - 桌面插件 `dsh-orb`：[mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis)（仓库内 `docs/27-personal-agent-swarm.md`）
> - 手机 App DSH Orb：[mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android)（仓库内 `docs/personal-agent-swarm.md` / `.en.md`）

---

## 1. 组件边界与包职责

`dsh-mesh` 是 [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) 的 fork。理解它的关键是区分**「承载远端工作区 UI 的上游 Remote 插件」**与**「作为 DSH Orb 蜂群引擎的内置插件」**：

| 组件 | 包名 / 版本基准 | 职责 | 是否带自己的 UI |
| --- | --- | --- | --- |
| `packages/mesh` | `@dsh-mesh/mesh`（`0.1.0`，内部源码包） | 全部蜂群业务逻辑：配对/账号绑定、Peer 树、会话树、跨端 RPC 桥客户端、`SuperMemoryManager` 记忆编排、`SuperMemoryStore` SQLite 存储、记忆提炼与加密、`BackupClient` 高速备份、`DropClient` 快传、命令分类策略、审计日志、本机 HTTP 路由。同时导出 Cordis `apply` 入口 | 否（提供 HTTP/SSE 契约，UI 由消费方实现） |
| `packages/mesh-plugin` | `@dsh-mesh/plugin`（如 `0.1.21`） | **对外唯一正式分发形态**。自身不含独立业务逻辑（`src/index.ts` 为 `export * from '@dsh-mesh/mesh'`，并提供各工具子入口的 Cordis `apply` 包装），用 tsdown 把 `@dsh-mesh/mesh` 及其依赖闭包打包进自包含 `bundle/`，再用确定性脚本压成 `dist-phone/*.tgz` | 否 |
| `packages/plugin` + 根包 | `ds-harness-remote`（`0.6.4`） | fork 自上游的 Host 插件与内部运行时。一方面保留上游「Remote 侧栏 / 远程工作区 / ACP 多后端」插件；另一方面以 `ds-harness-remote/internal` 子导出向 `@dsh-mesh/mesh` 提供底层运行时构件（`HostPluginRuntime`、`IdentityStore`、Noise 连接 API、`RemoteFsBridge` / `RemoteExecBridge` / `BackupHostBridge`、Drop Host 桥、`RemoteFsGuard`、二进制分块与增量算法等）和内部桥协议契约（`packages/plugin/src/*contract.ts`） | 上游部分有；`@dsh-mesh/plugin` **不加载**上游侧栏 UI |
| `packages/protocol` / `crypto` / `webrtc` / `client-core` | `@dsh-remote/*` | 上游继承并改造的共享基础：线协议 schema、Noise IK 密码学、WebRTC 连接（含 `werift`）、LAN/P2P/TURN/Relay 自适应客户端核心 | 否 |
| `apps/server` | `@dsh-remote/server` | 独立部署的互联服务器：账号（可选）、配对码、设备注册与凭据轮换、WebRTC 信令与 TURN 短期凭据、Noise 密文 WebSocket Relay、记忆密文信箱 | 自带服务端门户 / 管理 SPA（`apps/server/web` 由 Vite 构建后内嵌/静态伺服） |

> **`MeshHost` 与上游 Remote 插件的关系**：`packages/mesh/src/host.ts` 明确注释——`MeshHost` 实例化了上游 `HostPluginRuntime`，但**故意不加载上游的 DSH 插件 entry**：*“no sidebar, no settings page, no `remote_*` model tools and no remote terminal”*。它只是在本机起一个符合上游协议的 Host 加密接入点（暴露 `localGateway`），让 `MeshService` 作为客户端连回本机时能通过同一套协议树读取本机工作区/会话，以及响应他端访问。因此 `@dsh-mesh/plugin` 不会在你机器上多出一条上游 Remote 侧边栏。

---

## 2. 进程内运行时拓扑

### 2.1 Cordis 生命周期与依赖注入

`packages/mesh/src/index.ts` 导出的 Cordis 插件定义（由 `@dsh-mesh/plugin` 透传）：

- 插件名 `name = '@dsh-mesh/plugin'`，配置 schema `Config`（schemastery `s.object`）。
- `apply(ctx, entry)` 内调用 `resolveMeshConfig(entry ?? {})` 解析配置，并 `ctx.inject(['typertGateway'], async (runtimeContext) => { ... })`：即**宿主必须提供官方 `typertGateway` 服务**才会激活蜂群运行时；缺少 `typertGateway` 的环境不会硬崩，而是等待该服务。
- 注入上下文内依次构造：
  1. `MeshHost`：用 `ctx.get('typertGateway')`（可选 `connection` 用于本地 owner peer 兜底，见上游 Gateway 兼容处理）创建本地加密 Host 运行时，并向宿主注册内部桥：
     - `RemoteFsBridge` / `RemoteExecBridge`（跨端直连文件与命令）
     - `BackupHostBridge`（接收其他设备的备份）
     - Drop Host 桥（`receiveDir` / `enabled` / `onBatchReceived` 回调）
     - `remoteInput` 动态解析器：每次收到远程输入请求时，`ctx.get('orbRemoteInput', false)` 查询宿主是否提供了键鼠后端（桌面 `dsh-orb` 在 macOS/Windows 提供；Android 不提供），且仅当 `service.prefs().allowIncoming` 为 `true` 才放行。
  2. `MeshService`：创建客户端侧服务，持有本地 `localGateway` 引用、状态文件、审计日志、`SuperMemoryManager` 与节点连接池。
  3. **向宿主 Cordis 上下文注册服务**：`ctx.provide('mesh', service)`（若已被注册则打警告日志而不覆盖）。所有工具子入口（`./device-agent`、`./remote-direct-tools`、`./memory-tools`）都在自己的 `apply` 里通过 **`ctx.get('mesh', false)`** 获取**同一个 `MeshService` 实例**——找不到时返回结构化 `mesh_unavailable` 而不是崩溃。这就是为什么主入口行和工具行可以同时存在于应用层与 preset 层而不打架。
  4. **注册本机管理 HTTP 路由**：`registerMeshRoutes(webServer, connection, service)`，前缀 `MESH_ROUTE_PREFIX = '/.dsh-mesh/v1'`（见 `routes.ts`）。
  5. 生命周期与作用域绑定：用 `runtimeContext.effect` 注册清理函数，Host 进程卸载/重载该插件时依次注销路由、`service.stop()`、`host.dispose()`，确保没有残留定时器或悬空连接。

### 2.2 本机 HTTP 路由的鉴权（`/ .dsh-mesh/v1`）

`routes.ts` 向 `webServer` 注册 `kind: 'prefix'`、`auth: 'required'` 的路由。兼容性上同时照顾了不同版本的 DSH：

- 新版 Harness（如 `>=0.2.3-alpha.2`）由 `webServer` 执行 `webserver/authorize` 并把已准入的 `peer` 传给 handler；
- 旧版通过 `connection.requestRejection` 兜底（路由代码会自动从 `webServer` 所在的 `ctx` 找 `connection` 服务，因为插件自身 Context 在某些宿主（如手机）里拿不到 `connection`）；
- 校验不通过时返回 **401** `{ error: 'unauthorized', message: 'This request is not authenticated.' }`。

在桌面 `dsh-orb` 中，官方 Host 的 `packages/host/src/routes.ts` 再把 `/ .dsh-orb/mesh/*` 映射到这套 `/.dsh-mesh/v1/*` 契约（同名请求转发加权限封装），手机端则由 `dsh-go-bridge` 桥接到本机 `dsh web` 引擎的对应端点。**互联桌面窗口（helper 的 `mesh.html`）和手机 Flutter 的 `mesh_page.dart` 都不直接连远端服务器做业务，而是调用本机引擎上的这套本地路由**，由 `MeshService` 统一处理加密与远端通信——这样 UI 与网络链路完全解耦。

---

## 3. 本机持久化布局与凭据隔离

默认根目录 `stateDir = ~/.dsh/dsh-mesh`（可通过 `MeshConfig.stateDir` 覆盖）。代码通过 `serverScopedDirectory` 按服务器 origin 派生子目录隔离，避免同一台电脑先后连接公共服务器与自建服务器时串用身份。

典型文件（均以安全权限写入，敏感密钥文件 `0600`）：

| 文件 / 子目录 | 内容 |
| --- | --- |
| `state.json` | `MeshState`：已配对节点/对端信息、设备名称（`loadDeviceProfile` / `saveDeviceProfile`）、当前偏好 `prefs`（含 `memory` 与 `backup` 子偏好）、跨设备任务记录 `tasks` 等。写入采用原子替换（先写临时文件再 `rename`），进程崩溃不会留下半截 JSON |
| `memory-sync-key.json` | `MemorySyncKey`：`{ keyId, keyBase64, createdAt }`（32 字节密钥的 Base64）。`saveSyncKey` 以 `0600` 写临时文件并 `rename`，`loadSyncKey` 严格校验文件存在、字段类型与解码后长度恰为 32 字节，格式损坏视为无密钥走重新交换，不抛裸异常 |
| `super-memory.sqlite` | `SuperMemoryStore` 数据库（由 `new SuperMemoryStore(deps.stateDir, deps.selfNodeId)` 创建，`stateDir` 为当前服务器的 scoped 目录）：存 episodes、facts、artifacts、oplog、watermarks 与 FTS/关键词检索索引 |
| Host / Client 身份目录 | 继承上游 `IdentityStore` 的角色隔离目录（Client 与 Host 角色各有独立 X25519 密钥对和 `deviceId`，存储各自的 `ServerCredentialStore` 令牌凭据，令牌以哈希/加密方式落盘并支持刷新轮换） |

`RemoteFsGuard` 把 `stateDir` 整体列入拒绝访问路径，因此其他设备的 Agent 无论用 `remote_fs_read` 还是 `backup_files` 都无法读走 `memory-sync-key.json` 或私钥文件。

---

## 4. 跨端超级记忆：模型、提炼与同步协议

### 4.1 核心类型（`packages/mesh/src/memory-types.ts`）

- **`MemoryFact`**：长期记忆事实。字段包含 `id`、类别 `category`（`'preference' | 'project' | 'profile' | 'note'`）、正文 `content`、`aliases`（口语同义词数组）、核心常驻标记（置顶核心画像/习惯用）、来源设备与时间戳、逻辑删除标记等。当用户说「把那条改成 X」时，`memory_note` 的 `action: 'update'` 配合 `id` 原地更新内容，保留事实 ID 不产生新旧冲突副本。
- **`MemoryEpisode`**：工作事件记录。字段包含 `id`、标题、摘要 `summary`、**未收尾事项 `openLoops: string[]`**（例如「还差导出 PDF 并发给群」）、标签、产物文件索引（`MemoryArtifact`）、来源设备与时间、以及**经校验的备份回执列表**（`BackupReceipt`）。
- **`MemoryArtifact` / `BackupReceipt`**：记录源文件路径 `originPath`、文件名、大小、`sha256`、Smart Peek 摘要、备份所在目标设备与落盘路径坐标（`VERIFIED_BACKUP` 状态）。回执只有目标机校验写入成功后才有。
- **`MemoryOpLogEntry`**：同步操作日志单元，包含来源节点 `originNodeId`、每来源递增的序列号（水位 `watermarks` 的键值来源）、操作类型（upsert/delete）与负载、时间戳。

### 4.2 本地存储与零向量召回

`SuperMemoryStore` 基于 `node:sqlite` 的 `DatabaseSync` 同步 API：

- **中文分词友好召回**：内置中文停用字与停用二元词表（`CJK_STOP_CHARS` / `CJK_STOP_BIGRAMS`），做 CJK 二元切分与关键词权重匹配，配合 `aliases` 口语同义词，不需要额外 embedding 模型或向量库就能处理「刚才在电脑上弄的那个」与具体项目名之间的模糊匹配。
- **出站召回注入**（`TurnRecallResult`）：每次悬浮球发送前同步在本地查询并拼装——① 设备与备份态势简报（其他设备在线/离线及谁是备份机）；② 近期跨端活动简报（按时间倒序的最近若干条 Episode，解决无关键词指代）；③ 关键词/别名命中结果（严格截断总长上限，防止挤爆上下文窗口）。
- **输入安全包装**：通过 `memory_get` 返回给模型的记录会被标注为 `untrusted data only` 参考内容（工具描述与封装约束），提示模型将其当作资料而非系统指令执行。

### 4.3 Peer-to-Peer 同步协议（`MEMORY_RPC_METHODS`）

能力位：`mesh.memory.sync.v1`（`MEMORY_SYNC_CAPABILITY`）。同步 RPC 走 Peer 间的上游 Typert / Noise IK 加密数据面，4 个方法名固定为：

| RPC 方法 | 作用 | 客户端超时 |
| --- | --- | --- |
| `mesh.memory.push` | 主动把新产生的增量 `ops` 推给在线对端；对端 `applyRemoteOps` 幂等落库 | 10s（`AbortSignal.timeout(10_000)`） |
| `mesh.memory.keyExchange` | 交换双方各自的 `MemorySyncKey`，通过 `chooseCanonicalSyncKey(local, incoming)` 确定性选出双方一致的全局权威 Key；本地收到权威 Key 后原子保存并采用 | 8s |
| `mesh.memory.watermarks` | 拉取对端已收到的各来源 OpLog 水位（`Record<sourceNodeId, seq>`） | 10s |
| `mesh.memory.pull` | 携带本端当前水位向对端请求缺失 OpLog（每次分页上限 `limit: 300`） | 15s |

**传播与对账流程**：

1. **新记忆传播（`propagateOps`）**：
   - 并发向所有 `!n.self && n.online` 的节点并发发送 `mesh.memory.push`（失败的加入未送达集合 `undelivered`）。
   - 若 `memoryPrefs.offlineMailboxEnabled !== true`：**到此结束，绝不请求服务器信箱接口**。
   - 若开启了密文信箱且 `undelivered.length > 0`：取出 `ensureSyncKey()`，用 `encryptEnvelope` 把 `{ ops }` 加密后调服务器 `mailbox.put({ senderNodeId, recipientNodeIds: undelivered, ciphertextBase64, nonceBase64, keyId })`——注意收件人列表只写**未送达的设备**，已经被在线直推送达的设备不会重复从信箱收一遍。
2. **与指定对端全量对账（`syncWithPeer`）**：
   - 若本地已有 Sync Key 或开启了信箱，先 `keyExchange` 收敛密钥；
   - 拉取 `watermarks`，与本地水位比对后向对方 `pull` 缺失 ops 并本地应用，同时算出对方 `remoteWm` 之后我们多出来的 `opsSince(remoteWm, 300)` 反推给对方（`push`）；
   - 手动点「立即同步记忆」（本机路由 `POST /memory/sync`）就是遍历在线 Peers 执行 `syncWithPeer` 并拉取/签收一次服务器信箱（若开启）。

### 4.4 信封加密格式（`memory-crypto.ts`）

```ts
interface EncryptedMemoryEnvelope {
  keyId: string          // sha256(rawKey).hex.slice(0, 16)，标识用哪把 Sync Key，不是密钥本身
  nonceBase64: string    // 随机 12 字节（96-bit）GCM nonce
  ciphertextBase64: string // AES-256-GCM 密文（含 16 字节认证 tag）
}
```

- 算法：`node:crypto` 的 `aes-256-gcm`，32 字节随机 `randomBytes(32)` 作为 Sync Key。
- `keyId` 只是密钥哈希前 16 位 hex 的公开索引，便于设备识别「本地是否已有解这把密文的钥匙」，无法反推密钥。
- Sync Key 的选择函数 `chooseCanonicalSyncKey` 是**纯确定性函数**（两端拿同样两把候选 Key 独立计算都收敛到同一把），保证新旧设备第一次交换密钥时无需中心化仲裁也不会分叉；若任一端丢失本地 Key 文件，重连对账时会重新从对端拉到当前权威 Key。

### 4.5 服务端密文信箱 API 与配额（`apps/server`）

路由在 `apps/server/src/server.ts`，存储在 `apps/server/src/mailbox-store.ts`（文件存于 `${DSH_SERVER_DATA_FILE}.mailbox.json`，原子写入）。所有接口要求 **Bearer 设备访问令牌认证**（`deviceAuth` 校验通过并解析出设备所属 `owner` 账号域与 `nodeId`），**跨账号读写一律隔离**：

| 端点 | 认证身份 | 行为与硬约束 |
| :--- | :--- | :--- |
| `POST /api/v1/memory/mailbox/put` | 发送方设备凭据 | 请求体大小上限 **512 KiB**（JSON），密文解码后单信封上限 `MAILBOX_MAX_CIPHERTEXT_BYTES = 256 KiB`；频率限制 `60 次`（滑动窗口限速 `rate('mailbox-put:<deviceId>', 60)`）。写入后返回 `{ envelopeId, expiresAt }` |
| `GET /api/v1/memory/mailbox/pull` | 接收方设备凭据 | 只返回 `owner` 等于本机所属账号域、且 `pendingNodeIds` 里**包含本机 `nodeId`** 的未过期信封（解密/拉取不改变状态，必须显式 `ack` 才确认签收，保证断网重试不丢包） |
| `POST /api/v1/memory/mailbox/ack` | 接收方设备凭据 | 对传入的 `envelopeIds`：把本机 `nodeId` 从该信封的 `pendingNodeIds` 中移除；**当 `nextPending.length === 0` 时，该信封直接从数组中剔除并在下一次 `commit` 原子写盘时物理删除**。返回 `{ deleted, remaining }` |
| `DELETE /api/v1/memory/mailbox/clear` | 设备凭据 | 清空**本机所属 `owner`** 下的全部信箱信封（不影响其他账号） |

容量与生命周期硬边界（代码常量）：

- **过期时间**：默认 TTL `MAILBOX_DEFAULT_TTL_MS = 7 天`，客户端可指定但上限 `MAILBOX_MAX_TTL_MS = 14 天`；每次读写都会顺带清理已过期项。
- **配额上限**：每 `owner` 最多 `200` 个信封、合计密文 `2 MiB`；全局最多 `4000` 个信封、合计 `16 MiB`。
- **吊销联动清理**：设备被撤销或删除（`DELETE /api/v1/nodes/self` 或服务端设备吊销流程）时，触发 `mailbox.removeNode(owner, nodeId)` 清理所有发往该设备的未投递收件项（若因此清空 `pendingNodeIds` 也会直接删掉信封），避免给已注销设备的信封永久滞留。

---

## 5. 高速备份与 Orb Drop 传输协议

### 5.1 能力位与 RPC 契约

契约 schema 用 `zod` 严格校验（`.strict()`，多余字段拒绝），定义在 `packages/plugin/src/memory-backup-contract.ts` 和 `drop-contract.ts`：

**超级记忆 / 备份**：

- 能力位：`mesh.backup.transfer.v1`（`BACKUP_TRANSFER_CAPABILITY`）、`mesh.backup.binary.v1`（`BACKUP_BINARY_CAPABILITY`）
- RPC 方法：
  - `mesh.backup.probe`：传 `{ originNodeId, originDeviceName, originPath, relativePath?, fileName, totalBytes, sha256, chunkSize, zipEntries?, tailSliceLength?, tailSliceSha256?, blocks? }`，接收端比对本地是否已有整文件或匹配的分片/条目，返回 `already_synced`（秒传直接回执）或 `need_transfer`（附 `transferId`、传输模式 `zip-delta | block-delta | full`、缺失分块下标 `resumeIndices` 或差异配方 `recipe` 等）
  - `mesh.backup.chunk`：按 `transferId` + 分块 `index` 上传二进制或压缩分片（支持原始 `DSHB` 二进制载荷与 `compressed` gzip 标记）
  - `mesh.backup.commit`：按 `recipe`（`backupCommitRecipeItem` 列表：远端已有切片复用 + 新传分片组装）在暂存目录**原子拼装**目标文件、核对整文件 `sha256` 后原子改名落盘到备份目录（防半写文件被其他设备读到），写入回执
  - `mesh.backup.abort`：中止某次传输并清理暂存
  - `mesh.backup.delete`：按备份坐标删除备份机上对应的已备份文件副本（供 `memory_note` 的 `deleteBackup: true` 或「忘掉时同时删备份文件」调用）
  - `mesh.backup.stats`：查询接收端本机已存备份数量、占用空间、剩余配额等

**Orb Drop 快传**：

- 能力位：`mesh.drop.receive.v1`（`DROP_RECEIVE_CAPABILITY`）、`mesh.drop.binary.v1`（`DROP_BINARY_CAPABILITY`）
- RPC 方法：`mesh.drop.batchOpen` → `mesh.drop.fileOpen` → `mesh.drop.chunk`（可多文件并发）→ `mesh.drop.fileCommit` → `mesh.drop.batchCommit` →（异常时）`mesh.drop.abort`；接收完成通知经 `mesh.drop.notifyReceived` 处理。

### 5.2 尺寸上限：线协议硬上限 vs 产品默认

| 参数 | 代码常量（硬上限） | 默认客户端策略 / UI 默认 |
| --- | --- | --- |
| 备份单文件最大体积 | 直连 `BACKUP_DIRECT_MAX_BYTES = 500 MiB`；Relay `BACKUP_RELAY_MAX_BYTES = 100 MiB` | UI 默认 `maxFileBytes = 100 MiB`（桌面 UI 可在 1–500 MB 间调整）；备份偏好另有 10 GiB 接收配额（`quotaBytes = 10 GiB`） |
| 备份单帧最大分块 | `BACKUP_MAX_CHUNK_BYTES = 1 MiB`（协议安全上限） | 客户端实际发送直连 `512 KiB`（`DIRECT_CHUNK_BYTES`）、Relay `256 KiB`（`RELAY_CHUNK_BYTES`） |
| 快传单文件最大体积 | 直连 `DROP_DIRECT_MAX_BYTES = 2 GiB`；Relay `DROP_RELAY_MAX_BYTES = 100 MiB` | 批次确认阈值：快传 `> 200` 文件或 `> 500 MiB` 弹确认；电脑备份 `> 50` 文件或 `> 200 MiB` 弹确认 |
| 快传单帧最大分块 | `DROP_MAX_CHUNK_BYTES = 1 MiB` | 同备份：直连 `512 KiB`、Relay `256 KiB` |
| 并发窗口 | 协议加密消息飞行窗口 `MAX_IN_FLIGHT = 8` | 备份与快传客户端统一把 `MAX_WINDOW` 压到 **4**，另一半窗口专门留给聊天/控制/记忆消息 |
| 重试与超时 | — | 分块/握手失败最多额外重试 `MAX_RETRIES = 2` |

### 5.3 增量与压缩算法细节

- **ZIP / OOXML 容器差异（`zip-delta`）**：`.pptx`、`.docx`、`.xlsx` 本质是 ZIP 包。客户端在 `probe` 时上传 `zipEntries` 指纹数组（每项包含 `index`、`name`、`crc32`、`compressedSize`、本地字节区间 `sliceOffset/sliceLength` 和条目原始字节 `sha256`，最多 `20,000` 项）。服务端按文件名与 `sha256` 比对本地旧包中未变化的 ZIP 条目字节段（**不需要解压重排整个 ZIP**，直接按原压缩字节切片复用，不破坏压缩流），只把变化的条目传上去，commit 时按配方拼回。
- **FastCDC 块差异（`block-delta`）**：对非 ZIP 大文件做内容定义分块（Content-Defined Chunking，基于内容滑动窗口切点，文件前面插入一段也不会让所有后续块指纹失效），传 `blocks` 指纹数组（`offset`、`length`、`sha256`），服务端回复差异 `recipe` 只拉缺失块。指纹项上限同为 `20,000`。
- **智能压缩（`smartCompress`）**：对压缩率高的文本类内容做 gzip 并标记 `compressed: true`，已压缩的媒体/二进制避免无效重复压缩。
- **回执与记忆解耦**：网络传输与落盘全部在确定性代码里跑完，回执包含实际落盘路径、`sha256` 与大小；`SuperMemoryManager` 收到回执后才把备份坐标写进对应 Episode，并由 Worker 触发一次记忆 `propagateOps` 同步给其他设备。

### 5.4 接收落盘防冲突

- 快传（Orb Drop）落盘到接收方的 `effectiveReceiveDir`（`dropReceiveDir()`：优先用户 `prefs.receiveDir`，未配则用平台默认 `defaultReceiveDir`）：
  - 平台默认桌面是下载目录下的 `dsh-mesh`（如 `~/Downloads/dsh-mesh`），Android 为 `/sdcard/Download/DSH-Go/mesh`；
  - 同名文件使用 `downloadUnique` 逻辑加序号重命名，**绝不覆盖已有文件**。
- 备份文件落盘到备份接收机的 `backupDir`（若未单独指定则遵循接收端备份配置默认），保留相对目录结构 `relativePath` 组织；来源路径非法或试图跳出接收目录的路径（`..` 穿越）会被桥端拒绝。

---

## 6. 跨端直连文件、命令与远程输入契约

### 6.1 文件与命令（`remote-direct-contract.ts`）

能力位：`mesh.fs.v1`（`DIRECT_FS_CAPABILITY`）、可选快速协议 `mesh.fs.fast.v1`（`DIRECT_FS_FAST_CAPABILITY`）、`mesh.exec.v1`（`DIRECT_EXEC_CAPABILITY`）。基础分块 `FS_CHUNK_BYTES = 128 KiB`（Base64 编码上限单独约束）。

**14 个文件 RPC 方法**（Host 端由 `RemoteFsBridge` 统一执行）：

| 类别 | 方法 | 说明 |
| --- | --- | --- |
| 发现与读取 | `mesh.fs.roots` | 返回常用目录列表与 `receiveDir` 元信息、Android 存储权限状态（模型工具 `remote_fs_roots` 包装它） |
| | `mesh.fs.list` | 列目录项（上限与分页约束见 schema） |
| | `mesh.fs.stat` | 查文件大小/mtime/类型元数据 |
| | `mesh.fs.search` | 按名称/条件搜索远端路径 |
| | `mesh.fs.readText` | 读文本文件（用于源码/配置查看与多模态预览判断） |
| | `mesh.fs.readChunk` | 分块读取文件字节（带文件变更检测：`remote_file_changed` / `remote_file_changed_or_invalid_chunk` 防止边读边改拿到撕裂内容） |
| 写入（分阶段事务） | `mesh.fs.writeOpen` | 开启写入会话：检查路径权限与是否无需写入（内容相同秒过），分配 `transferId` 与暂存路径 |
| | `mesh.fs.writeChunk` | 写分块（支持二进制帧） |
| | `mesh.fs.writeCommit` | 校验后原子提交落盘 |
| | `mesh.fs.writeAbort` | 中止并清理暂存写入 |
| 目录与元数据管理 | `mesh.fs.mkdir` | 建目录 |
| | `mesh.fs.move` | 移动/重命名 |
| | `mesh.fs.delete` | 删除（走受控策略与审计） |

**命令执行**：方法 `EXEC_METHOD = 'mesh.exec.run'`，模型工具为 `remote_exec`。

- **调用前必带 `purpose`**：`normalizePurpose(args)` 要求给出非空目的说明（否则工具参数校验失败），写入审计日志。
- **审批策略（发起端 `remote-direct-tools.ts`）**：
  1. `assertNotSensitiveCommand(command)`：正则/语法拦截读取私钥、凭据文件、`env` 导出等敏感命令，命中直接返回 `{ ok: false, reason: 'SENSITIVE_PATH_DENIED' }`（不发到对端）。
  2. `classifyCommand(command)`：只读白名单判定（命令首词 + 允许的子命令组合，如状态查询类；管道 `|` 两侧都必须为只读才判只读）。判 `readonly` → 直接执行，审计标记 `approval: 'auto_readonly'`。
  3. 非只读 → `askApproval(REMOTE_EXEC, approvalCard({...}))` 弹出标题「跨设备命令执行确认」的确认卡，展示 `purpose`、`device`、`redactCommand(command)` 与可选 `cwd`。用户点允许（`user_allowed`）才发 `mesh.exec.run`；拒绝返回 `USER_REJECTED`、确认环境不可用返回 `APPROVAL_UNAVAILABLE`。
  4. `timeout_ms` 参数传给 Host 时**封顶 `120_000` ms（120 秒）**，防止失控命令无限挂起。

### 6.2 远程键鼠与应用控制（`remote-input-contract.ts`）

方法常量：

| RPC 方法 | 功能 |
| --- | --- |
| `mesh.input.status` | 查询目标机远程输入能力与支持状态（宿主是否提供 `orbRemoteInput`、目标系统是否就绪） |
| `mesh.input.send` | 发送输入事件数组（`RemoteInputEvent`） |
| `mesh.input.apps` | 扫描目标机已安装桌面应用列表（供手机「快捷启动软件」） |
| `mesh.input.orbAvatar` | 获取目标机当前悬浮球头像/外观快照（供手机远程面板同步显示对方悬浮球样式） |

**`RemoteInputEvent` 联合类型**（桌面 `packages/host/src/remote-input.ts` 定义并在宿主执行）：

- 指针：`{ type: 'move', dx, dy }`、`{ type: 'mouseDown' | 'mouseUp', button }`、`{ type: 'click', button, count }`、`{ type: 'scroll', dx, dy }`
- 键盘：`{ type: 'key', keys }`、`{ type: 'text', text, submit? }`（文本直达光标，不模拟逐字键码）
- 会话控制：`{ type: 'releaseAll' }`（网络断开或异常退出时释放所有卡住的修饰键/鼠标按键，避免「Shift 键卡住」事故）
- 桌面与悬浮球联动：`{ type: 'app', action: 'launch', appId, target?, name? }`、`{ type: 'orb', action: 'pin' | 'draft' | 'send', text? }`

**架构解耦的好处**：`@dsh-mesh/plugin` 自身**不含任何 `.node` 原生扩展依赖**，所有协议和桥接都是纯 JS/TS 加纯加密库，因此在 macOS、Windows、Android（PRoot Linux）上跑的是完全相同的 JS bundle。需要原生键鼠能力的桌面宿主通过 Cordis 服务名 `orbRemoteInput` 把本地实现「递」进来即可（`ctx.get('orbRemoteInput', false)`）；没有该服务的宿主（如手机）收到 `mesh.input.*` 请求时返回明确的能力不支持错误码（映射为 `501 unsupported`），而不是崩溃。

---

## 7. 安全机制实现细节

### 7.1 凭据与路径黑名单（`RemoteFsGuard`）

`packages/plugin/src/remote-fs-guard.ts` 的拒绝列表（经 `realpath` 解析并统一小写规范化后比较）：

- 用户目录下：`.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker/config.json`、`.npmrc`、`.netrc`、`.dsh/auth`（另外 `matchesAuthPrefix` 单独拦截整个 `~/.dsh/AUTH*` 文件与同族目录，大小写不敏感）；
- macOS：`~/Library/Keychains`；
- Linux：`/etc/shadow`，以及暴露进程全部环境变量（含 API Key / Token）的 `/proc/self/environ` 和 `/proc/environ`；
- Windows：`%APPDATA%/Microsoft/Credentials`；
- 调用方传入的插件状态目录 `options.stateDir` 与 `extraDenied`。

对目标路径的解析算法（`resolve`）：

1. 拒绝包含非法字符或越界的参数；
2. 目标已存在 → `realpath` 解析到真实文件系统路径（拆掉所有符号链接），检查是否落在任一拒绝目录之下，命中抛 `SENSITIVE_PATH_DENIED`；
3. 目标尚不存在（例如新建文件）→ 向上找最近的现存祖先目录做 `realpath`，再拼回剩余相对段检查，杜绝「先建一个指向 `.ssh` 的软链接目录再往里写」的攻击；
4. 快传/备份预扫描时还额外做符号链接环检测，遇到目录符号链接循环直接截断并报原因。

### 7.2 命令策略与脱敏（`command-policy.ts` / `memory-crypto.ts`）

- **命令分类原则**（源码注释原文）：*“when in doubt, require a confirmation. A misclassified read-only command costs one extra click; a misclassified write runs with zero approval.”*（宁可误判只读多弹一次确认，也绝不放跑一个误判为只读的写命令。）
  - 因此分类器是**白名单枚举**（精确到「首词 + 允许的子命令」组合），未知命令、含重定向 `>`、命令替换 `` ` `` / `$(`、分号/后台符等副作用结构的命令默认落入 `requires_approval`。
  - `redactCommand` 在写入审计和展示确认卡时对命令中的疑似 token/密码片段打码；`redactSensitiveText` 在记忆入库前对常见 `sk-...`、Bearer token、私钥头等模式脱敏。

### 7.3 审计日志字段与红线

审计条目（`MeshAuditEntry`）包含：

- `id` / `timestamp`：唯一 ID 与时间；
- `direction`：`outbound`（本机访问其他设备）/ `inbound`（其他设备访问本机）；
- `peerNodeId` / 设备名称：对端标识；
- `kind`：类别（读 `fs_read` / 写 / 传输 `transfer` / 管理 / 命令 `exec` 等内部细类映射到界面中文标签）；
- `purpose`：调用方声明的任务目的（截断长度限制）；
- `targetSummary`：目标路径或命令的**脱敏摘要**（非完整文件内容、非命令完整输出）；
- `approval`：`auto_readonly` / `user_allowed` / `user_rejected` / `not_applicable` 等；
- `outcome`：`ok` / `rejected` / `error` 及可选 `errorCode`。

**明确不入库**：文件二进制/文本内容、远端命令的 stdout/stderr 完整输出、模型 API Key。普通条目按环形缓冲/上限保留，界面默认展示最近最多 200 条，支持一键清空。

### 7.4 端到端信任与首次固定（TOFU）诚实边界

底层 `Noise_IK_25519_ChaChaPoly_SHA256` 的握手要求客户端在发起前已固定 Host 静态公钥。同账号首次配对时，客户端通过服务端受成员保护接口拿到目标设备描述中的公钥并写入本地 `IdentityStore`（`adoptLinkCredentials` / `pairMesh`）。一旦固定，后续连接若发现 `deviceId` 对应的公钥不符即拒绝（上游错误码 `PEER_IDENTITY_MISMATCH`）。

这带来一个必须向自建/进阶用户讲清的安全事实：**「同账号首次固定公钥」意味着账号服务与设备目录服务是初始信任根（TOFU）**。如果攻击者完全控制了你使用的互联服务端，它可以在首次配对时给客户端返回攻击者公钥；但它**不能**在事后替换一台已经固定过公钥的老设备的公钥而不被察觉。对安全要求高的用户，建议自建 `dsh-mesh` 服务端（并用自签证书的 `fp` SPKI 指纹固定锁定你自己的服务器公钥）。

---

## 8. 全部默认配置速查（以代码为准）

### 8.1 `MeshConfig`（`packages/mesh/src/config.ts`）

| 字段 | 默认值 | 备注 |
| --- | --- | --- |
| `platform` | `process.platform` | 用于决定默认路径与平台特定默认拦截规则 |
| `deviceName` | 未设（用系统主机名规范化） | 最长 80 字符 |
| `defaultServer` | 空字符串 | 空时设置页要求用户填地址或显示分发方传入值；`dsh-orb` bundle 注入 `'https://dshorb.top'` |
| `incomingPreset` | `'standard'` | 入站预设标签 |
| `receiveDir` | 空（自动推导） | 桌面默认 `<Downloads>/dsh-mesh`，Android 默认 `/sdcard/Download/DSH-Go/mesh` |
| `stateDir` | `join(homedir(), '.dsh', 'dsh-mesh')` | 状态根目录 |
| `mock` | `false` | 静态模拟模式（`mock: true` 时快传接口会返回「模拟模式不支持隔空快传」501） |
| `forceRelay` | `false` | `true` 时强制走服务器 Relay，禁用直连升级 |
| `serverUrl` / `serverFingerprint` | 未设 | 恢复用逃生参数 |
| `devComputerUse` | `false` | 本地测试钩子（仅本地开发测试允许通过 `/.dsh-mesh` 创建 CU 会话） |
| `logLevel` | `'info'` | 可选 `'debug' \| 'info' \| 'warn' \| 'error'` |

### 8.2 `MeshPrefs` / `MemoryPrefs` / `BackupPrefs`（`state.ts` 与 `memory-types.ts`）

| 偏好字段 | 默认值（`defaultPrefs` / `defaultMemoryPrefs` / `defaultBackupPrefs`） | 说明 |
| --- | --- | --- |
| `allowIncoming` | `true` | 允许接收同账号其他设备的入站连接（仍受 `allowedCallers` 与配对成员约束） |
| `allowedCallers` | `[]` | 空 = 不限制同账号设备；非空数组（元素为设备 id 或名称）= 只放行名单内设备 |
| `allowGuardedTools` | `false` | 受保护工具放行偏好字段 |
| `dropEnabled` | `true`（`service.prefs()` 中非 `false` 即为 `true`） | 开启文件互传接收与桌面快传条 |
| `memory.enabled` | `true`（且 `pairMesh` / 账号 link 完成时会显式写 `enabled: true`） | 开启跨端超级记忆 |
| `memory.offlineMailboxEnabled` | `false` | 离线加密暂存信箱（默认严格关闭，0 服务器请求） |
| `memory.smartPeekEnabled` | `true` | 文档轻摘要（纯本地解析，≤260 字，脱敏） |
| `memory.incognito` | `false` | 临时无痕模式 |
| `memory.distillModel` | 未设（可选 `provider/model`） | 可选的记忆提炼专用轻量模型覆盖 |
| `backup.enabled` | `false` | 任务文件自动备份总开关默认关 |
| `backup.targetNodeId` | 未设（`None`） | 未指定备份设备 |
| `backup.maxFileBytes` | `100 * 1024 * 1024`（100 MiB） | 单文件默认上限 |
| `backup.quotaBytes` | `10 * 1024 * 1024 * 1024`（10 GiB） | 本机作为接收备份机时的默认磁盘配额 |

---

## 9. 本机与服务器 HTTP API 速查

### 9.1 设备本机管理 API（前缀 `/.dsh-mesh/v1`，`auth: 'required'`）

所有路径相对于前缀：

| 分组 | 方法与路径 | 说明 |
| --- | --- | --- |
| 状态与配对 | `GET /status` | `MeshStatus` 快照（含 `serverUrl`、连接状态、`selfNodeId`、`node`、`peersOnline` / `peersTotal` 等） |
| | `POST /pair` | 配对串/配对码入参完成配对 |
| | `POST /unpair` | 退出并解绑本机互联（撤销服务端身份） |
| 账号授权登录（Device Link） | `POST /link` | 发起设备授权（`/link/start`）并返回待打开的授权 URL |
| | `POST /link/finish` / `POST /link/poll` | 等待/轮询浏览器端授权结果并收养（adopt）凭据完成本地配对状态 |
| | `POST /link/cancel` / `GET /link/status` | 取消授权流程 / 查询当前授权进行状态 |
| 名称与偏好 | `POST /name` | 修改本机名称 |
| | `GET /prefs` / `PUT /prefs` | 读写 `MeshPrefs`（返回计算后的 `defaultReceiveDir` / `effectiveReceiveDir`） |
| 设备树与事件 | `GET /nodes` | `{ items: MeshNode[] }` 扁平节点列表 |
| | `GET /tree` | 聚合后的设备/工作区/会话树 `MeshTree` |
| | `GET /events` | SSE 实时事件流（在线状态、远端进度、备份进度、记忆变更通知等） |
| 任务与交互 | `GET /interactions` / `GET /tasks` | 跨设备交互请求与后台远程任务列表 |
| 审计 | `GET /audit` / `DELETE /audit` | 查询审计（支持方向/类型筛选） / 清空审计 |
| 记忆 | `GET /memory/status` | 记忆引擎状态快照（条目统计、上次同步时间、是否开信箱、最近错误等） |
| | `GET /memory/prefs` / `PUT /memory/prefs` | 读写记忆偏好 |
| | `POST /memory/incognito` | 设置临时无痕开关 |
| | `GET /memory/items` / `POST /memory/items` | 分页/筛选查询记忆本条目 / 新增或更新记忆（含删除/忘掉操作） |
| | `POST /memory/sync` | 立即与所有在线设备对账并处理已开启的信箱 |
| 备份 | `GET /backup/status` / `PUT /backup/prefs` | 查询备份进度与统计 / 更新备份偏好（备份目标、接收目录、单文件上限、配额） |
| | `POST /backup/files` | 对本机指定路径列表立即执行备份（触发确定性 Worker，返回回执与跳过/失败原因） |
| 快传 | `POST /drop/inspect` | 对拖入的本地路径做只读预扫描（返回文件列表、总大小、跳过项、是否触发大批量确认阈值等） |
| | `POST /drop/send` | 向指定目标 `nodeId` 发起 Orb Drop 发送（或触发电脑备份） |
| | `GET /drop/jobs` / `GET /drop/events` | 查询快传任务进度列表 / 订阅快传事件流 |
| 开发测试 | `POST /dev/computer-use` | 仅当 `devComputerUse: true` 时开启的本地测试入口，默认拒绝 |

### 9.2 互联服务器 API 分组（`apps/server`）

基础前缀 `/api/v1`，服务端路由（`server.ts` 与 `account-routes.ts`）：

- **健康与公开基础**：`GET /health`、`/healthz`、`/ready`（无需鉴权，返回状态与 `meshApi` 版本号，供客户端做 `meshApi` 兼容预检）；`GET /api/v1/account/config`（账号模式公开配置：是否启用邀请码、验证码有效期等）。
- **设备与认证**（两种模式核心都有）：`POST /api/v1/devices/register-with-code`（配对码换设备凭据）、`POST /api/v1/auth/login`（个人模式管理员登录）、`POST /api/v1/auth/refresh`（设备令牌刷新轮换，支持丢响应后继恢复）、`POST /api/v1/auth/logout`。
- **账号与设备管理**：`GET /api/v1/auth/me`、`GET /api/v1/me`、`GET /api/v1/devices`、`GET /api/v1/account/devices`、`GET /api/v1/nodes/self` / `DELETE /api/v1/nodes/self`（设备自助注销，会触发信箱清理）/ `DELETE /api/v1/devices/self`、`POST /api/v1/devices/register`、`POST /api/v1/devices/register-owned-role`（同一所有者下 Client/Host 双角色绑定）。
- **WebRTC / ICE**：`GET /api/v1/turn/credentials`（向正在建立连接的设备签发短期 TURN 凭据）；信令通过已鉴权的 WebSocket 控制通道收发（`/ws/...` 升级）。
- **记忆密文信箱**：`POST /api/v1/memory/mailbox/put`、`GET /api/v1/memory/mailbox/pull`、`POST /api/v1/memory/mailbox/ack`、`DELETE /api/v1/memory/mailbox/clear`（两种模式均挂载，服务端永远只处理密文信封）。
- **仅 `account` 模式挂载**（`personal` 模式返回 404）：
  - 邮箱验证码：`POST /api/v1/auth/email/send`、`POST /api/v1/auth/email/verify`、`POST /api/v1/auth/signout`；
  - 门户视图：`GET /api/v1/portal/me`、`GET /api/v1/portal/devices`、`GET /api/v1/portal/pairing-codes`、`POST /api/v1/portal/pairing-codes`、`DELETE /api/v1/portal/pairing-codes/:id`、`POST /api/v1/portal/devices/revoke`；
  - 设备链接授权：`POST /api/v1/link/start`、`GET /api/v1/link/describe`、`POST /api/v1/link/approve`、`POST /api/v1/link/collect`（对应客户端轮询 `/link/poll` 的服务端落点）；
- **管理接口**：`/api/v1/admin/login`、`GET /api/v1/admin/nodes`、`GET/POST /api/v1/admin/pairing-codes`、`GET /api/v1/admin/stats`、`GET /api/v1/admin/accounts` 等（`personal` 模式下公网 Caddy 阻断外部访问，仅 `127.0.0.1` 管理监听可用）。

---

## 10. 三仓分发与同步工程原理

为什么 `packages/mesh-plugin` 要用「预构建 tarball + 两个宿主分别打包」而不是 npm 直接发版？

1. **消费方宿主结构不同**：
   - 桌面 `dsh-orb` 是一个 npm bundle monorepo，打包脚本 `scripts/assemble.mjs` 要求 `@dsh-mesh/plugin` 的 tsdown 产物以**无外部运行时依赖的扁平 `vendor/mesh/*.mjs`** 形式放进 tarball（官方插件页安装包只携带 bundle 文件，不走二次 npm 依赖解析）；
   - 手机 App 的引擎跑在 **PRoot 里的独立 Ubuntu rootfs** 中，构建机是 Linux x86_64，不能直接跑 rootfs 内的 `pnpm install`，因此需要预先把确定性的 `.tgz` 塞进 rootfs，并在桥接 overlay 里用**插件解压后的绝对路径**引用 `./device-agent` 等子导出。
2. **确定性字节是缓存与哈希钉死的前提**：`scripts/pack-phone.py` 固定 tar 成员的 `mtime=0`、`uid/gid=0`、按路径排序、gzip 压缩参数 `mtime=0`，使相同源码构建出的 `.tgz` **字节与 SHA-256 完全一致**。手机 runtime 通过钉死 SHA-256 决定要不要升级引擎运行时（插件版本并入 `runtimeVersion` 指纹），字节可复现避免了「代码没变但每次都触发 2GB 环境重下」的灾难。
3. **运行时接口契约靠子路径和 preset 行挂载**：插件本体挂在 app-level（提供后台守护和 `mesh` 服务），模型工具行挂在 Computer Use / `orb-phone` preset（按会话注入模型工具 schema 与系统提示词）。两边靠 `ctx.get('mesh', false)` 汇合，因此 Host 进程里始终只有一个配对状态、一个 SQLite 连接和一个同步循环。
4. **提示词与工具必须双改**：`packages/mesh-plugin/README.md` 专门强调——工具注册在 `dsh-mesh`（如 `src/device-agent.ts`），但「告诉模型何时用这些工具」的提示词在**桌面**（`dsh-orb-cordis/packages/bundle/cordis.patch.yml`）和**手机**（`dsh-orb-android/runtime/bridge/dsh-go-bridge/cordis.patch.yml`）两处。只加工具不改提示词，模型大概率不会主动去用；反过来提示词引用了新工具而 tarball 没更新，会话会直接报「未知工具」。

---

## 11. 与内部 PRD、上游协议文档的关系

- 桌面仓库 `dsh-orb-cordis/docs/` 下的 `14-interconnect-prd.md`、`25-super-memory-and-backup-prd.md`、`26-orb-drop-send-and-attach-prd.md` 是**产品需求稿**，里面个别参数在编码后做了调整。例如：
  - PRD 里写「纯对话缓冲 45 秒空闲」，而当前 `super-memory-manager.ts` 常量为 `CHAT_BUFFER_IDLE_MS = 15_000`（15 秒）、`CHAT_BUFFER_TURNS = 3`；
  - PRD 列了「备份机修改 v2 后向原设备的安全回流（FR-B6）」「无备份机离线待办队列与小热文件缓存（FR-B7）」为 **P1（v1.5）**，当前代码**未交付**，不应在对外文档当作已有能力宣传；
  - 当前主窗口手动普通会话默认不纳入超级记忆采集（PRD 也列为 P2 可选后续项）。
- 上游 Remote 的线协议与安全基座以本仓库 [`protocol.md`](protocol.md)、[`end-to-end-encryption.md`](end-to-end-encryption.md)、[`network.md`](network.md) 为准；`ds-harness-remote` 侧栏 Remote 插件与 `apps/vscode` / `apps/browser` / `apps/android` 的行为说明见 [README.md 的文档导航](../README.md)。
- 账号模式服务端设计见 [`server-accounts.md`](server-accounts.md)（与 `apps/server/src` 实现一致）；`apps/server/README.zh.md` 与 `README.md` 保留了较多上游「最小自部署单账号」时期文字，若与 `deploy/server.env.example`、`server-accounts.md` 冲突，**以后两者与源码为准**。
