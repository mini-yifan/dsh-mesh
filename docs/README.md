# DSH Remote / dsh-mesh 文档

> 本仓库是 `liguobao/ds-harness-remote` 的 fork（当前主分支为 `mini-yifan/dsh-mesh`）。它同时包含上游 Remote 远程工作区组件，以及面向 DSH Orb **Personal Agent Swarm（个人 AI 蜂群）** 的 `@dsh-mesh/plugin`、超级记忆与备份/快传引擎和双模式互联服务器。蜂群架构与协议权威说明见 **[Personal Agent Swarm 架构与协议深入说明](personal-agent-swarm.zh.md)**（[English](personal-agent-swarm.md)）与[根 README](../README.md)。

## 当前仓库边界

本仓库在上游 Remote 组件之外，蜂群相关部分实现：

- `@dsh-mesh/mesh`（`packages/mesh`）与 `@dsh-mesh/plugin`（`packages/mesh-plugin`）：配对与多设备树、跨端超级记忆、密文信箱、记忆驱动备份与高速传输、Orb Drop、跨端直连文件/命令与远程输入路由
- 扩展后的 Host 内部桥（`packages/plugin` 中 `RemoteFsBridge` / `BackupHostBridge` / Drop 与输入桥）与共享协议/传输包
- 互联 Server（`apps/server`）：在最小自部署 Server 基础上支持 `DSH_MESH_MODE=personal | account` 双模式（`account` 为多账号邮箱验证码 + 门户 + 设备授权轮询）以及 `/api/v1/memory/mailbox/*` 密文信箱

上游 Remote 部分实现：

- DeepSeek Harness Plugin（常驻 Host + 本地 Remote 工作区入口，无用户可见的 Client 模式）
- Android Client（`apps/android`，上游 React Native/Expo 客户端——**注意它不是 DSH Orb 手机 App**，后者在独立仓库 `mini-yifan/dsh-orb-android`）
- VS Code Client（账号授权 + Host 信任固定 + Typert Remote 会话/Prompt）
- Browser Chrome/Edge MV3 入口（独立设备凭据、在线 Host 列表、打开 Remote Web）
- `protocol`、`crypto`、`webrtc`、`client-core` 等共享包
- Mock Host 互操作工具

服务端部署环境变量与 compose 以 [deploy/server.env.example](../deploy/server.env.example) 与下方[账号模式（托管部署）](server-accounts.md) 为准；`apps/server/README.zh.md` 保留的上游单账号最小 Server 说明仅供基础参考。

## 权威文档

- [Personal Agent Swarm 架构与协议深入说明](personal-agent-swarm.zh.md)（[English](personal-agent-swarm.md)）：`@dsh-mesh/plugin` 与蜂群服务端的数据模型、同步/信箱/备份协议、工具契约、配置默认值与安全边界。
- [Server 设计说明](server.md)：定义外部 Server 的职责、API、安全边界、数据模型和部署要求。
- [账号模式（托管部署）](server-accounts.md)：`DSH_MESH_MODE=account` 的多租户设计——邮箱验证码登录、设备授权轮询、账号隔离、数据模型与运维要点；个人模式不受影响。
- [Host Plugin 接入指南](plugin-integration.md)：定义账号登录、Host 授权注册、设备凭证轮换、WebSocket 和本地状态隔离要求。
- [Remote Protocol v1](protocol.md)：定义 Host、Server、Client 的线协议，是本仓库 Plugin、Client 和共享协议包的实现依据。
- [产品与功能设计](design/README.md)：当前产品、Plugin、共享能力和界面设计；线协议以 protocol.md 为准。

## 主题说明

- [开发任务与路线图](TODO.md)：跟踪未完成的工作和验证边界。
- [更新记录](CHANGELOG.md)：记录版本变更。
- [隐私说明](PRIVACY.md)：说明数据处理与隐私边界。
- [插件安装指南](installation.zh.md)（[English](installation.md)）：已有 Harness 插件安装、Desktop 插件管理、profile 选择与插件卸载。
- [Codex Remote 技术说明](codex-remote.md)：说明 Codex 工作区展示、数据边界、配置、安全限制和当前验证状态。
- [Agent 工作区接入指南](acp-integration.md)：启用 Cursor / AGY / Pi / OpenCode / Claude / Codex，以及新增 ACP adapter 的接入点。
- [ACP Remote / Agent adapters](acp-remote.md)：说明 Agent ACP gateway、后端 adapter、allowlist 与配置。
- [端到端加密](end-to-end-encryption.md)：解释 Noise IK、设备身份固定、密钥生命周期、Server 可见元数据、重放保护与安全边界。
- [网络与传输](network.md)：解释出站连接、Control/Data plane、LAN/P2P/TURN/Relay 选路、NAT、降级、断线恢复与当前验证状态。
- [版本兼容说明](compatibility.zh.md)（[English](compatibility.md)）：记录 Plugin 与各版本 DeepSeek Harness 的 carrier、Session 和 Desktop 兼容范围。

## 历史资料

以下仅用于追溯，不作为当前任务指令、兼容承诺或验收基线：

- [原始需求](archive/vibe-coding.md)。

## 阅读路径

- **项目介绍与快速开始**：默认入口为[中文 README](../README.md)，英文版见[English README](../README.en.md)，日文版见[日本語 README](../README.ja.md)；蜂群主题先看 [Personal Agent Swarm 架构说明](personal-agent-swarm.zh.md)。
- **在终端中使用 Remote**：当前版本只提供独立 CLI（`ds-harness-remote login|status|logout`）与浏览器/Desktop Host；dsh-TUI 集成计划在后续版本单独提供。
- **安装或使用其他 Plugin 入口**：先读[根 README](../README.md)，再读[插件包说明](../packages/plugin/README.md)。
- **了解 Codex Remote 的实现边界**：先读[Codex Remote 技术说明](codex-remote.md)，需要实现级字段时再查[协议](protocol.md)。
- **了解安全与网络边界**：先读[端到端加密](end-to-end-encryption.md)和[网络与传输](network.md)，需要实现级字段时再查[协议](protocol.md)。
- **实现或审查 Plugin**：读[功能设计](design/plugin/functional-design.md)和[Host 接入指南](plugin-integration.md)。
- **实现外部 Server**：以[协议](protocol.md)为线协议权威，再参考[Server 设计](server.md)。
- **跟踪尚未完成的工作**：读[开发任务](TODO.md)。
- **重新打包 `@dsh-mesh/plugin` 并把它推到电脑端/手机端**：读 [插件包说明](../packages/mesh-plugin/README.md)，跨仓库的完整顺序见 `dsh-orb-cordis/docs/21-packaging-and-deploy.md`。

文档优先级：`protocol.md` 的线协议约束高于示例代码；Server 设计发生变化时必须同步检查协议兼容性和版本号。

2026-09-20 原生侧栏扩展：官方文件树/只读预览、默认开启且可在详细 Remote 设置中关闭的终端，以及受限 loopback HTTP/WebSocket 预览，配置与边界见根 README，线协议见 `protocol.md`。完整 Server 仍只转发密文，不代理预览 HTTP 明文。
