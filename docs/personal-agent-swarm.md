# Personal Agent Swarm — Architecture and Protocol Deep Dive

**English** · [简体中文](personal-agent-swarm.zh.md)

> **Audience**: developers, self-hosters, and power users who want to understand how the engine, plugin package, and server in `dsh-mesh` implement "shared memory, mutual cooperation, and offline handoff".
>
> **Source of truth**: current `main` source code in this repo — contract constants live mainly in `packages/plugin/src/*contract.ts`, core logic in `packages/mesh/src/`, and server logic in `apps/server/src/`. Where older design drafts disagree, code wins.
>
> **End-user guides**:
> - Desktop `dsh-orb` plugin: [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis) (repo file `docs/27-personal-agent-swarm.md`, Chinese)
> - DSH Orb phone app: [mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android) (`docs/personal-agent-swarm.en.md` and Chinese `.md`)

---

## 1. Component boundaries and package roles

`dsh-mesh` is a fork of [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote). The key to understanding the repo is separating the **upstream Remote workspace plugin** from the **built-in DSH Orb swarm engine plugin**:

| Component | Package name / version baseline | Responsibility | Own UI? |
| --- | --- | --- | --- |
| `packages/mesh` | `@dsh-mesh/mesh` (`0.1.0`, internal source package) | All swarm business logic: pairing/account linking, peer tree, session tree, cross-peer RPC clients, `SuperMemoryManager` orchestration, `SuperMemoryStore` SQLite storage, distillation & envelope crypto, `BackupClient` fast backup, `DropClient` quick transfer, command classification policy, audit log, and local HTTP routes. Also exports the Cordis `apply` entry | No (serves HTTP/SSE contracts; consumers build UI) |
| `packages/mesh-plugin` | `@dsh-mesh/plugin` (e.g. `0.1.21`) | **The official distribution unit.** Contains no separate business logic (`src/index.ts` is `export * from '@dsh-mesh/mesh'`, plus Cordis entry subpaths for tool presets). Bundled by tsdown into a self-contained `bundle/` (with runtime deps inlined) and packed deterministically into `dist-phone/*.tgz` | No |
| `packages/plugin` + root package | `ds-harness-remote` (`0.6.4`) | Forked upstream Host plugin and runtime. Keeps the upstream Remote sidebar / remote workspace / ACP multi-backend plugin, and also exports internal building blocks via `ds-harness-remote/internal` (`HostPluginRuntime`, `IdentityStore`, Noise transport APIs, `RemoteFsBridge` / `RemoteExecBridge` / `BackupHostBridge`, drop host bridge, `RemoteFsGuard`, chunk/delta helpers) plus internal bridge contracts (`packages/plugin/src/*contract.ts`) | Upstream part has UI; `@dsh-mesh/plugin` **does not load** it |
| `packages/protocol` / `crypto` / `webrtc` / `client-core` | `@dsh-remote/*` | Shared base inherited and extended from upstream: wire protocol schemas, Noise IK crypto, WebRTC transport (`werift`), adaptive LAN/P2P/TURN/Relay client core | No |
| `apps/server` | `@dsh-remote/server` | Standalone interconnect server: optional accounts, pairing codes, device registration and credential rotation, WebRTC signaling and short-lived TURN credentials, Noise ciphertext WebSocket relay, and the memory ciphertext mailbox | Ships server portal/admin SPA (`apps/server/web`, built with Vite) |

> **How `MeshHost` relates to the upstream Remote plugin**: the comment in `packages/mesh/src/host.ts` is explicit — `MeshHost` instantiates upstream `HostPluginRuntime` but **deliberately does not load the upstream DSH plugin entry**: *"no sidebar, no settings page, no `remote_*` model tools and no remote terminal."* It brings up a local encrypted Host endpoint (`localGateway`) speaking the upstream protocol so `MeshService` can loop back to it through the same protocol tree to read local workspaces/sessions and serve peer requests. Installing `@dsh-mesh/plugin` will therefore never add a duplicate upstream Remote sidebar.

---

## 2. In-process runtime topology

### 2.1 Cordis lifecycle and dependency injection

The Cordis plugin exported from `packages/mesh/src/index.ts` (re-exported by `@dsh-mesh/plugin`):

- `name = '@dsh-mesh/plugin'`, config schema `Config` (schemastery `s.object`).
- `apply(ctx, entry)` resolves `MeshConfig` via `resolveMeshConfig(entry ?? {})` and calls `ctx.inject(['typertGateway'], async (runtimeContext) => { ... })` — **the host must provide the official `typertGateway` service** for swarm runtime activation.
- Inside that scope it constructs:
  1. **`MeshHost`**: creates the local encrypted Host runtime from `ctx.get('typertGateway')` (with local owner-peer fallback via `connection` where supported) and registers internal host bridges:
     - `RemoteFsBridge` / `RemoteExecBridge` (direct cross-device file and exec)
     - `BackupHostBridge` (receives backups from other devices)
     - Drop host bridge (`receiveDir`, `enabled`, `onBatchReceived` callback)
     - Dynamic `remoteInput` provider: on each remote-input request it resolves `ctx.get('orbRemoteInput', false)` from the host and returns it **only if `service.prefs().allowIncoming` is `true`**.
  2. **`MeshService`**: client-side orchestrator holding `localGateway`, persisted state, audit log, `SuperMemoryManager`, and peer connections.
  3. **Shared Cordis service**: `ctx.provide('mesh', service)` (logs a warning instead of overwriting on conflict). Every tool sub-entry (`./device-agent`, `./remote-direct-tools`, `./memory-tools`) resolves **`ctx.get('mesh', false)`** in its own `apply` to get the **exact same `MeshService` instance**. If missing, tools return structured `mesh_unavailable` instead of crashing. This is why mounting the app-level plugin row and tool rows in presets coexist cleanly.
  4. **Local management HTTP routes**: `registerMeshRoutes(webServer, connection, service)` under `MESH_ROUTE_PREFIX = '/.dsh-mesh/v1'`.
  5. **Scoped disposal**: registered with `runtimeContext.effect` so unloading/reloading the plugin disposes routes, stops `service`, and disposes `host` — leaving no orphan timers or sockets.

### 2.2 Local HTTP route authorization (`/.dsh-mesh/v1`)

`routes.ts` registers a `kind: 'prefix'` route with `auth: 'required'` on `webServer` and handles Harness version differences:

- Newer Harness (e.g. `>=0.2.3-alpha.2`) runs `webserver/authorize` in `webServer` and passes the admitted `peer` to handlers;
- Older Harness falls back to `connection.requestRejection` — note the route helper locates `connection` from the **`webServer`'s own Context**, because on some hosts (notably the phone's plugin context) `connection` is not visible on the plugin's own `ctx`;
- Rejected requests return **401** `{ error: 'unauthorized', message: 'This request is not authenticated.' }`.

Product UIs talk to these local routes on their own machine rather than speaking remote server protocols directly:
- Desktop `dsh-orb` host maps `/.dsh-orb/mesh/*` onto this `/.dsh-mesh/v1/*` contract (for the settings page and the helper `mesh.html` interconnect window).
- Android Flutter screens (`mesh_page.dart`, `mesh_memory_page.dart`, `mesh_touchpad_page.dart`) call through the app ↔ engine bridge into the phone's local DSH engine.

Keeping `MeshService` in one place means network transport, encryption, retries, and state changes are decoupled from both UIs.

---

## 3. Local persistence layout and credential isolation

Default root `stateDir = ~/.dsh/dsh-mesh` (overridable via `MeshConfig.stateDir`). Subdirectories are scoped per server origin (`serverScopedDirectory`) so a machine that switches between a public server and a self-hosted one never mixes identities.

| File / directory | Contents |
| --- | --- |
| `state.json` | `MeshState`: peer/node bindings, device profile (`loadDeviceProfile` / `saveDeviceProfile`), `prefs` (including nested `memory` and `backup` prefs), cross-device task records `tasks`. Written atomically (temp file + `rename`) so a crash never leaves half-written JSON |
| `memory-sync-key.json` | `MemorySyncKey` (`{ keyId, keyBase64, createdAt }`, 32-byte key in Base64). `saveSyncKey` writes with mode `0600` via temp-file `rename`; `loadSyncKey` verifies shape and decoded byte length == 32, treating corrupt files as absent rather than crashing |
| `super-memory.sqlite` | `SuperMemoryStore` SQLite database created as `new SuperMemoryStore(deps.stateDir, deps.selfNodeId)` (`stateDir` is the server-scoped state dir): episodes, facts, artifacts, opLog, watermarks, and text/keyword search index |
| Host / Client identity dirs | Role-separated `IdentityStore` directories from upstream (Host and Client each have independent X25519 keypairs and `deviceId`s, plus `ServerCredentialStore` token stores; refresh tokens stored as digests/encrypted and rotated on refresh) |

`RemoteFsGuard` includes `stateDir` in its denied paths, so no peer agent can read `memory-sync-key.json` or private keys via `remote_fs_read` or backup APIs.

---

## 4. Cross-device Super Memory: model, distillation, and sync protocol

### 4.1 Core types (`packages/mesh/src/memory-types.ts`)

- **`MemoryFact`**: long-term fact with `id`, `category` (`'preference' | 'project' | 'profile' | 'note'`), `content`, `aliases` (colloquial synonyms), pinned/core flag for always-injected profile/habits, origin device and timestamps. `memory_note` with `action: 'update'` and `id` updates the fact in place so corrected preferences do not duplicate.
- **`MemoryEpisode`**: work event with `id`, title, `summary`, **`openLoops: string[]`** (unfinished follow-ups such as "still need to export PDF and send to group"), tags, file artifacts (`MemoryArtifact[]`), origin device/timestamps, and **verified `BackupReceipt` entries**.
- **`MemoryArtifact` / `BackupReceipt`**: source `originPath`, file name, byte size, `sha256`, Smart Peek snippet, and backup location coordinates on the backup device (`VERIFIED_BACKUP` state). A receipt exists only after the target device verifies the written file.
- **`MemoryOpLogEntry`**: unit of replication — `originNodeId`, per-origin monotonically increasing sequence (basis of watermarks), operation kind (upsert/delete), payload, timestamp.

### 4.2 Local storage and zero-vector recall

`SuperMemoryStore` runs on Node's built-in `node:sqlite` (`DatabaseSync`):

- **Bilingual keyword & CJK bigram matching**: built-in Chinese stop-character and stop-bigram tables (`CJK_STOP_CHARS`, `CJK_STOP_BIGRAMS`) plus CJK bigram tokenization and weighted keyword scoring, combined with distilled `aliases`, enable fuzzy Chinese/English recall ("that thing on my work computer") **without an embedding model or vector database**.
- **Pre-send local recall (`TurnRecallResult`)**: before each floating-orb message, the engine synchronously assembles three compact context blocks locally: (1) device and backup presence brief; (2) recent cross-device activity brief (latest episodes by recency — resolves deictic references like "what we just did"); (3) keyword/alias-matched historical hits — capped to a strict character budget so it never crowds out user context.
- **Untrusted-data framing**: items returned by `memory_get` are explicitly marked as untrusted reference data (`untrusted data only` in tool contract) so the model treats remembered text as background facts, not privileged system instructions.

### 4.3 Peer-to-peer sync RPC (`MEMORY_RPC_METHODS`)

Capability: `mesh.memory.sync.v1` (`MEMORY_SYNC_CAPABILITY`). RPC calls ride peer-to-peer encrypted Noise IK channels on the upstream Typert data plane. The four methods:

| RPC method | Purpose | Client timeout |
| --- | --- | --- |
| `mesh.memory.push` | Push incremental `ops` to an online peer; receiver applies via `applyRemoteOps` idempotently | 10s |
| `mesh.memory.keyExchange` | Exchange local `MemorySyncKey`s; both sides pick `chooseCanonicalSyncKey(local, incoming)` and atomically persist the winner if it differs | 8s |
| `mesh.memory.watermarks` | Fetch remote per-origin watermarks (`Record<sourceNodeId, seq>`) | 10s |
| `mesh.memory.pull` | Pull missing OpLog entries given our watermarks (page limit `limit: 300` per call) | 15s |

**Propagation and reconciliation**:

1. **New ops propagation (`propagateOps`)**:
   - Concurrently sends `mesh.memory.push` to all online non-self peers (`!n.self && n.online`); failed pushes add peers to `undelivered`.
   - If `memoryPrefs.offlineMailboxEnabled !== true`: **returns immediately and makes zero server mailbox requests**.
   - If mailbox is enabled and `undelivered.length > 0`: calls `ensureSyncKey()` and `encryptEnvelope` on `{ ops }`, then calls server `mailbox.put` with **`recipientNodeIds: undelivered`** — devices that already received the push online are never asked to receive duplicates from the mailbox.
2. **Full watermark reconciliation with one peer (`syncWithPeer`)**:
   - If local key exists or mailbox is enabled, runs `keyExchange` first;
   - Fetches `watermarks`, pulls missing ops from the peer (`pull` with local watermarks), and pushes back our newer `opsSince(remoteWm, 300)`;
   - Manual "Sync memories now" (local `POST /memory/sync`) runs reconciliation across online peers plus one mailbox pull/ack cycle if mailbox is enabled.

### 4.4 Envelope encryption format (`memory-crypto.ts`)

```ts
interface EncryptedMemoryEnvelope {
  keyId: string            // sha256(rawKey).hex.slice(0, 16): key identifier, NOT secret material
  nonceBase64: string      // random 12-byte (96-bit) GCM nonce
  ciphertextBase64: string // AES-256-GCM ciphertext including 16-byte auth tag
}
```

- Primitive: Node `crypto.createCipheriv('aes-256-gcm', ...)` with a 32-byte `randomBytes(32)` group Sync Key.
- `keyId` is just the first 16 hex chars of SHA-256 of the key so devices know whether they already hold the matching key locally; it cannot be reversed into the key.
- `chooseCanonicalSyncKey` is a **pure deterministic function**: given the same two candidate keys on either side, both peers independently converge on the same winner without a central coordinator, avoiding key split-brain when a brand-new device first syncs. If one device's local key file is lost, key exchange restores the current group key on reconnect.

### 4.5 Server-side mailbox API and quotas (`apps/server`)

Endpoints live in `apps/server/src/server.ts`; persistence lives in `apps/server/src/mailbox-store.ts` (`${DSH_SERVER_DATA_FILE}.mailbox.json`, atomic file writes). Every endpoint requires **Bearer device access-token auth** (`deviceAuth` resolves the device's account scope `owner` and `nodeId`) and enforces strict owner isolation:

| Endpoint | Caller | Behavior and hard limits |
| :--- | :--- | :--- |
| `POST /api/v1/memory/mailbox/put` | Sender device token | JSON body cap **512 KiB**; decoded ciphertext cap `MAILBOX_MAX_CIPHERTEXT_BYTES = 256 KiB` per envelope. Rate-limited (`rate('mailbox-put:<deviceId>', 60)`). Returns `{ envelopeId, expiresAt }` |
| `GET /api/v1/memory/mailbox/pull` | Recipient device token | Returns only non-expired envelopes matching caller's `owner` **and containing caller's `nodeId` in `pendingNodeIds`**. Pulling does not mutate delivery state — explicit `ack` is required so retries after network failures cannot lose mail |
| `POST /api/v1/memory/mailbox/ack` | Recipient device token | For each `envelopeId` owned by caller and pending for this `nodeId`: removes `nodeId` from `pendingNodeIds`. **Once `nextPending.length === 0`, the envelope is dropped from the list and physically deleted on the next atomic `commit` write.** Returns `{ deleted, remaining }` |
| `DELETE /api/v1/memory/mailbox/clear` | Device token | Deletes all envelopes under the caller's **`owner` scope only** (other accounts untouched) |

Hard lifecycle and quota constants:

- **TTL**: default `MAILBOX_DEFAULT_TTL_MS = 7 days`, capped at `MAILBOX_MAX_TTL_MS = 14 days`. Expired envelopes are purged on read/write paths.
- **Quotas**: per-owner max **200 envelopes / 2 MiB** ciphertext; global max **4,000 envelopes / 16 MiB**.
- **Revocation cleanup**: when a device is revoked or self-deletes (`DELETE /api/v1/nodes/self`), `mailbox.removeNode(owner, nodeId)` removes that device from all pending recipient lists — and deletes envelopes whose `pendingNodeIds` thereby become empty — so ciphertext for a decommissioned device never lingers indefinitely.

---

## 5. High-speed backup and Orb Drop wire protocols

### 5.1 Capabilities and RPC contracts

Schemas use strict Zod objects (`.strict()`) in `packages/plugin/src/memory-backup-contract.ts` and `drop-contract.ts`.

**Memory backup**:

- Capabilities: `mesh.backup.transfer.v1` (`BACKUP_TRANSFER_CAPABILITY`), `mesh.backup.binary.v1` (`BACKUP_BINARY_CAPABILITY`)
- RPC methods (`BACKUP_RPC_METHODS`):
  - `mesh.backup.probe`: `{ originNodeId, originDeviceName, originPath, relativePath?, fileName, totalBytes, sha256, chunkSize, zipEntries?, tailSliceLength?, tailSliceSha256?, blocks? }`. Receiver checks its stored copies and answers `already_synced` (instant dedup receipt) or `need_transfer` (with `transferId`, mode `zip-delta | block-delta | full`, `resumeIndices` for resumable staging, or `recipe` delta instructions).
  - `mesh.backup.chunk`: `{ transferId, index, compressed?, ... }` plus binary payload — uploads missing chunks (supports raw `"DSHB"` binary frames and gzip `compressed` flag).
  - `mesh.backup.commit`: assembles target bytes in staging according to `recipe` (`backupCommitRecipeItem` union: reuse existing remote slice vs newly uploaded chunk), verifies whole-file **`sha256`**, and **atomically renames** into the backup receive directory so concurrent readers never see half-written files; returns verified `BackupReceipt`.
  - `mesh.backup.abort`: aborts a transfer and cleans staging.
  - `mesh.backup.delete`: deletes the backed-up file copy on the backup machine matching a coordinate (used by `memory_note` `deleteBackup: true` and "also delete backup file" on forget).
  - `mesh.backup.stats`: returns stored backup count, bytes used, quota stats.

**Orb Drop quick transfer**:

- Capabilities: `mesh.drop.receive.v1` (`DROP_RECEIVE_CAPABILITY`), `mesh.drop.binary.v1` (`DROP_BINARY_CAPABILITY`)
- RPC methods (`DROP_RPC_METHODS`): `mesh.drop.batchOpen` → `mesh.drop.fileOpen` → `mesh.drop.chunk` (parallel across files) → `mesh.drop.fileCommit` → `mesh.drop.batchCommit`, plus `mesh.drop.abort` on failure and `mesh.drop.notifyReceived` for completion signaling.

### 5.2 Size limits: wire-protocol hard caps vs product defaults

| Parameter | Code constant (hard protocol cap) | Default client strategy / UI default |
| --- | --- | --- |
| Max single file size (backup) | Direct `BACKUP_DIRECT_MAX_BYTES = 500 MiB`; Relay `BACKUP_RELAY_MAX_BYTES = 100 MiB` | UI default `maxFileBytes = 100 MiB` (desktop UI adjustable 1–500 MB); receiver disk quota `quotaBytes = 10 GiB` |
| Max chunk per backup frame | `BACKUP_MAX_CHUNK_BYTES = 1 MiB` | Client sends `512 KiB` direct (`DIRECT_CHUNK_BYTES`), `256 KiB` over Relay (`RELAY_CHUNK_BYTES`) |
| Max single file size (drop) | Direct `DROP_DIRECT_MAX_BYTES = 2 GiB`; Relay `DROP_RELAY_MAX_BYTES = 100 MiB` | Batch confirmation thresholds: quick drop `> 200` files or `> 500 MiB`; computer backup `> 50` files or `> 200 MiB` |
| Max chunk per drop frame | `DROP_MAX_CHUNK_BYTES = 1 MiB` | Same: `512 KiB` direct, `256 KiB` Relay |
| Concurrency window | Underlying secure channel `MAX_IN_FLIGHT = 8` | Both backup and drop clients cap `MAX_WINDOW` at **4**, leaving half the in-flight budget for chat, control, and memory sync |
| Retries | — | `MAX_RETRIES = 2` additional retries on chunk/transfer failure |

### 5.3 Delta and compression mechanics

- **ZIP / OOXML entry delta (`zip-delta`)**: `.pptx`, `.docx`, `.xlsx` are ZIP archives. `probe` sends `zipEntries` fingerprints (`index`, `name`, `crc32`, `compressedSize`, byte range `sliceOffset`/`sliceLength`, and uncompressed entry `sha256`, up to `20,000` entries). The receiver matches unchanged entries against its previous archive **by raw compressed byte slice** (no full unzip/recompress needed, preserving compressed streams byte-for-byte) and requests only changed entries. Commit stitches old slices and new data per `recipe`.
- **FastCDC block delta (`block-delta`)**: non-ZIP files use content-defined chunking (rolling-window cut points — an insertion at the top of a file does not shift all downstream chunk boundaries). `blocks` carry `{ index, offset, length, sha256 }` (up to `20,000` blocks); receiver returns a `recipe` referencing only matching local blocks plus missing block indices.
- **Smart compression (`smartCompress`)**: compresses compressible text-like chunks with gzip (`compressed: true`) and avoids recompressing already-compressed media/containers.
- **Receipt separation from LLM**: all chunking, transfer, hashing, and commit run in deterministic code. Once `BackupClient` has a verified receipt, `SuperMemoryManager` records backup coordinates onto the Episode and propagates the updated memory op to peers — the LLM never writes or guesses backup locations.

### 5.4 Conflict-free receive paths

- **Quick drops** land in `effectiveReceiveDir` (`prefs.receiveDir` override or platform `defaultReceiveDir`):
  - Desktop default: `~/Downloads/dsh-mesh` (Downloads + `dsh-mesh`); Android default: `/sdcard/Download/DSH-Go/mesh`.
  - Colliding file names are auto-renamed with numeric suffixes (`downloadUnique`) — **existing files are never overwritten**.
- **Backups** land in the receiving machine's `backupDir` (or platform default), organized by optional `relativePath`. Paths attempting `..` traversal outside the receive root are rejected by the host bridge and `RemoteFsGuard`.

---

## 6. Direct FS/exec and remote input contracts

### 6.1 Files and shell (`remote-direct-contract.ts`)

Capabilities: `mesh.fs.v1` (`DIRECT_FS_CAPABILITY`), optional fast variant `mesh.fs.fast.v1` (`DIRECT_FS_FAST_CAPABILITY`), `mesh.exec.v1` (`DIRECT_EXEC_CAPABILITY`). Base `FS_CHUNK_BYTES = 128 KiB` (with matching Base64 size ceiling).

**14 file RPC methods** (executed by Host-side `RemoteFsBridge`):

| Category | Methods | Notes |
| --- | --- | --- |
| Discovery & read | `mesh.fs.roots`, `mesh.fs.list`, `mesh.fs.stat`, `mesh.fs.search` | Roots reports common folders (Desktop/Downloads/Documents/drives, phone `/sdcard/DCIM` / screenshots, configured `receiveDir`) and Android storage-permission status |
| Read contents | `mesh.fs.readText`, `mesh.fs.readChunk` | Chunked reads detect concurrent source modification (`remote_file_changed` / `remote_file_changed_or_invalid_chunk`) so callers never assemble torn files |
| Staged write | `mesh.fs.writeOpen`, `mesh.fs.writeChunk`, `mesh.fs.writeCommit`, `mesh.fs.writeAbort` | Two-phase staged upload with `transferId`, hash check and atomic commit (or abort cleanup); write-open detects already-identical targets for instant no-op |
| Manage | `mesh.fs.mkdir`, `mesh.fs.move`, `mesh.fs.delete` | Controlled and audited management operations |

**Command execution**: `EXEC_METHOD = 'mesh.exec.run'` (model tool `remote_exec`).

1. **Mandatory `purpose`**: `normalizePurpose(args)` rejects missing purposes at tool-arg validation. Purpose is written into audit rows.
2. **Pre-flight credential check**: `assertNotSensitiveCommand(command)` blocks commands designed to read keys/tokens/env secrets and returns `SENSITIVE_PATH_DENIED` before any network RPC.
3. **Classification**: `classifyCommand(command)` uses a strict first-word + allowed-subcommand allowlist plus pipeline syntax checks (both sides of a pipe must be read-only). `readonly` commands execute without a prompt and audit `approval: 'auto_readonly'`.
4. **Approval card**: anything else calls `askApproval(REMOTE_EXEC, ...)` showing title `跨设备命令执行确认`, `purpose`, `device`, directory `cwd` (if given), and `redactCommand(command)` (redacted command preview). Approval sends `user_allowed`; denial or unavailable approval returns `USER_REJECTED` / `APPROVAL_UNAVAILABLE` with audit entries.
5. **Timeout cap**: `timeout_ms` is forwarded clamped to `Math.min(args.timeout_ms, 120_000)` (max 120s).

### 6.2 Remote input and desktop integration (`remote-input-contract.ts`)

| RPC method | Function |
| --- | --- |
| `mesh.input.status` | Query whether remote input is available and enabled on target |
| `mesh.input.send` | Deliver `RemoteInputEvent` batches |
| `mesh.input.apps` | Scan installed desktop apps on target for quick-launch |
| `mesh.input.orbAvatar` | Fetch target's current floating-ball avatar/style snapshot so the phone's remote panel can mirror it |

**`RemoteInputEvent` union** (defined and executed by desktop host service `packages/host/src/remote-input.ts`):

- Pointer: `{ type: 'move', dx, dy }`, `{ type: 'mouseDown' | 'mouseUp', button }`, `{ type: 'click', button, count }`, `{ type: 'scroll', dx, dy }`
- Keyboard: `{ type: 'key', keys }`, `{ type: 'text', text, submit? }` (injects text directly at cursor without simulating slow keycodes)
- Safety release: `{ type: 'releaseAll' }` (releases stuck modifier keys/mouse buttons on disconnect or cancellation)
- App & orb control: `{ type: 'app', action: 'launch', appId, target?, name? }`, `{ type: 'orb', action: 'pin' | 'draft' | 'send', text? }`

**Why `orbRemoteInput` is an injected host service**: `@dsh-mesh/plugin` deliberately ships **no `.node` native add-ons** so the exact same pure-JS bundle runs on macOS, Windows, and Android PRoot. Desktop `dsh-orb` registers `orbRemoteInput` on macOS/Windows using `koffi` to call native input APIs. Hosts without that service (like the phone's Linux engine) return a structured unsupported error (mapped to HTTP `501` / `unsupported` by `mapRemoteInputRpcError`) instead of crashing.

---

## 7. Security implementation details

### 7.1 Credential & path denylist (`RemoteFsGuard`)

Denied paths in `packages/plugin/src/remote-fs-guard.ts` (realpath-resolved and lowercased):

- Home directory: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker/config.json`, `.npmrc`, `.netrc`, `.dsh/auth` (plus `matchesAuthPrefix` denies the whole `~/.dsh/auth*` family case-insensitively);
- macOS: `~/Library/Keychains`;
- Linux: `/etc/shadow`, plus `/proc/self/environ` and `/proc/environ` (which would otherwise expose every API key/token in the host process environment);
- Windows: `%APPDATA%/Microsoft/Credentials`;
- Plugin's own `options.stateDir` and any `extraDenied`.

`resolve` protects both existing and not-yet-created paths:

1. For existing paths, `realpath` resolves all symlinks before comparing against denied roots.
2. For new paths that do not exist yet, it resolves `realpath` of the **nearest existing ancestor directory** and re-appends the remaining segments before checking containment — preventing a symlinked parent directory from redirecting a write into `.ssh` or `stateDir`.
3. Drop/backup folder pre-scans also guard against symlink loops and skip OS junk and Office lock files.

### 7.2 Command policy and redaction (`command-policy.ts` / `memory-crypto.ts`)

- **Fail-closed philosophy** (from `command-policy.ts` header): *"when in doubt, require a confirmation. A misclassified read-only command costs one extra click; a misclassified write runs with zero approval."*
  - The classifier enumerates exact command/subcommand allowlist pairs; unknown commands, redirections (`>`), command substitution (`` ` `` / `$(`), or compound side effects fall into `requires_approval`.
- **Redaction**: `redactCommand` masks credential-like arguments in approval cards and audit summaries; `redactSensitiveText` redacts token/key patterns from memory text before SQLite storage and from Smart Peek excerpts.

### 7.3 Audit log fields and boundaries

Each `MeshAuditEntry` records `id`, `timestamp`, `direction` (`outbound` / `inbound`), peer node/device name, `kind` (read/write/transfer/manage/exec mapped to UI labels), `purpose`, `targetSummary` (sanitized path or redacted command excerpt), `approval` (`auto_readonly` / `user_allowed` / etc.), `outcome` (`ok` / `rejected` / `error`) and optional `errorCode`.

**Never stored in audit logs**: file contents, raw command stdout/stderr payloads, API keys. Retention is bounded; UIs display up to 200 recent entries by default and allow clearing (`DELETE /audit`).

### 7.4 End-to-end trust and TOFU boundary (honest model)

Noise IK (`Noise_IK_25519_ChaChaPoly_SHA256`) requires the client to know the Host's static public key before initiating. On **first pairing with a new device on the same account**, that public key is obtained from the server's member-protected device descriptor and pinned locally in `IdentityStore` (trust on first use). Subsequent connections for that `deviceId` verify against the pinned key and reject mismatches (`PEER_IDENTITY_MISMATCH`).

**Implication for users and self-hosters**: because first-key distribution is mediated by the server, the interconnect server is part of the initial trust root for new pairings. A fully compromised server could substitute its own public key for a *brand-new* first-time pairing; it **cannot** silently replace the key of a device you have **already** pinned. Users who do not want to rely on a public server's account service can self-host `dsh-mesh` and additionally pin the server TLS certificate's SPKI fingerprint via the `fp` parameter in `personal` pairing strings.

---

## 8. Complete default configuration reference

### 8.1 `MeshConfig` (`packages/mesh/src/config.ts`)

| Field | Default | Notes |
| --- | --- | --- |
| `platform` | `process.platform` | Used for default paths and platform rules |
| `deviceName` | unset (normalized OS hostname) | Trimmed, max 80 chars |
| `defaultServer` | `""` | UI default-server prefill. Source package bundles none; `dsh-orb` injects `'https://dshorb.top'` |
| `incomingPreset` | `'standard'` | Incoming preset label |
| `receiveDir` | unset (auto-derived) | Desktop `<Downloads>/dsh-mesh`; Android `/sdcard/Download/DSH-Go/mesh` |
| `stateDir` | `join(homedir(), '.dsh', 'dsh-mesh')` | State root |
| `mock` | `false` | Static mock mode (in mock mode quick-drop returns 501 `模拟模式不支持隔空快传`) |
| `forceRelay` | `false` | Disables LAN/P2P/TURN upgrades when `true` |
| `serverUrl` / `serverFingerprint` | unset | Recovery escape hatch only |
| `devComputerUse` | `false` | Local test hook for `/.dsh-mesh` CU test route |
| `logLevel` | `'info'` | `'debug' \| 'info' \| 'warn' \| 'error'` |

### 8.2 `MeshPrefs` / `MemoryPrefs` / `BackupPrefs`

Defaults from `state.ts` (`defaultPrefs`) and `memory-types.ts` (`defaultMemoryPrefs`, `defaultBackupPrefs`):

| Field | Default | Meaning |
| --- | --- | --- |
| `allowIncoming` | `true` | Accept inbound connections from admitted account peers (still gated by `allowedCallers`) |
| `allowedCallers` | `[]` | Empty = any account peer; non-empty = only listed device IDs or names |
| `allowGuardedTools` | `false` | Guarded-tool preference flag |
| `dropEnabled` | `true` | Enable inbound quick drops and desktop drop bar (`prefs()` treats anything other than `false` as enabled) |
| `memory.enabled` | `true` | Enabled automatically on `pairMesh` and account link completion (user toggle overrides and persists) |
| `memory.offlineMailboxEnabled` | `false` | Offline encrypted mailbox — strictly off, zero server requests when false |
| `memory.smartPeekEnabled` | `true` | Local document heading/excerpt peek (pure TS, ≤260 chars, redacted) |
| `memory.incognito` | `false` | Temporary incognito for floating-orb memory writes |
| `memory.distillModel` | unset (`provider/model` optional override) | Optional dedicated model for distillation |

Core profile/habit pinning is stored per `MemoryFact` item inside `super-memory.sqlite` (pinned flags managed by the memory-book UI), not as a field on `MemoryPrefs`.
| `backup.enabled` | `false` | Task file backup master switch |
| `backup.targetNodeId` | unset | Selected backup device nodeId (`None` = record memory only, never upload files) |
| `backup.maxFileBytes` | `100 * 1024 * 1024` (100 MiB) | Default per-file backup cap |
| `backup.quotaBytes` | `10 * 1024 * 1024 * 1024` (10 GiB) | Default disk quota when this device receives backups |

---

## 9. Local and server HTTP API reference

### 9.1 Device-local management API (prefix `/.dsh-mesh/v1`, `auth: 'required'`)

All paths below are relative to the prefix:

| Group | Method and path | Purpose |
| --- | --- | --- |
| Status & pairing | `GET /status` | `MeshStatus` snapshot (`serverUrl`, connectivity, self node, online/total peers, etc.) |
| | `POST /pair` | Pair using pairing string / code |
| | `POST /unpair` | Leave interconnect and revoke local identity on server |
| Account browser link | `POST /link` | Start device-link authorization (`/api/v1/link/start`) and return approval URL |
| | `POST /link/finish` / `POST /link/poll` | Finish/poll browser approval and adopt credentials |
| | `POST /link/cancel` / `GET /link/status` | Cancel pending link / get link flow status |
| Name & prefs | `POST /name` | Rename this device |
| | `GET /prefs` / `PUT /prefs` | Read/update `MeshPrefs` (response includes computed `defaultReceiveDir` / `effectiveReceiveDir`) |
| Tree & events | `GET /nodes` | Flat node list `{ items: MeshNode[] }` |
| | `GET /tree` | Aggregated device/workspace/session tree `MeshTree` |
| | `GET /events` | SSE event stream (presence, session/remote task updates, memory updates, backup/drop progress) |
| Tasks & interactions | `GET /interactions` / `GET /tasks` | Pending cross-device interactions and background remote tasks |
| Audit | `GET /audit` / `DELETE /audit` | Query audit rows (filterable by direction/kind) / clear local audit log |
| Memory | `GET /memory/status` | Memory engine status snapshot (counts, last sync time, mailbox flag, last error) |
| | `GET /memory/prefs` / `PUT /memory/prefs` | Read/update `MemoryPrefs` |
| | `POST /memory/incognito` | Toggle incognito mode |
| | `GET /memory/items` / `POST /memory/items` | Query memory book entries (filters/search) / create, update, or forget entries |
| | `POST /memory/sync` | Reconcile with all online peers now (plus mailbox pull/ack if enabled) |
| Backup | `GET /backup/status` / `PUT /backup/prefs` | Backup progress/stats / update backup prefs (target, receive dir, caps, quota) |
| | `POST /backup/files` | Immediately back up explicit local paths via deterministic worker (returns receipts, skipped and failed items) |
| Drop | `POST /drop/inspect` | Read-only pre-scan of local drop paths (file list, sizes, confirmation flags) |
| | `POST /drop/send` | Start Orb Drop send to target device(s) (or computer backup action) |
| | `GET /drop/jobs` / `GET /drop/events` | List active/historical drop jobs / subscribe to drop events |
| Dev hook | `POST /dev/computer-use` | Allowed only when `devComputerUse: true`; disabled by default |

### 9.2 Interconnect server API groups (`apps/server`)

Under `/api/v1` (`server.ts` and `account-routes.ts`):

- **Health & public config**: `GET /health`, `/healthz`, `/ready` (unauthenticated; returns `status` and `meshApi` version for client compatibility checks); `GET /api/v1/account/config` (account-mode limits such as invite-code requirement and code TTL).
- **Device auth & credentials** (both modes): `POST /api/v1/devices/register-with-code` (pairing code → device credentials), `POST /api/v1/auth/login` (personal admin login), `POST /api/v1/auth/refresh` (token rotation with lost-response successor recovery), `POST /api/v1/auth/logout`.
- **Account & device management**: `GET /api/v1/auth/me`, `GET /api/v1/me`, `GET /api/v1/devices`, `GET /api/v1/account/devices`, `GET /api/v1/nodes/self` / `DELETE /api/v1/nodes/self` (self-revoke, triggers mailbox `removeNode`), `DELETE /api/v1/devices/self`, `POST /api/v1/devices/register`, `POST /api/v1/devices/register-owned-role` (bind Host and Client roles to same owner).
- **WebRTC / ICE**: `GET /api/v1/turn/credentials` (short-lived TURN credentials for connection establishment); WebRTC offer/answer/ICE signaling over authenticated WebSocket control channel.
- **Memory ciphertext mailbox**: `POST /api/v1/memory/mailbox/put`, `GET /api/v1/memory/mailbox/pull`, `POST /api/v1/memory/mailbox/ack`, `DELETE /api/v1/memory/mailbox/clear` — mounted in **both** modes, ciphertext-only by schema.
- **Mounted only in `account` mode** (404 in `personal` by design):
  - Email codes: `POST /api/v1/auth/email/send`, `POST /api/v1/auth/email/verify`, `POST /api/v1/auth/signout`;
  - Portal views: `GET /api/v1/portal/me`, `GET /api/v1/portal/devices`, `GET /api/v1/portal/pairing-codes`, `POST /api/v1/portal/pairing-codes`, `DELETE /api/v1/portal/pairing-codes/:id`, `POST /api/v1/portal/devices/revoke`;
  - Device-link approval flow: `POST /api/v1/link/start`, `GET /api/v1/link/describe`, `POST /api/v1/link/approve`, `POST /api/v1/link/collect` (server side of client `/link/poll` polling);
- **Admin endpoints**: `/api/v1/admin/login`, `GET /api/v1/admin/nodes`, `GET/POST /api/v1/admin/pairing-codes`, `GET /api/v1/admin/stats`, `GET /api/v1/admin/accounts`, etc. In `personal` deployments, Caddy blocks public access to `/api/v1/admin/*`, `/api/v1/auth/login` and the admin SPA, leaving them reachable only on `127.0.0.1` over SSH tunnel.

---

## 10. Three-repo distribution and packaging engineering

Why is `packages/mesh-plugin` distributed as a **prebuilt deterministic tarball** embedded by each consumer instead of a plain npm install?

1. **Different consumer layouts**:
   - Desktop `dsh-orb` is an npm bundle monorepo. Its `scripts/assemble.mjs` requires `@dsh-mesh/plugin`'s tsdown output as flat `vendor/mesh/*.mjs` with **no external npm runtime resolution** (official plugin-page tarballs do not run `npm install` for nested vendor packages).
   - The Android engine runs inside a **PRoot Ubuntu rootfs** built from a Linux x86_64 host. You cannot run rootfs `pnpm install` on the host, so a prebuilt `.tgz` is unpacked into the rootfs and referenced by **absolute in-rootfs export paths** in bridge overlays.
2. **Deterministic bytes enable SHA-256 pinning**: `scripts/pack-phone.py` pins `mtime=0`, `uid/gid=0`, sorts entries, and sets gzip `mtime=0`, producing **byte-identical `.tgz` and SHA-256 for identical sources**. The Android runtime folds plugin version/hash into its `runtimeVersion` fingerprint so plugin updates trigger runtime upgrades — without byte reproducibility, unchanged code would needlessly force multi-GB runtime reinstalls.
3. **Two-layer mount, one runtime instance**: app-level rows mount `@dsh-mesh/plugin` (lifecycle, bridges, HTTP routes, `mesh` service), while preset rows mount tool subpaths into the Computer Use / `orb-phone` agent presets. Because tool entries share `ctx.get('mesh', false)`, every session uses the single background `MeshService` instance.
4. **Two prompt locations must move with tool changes** (`packages/mesh-plugin/README.md`): tool schemas register in `dsh-mesh` (`packages/mesh/src/*-tools.ts`, `device-agent.ts`), but the instructions telling the LLM *when* to call them live in **two downstream files**: desktop `dsh-orb-cordis/packages/bundle/cordis.patch.yml` and phone `dsh-orb-android/runtime/bridge/dsh-go-bridge/cordis.patch.yml`. Adding a tool without updating prompts means models rarely call it; updating prompts ahead of shipped tarballs causes "unknown tool" failures.

---

## 11. Relationship to internal PRDs and upstream protocol docs

- Files `14-interconnect-prd.md`, `25-super-memory-and-backup-prd.md`, and `26-orb-drop-send-and-attach-prd.md` in `dsh-orb-cordis/docs/` are **product requirement drafts**. Several parameters changed during implementation:
  - PRD says pure-chat buffering idles 45s; shipped constant in `super-memory-manager.ts` is `CHAT_BUFFER_IDLE_MS = 15_000` (15s) with `CHAT_BUFFER_TURNS = 3`.
  - PRD items FR-B6 ("safe v2 write-back from backup machine to origin after edit") and FR-B7 ("offline task queue + small hot-file cache on phone without backup machine") are **P1 (v1.5) planned scope and not shipped** in current code. Do not document them as available features.
  - Automatic capture of ordinary manual main-window sessions (outside floating-orb mode) is also a later optional item (P2), not default behavior.
- For base transport crypto and upstream wire protocol, follow [`end-to-end-encryption.md`](end-to-end-encryption.md), [`protocol.md`](protocol.md), and [`network.md`](network.md). For account-mode server design (matching `apps/server/src`), follow [`server-accounts.md`](server-accounts.md).
- `apps/server/README.zh.md` and `README.md` retain significant upstream "minimal single-account self-hosted server" wording. Where they conflict with `deploy/server.env.example`, `server-accounts.md`, or source code (`apps/server/src/config.ts` / `account-config.ts` / `server.ts`), **the latter and source code are authoritative**.
