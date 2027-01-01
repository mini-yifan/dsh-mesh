# dsh-mesh

[中文](README.md) · English · [日本語](README.ja.md)

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/%40dsh--mesh%2Fplugin-0.1.21-4f6ef7" alt="@dsh-mesh/plugin">
  <a href="docs/personal-agent-swarm.md"><img src="https://img.shields.io/badge/Personal%20Agent%20Swarm-docs-8a5cf6" alt="Personal Agent Swarm docs"></a>
</p>

**The interconnect and memory foundation behind DSH Orb's "Personal Agent Swarm".**

`dsh-mesh` connects DeepSeek Harness (DSH) agents running on your computers, phones, tablets, and cloud PCs into a single end-to-end encrypted device mesh: **shared cross-device Super Memory, file transfer and remote operation between machines, and backup-driven offline handoff**. Devices stop merely being "remotely reachable" — they form a swarm that shares memory, cooperates, and keeps work moving.

This repository contains three core pieces:

1. **The swarm interconnect engine and DSH plugin** (`packages/mesh` → `@dsh-mesh/mesh`, shipped as `packages/mesh-plugin` → `@dsh-mesh/plugin`): device pairing and multi-peer tree, the cross-device Super Memory engine with an optional zero-knowledge encrypted mailbox, deterministic memory-driven file backup and high-speed transfer, Orb Drop quick file transfer, direct cross-device filesystem/exec tools, and remote input routing.
2. **The interconnect server** (`apps/server`, `@dsh-remote/server`): account and pairing-code auth, device discovery, WebRTC signaling and TURN credentials, Noise ciphertext relay, two deployment modes (`personal` and `account`), and the optional memory ciphertext mailbox. The server forwards ciphertext only and stores zero memory by default.
3. **An extended Remote protocol and transport stack** (`packages/plugin`, `packages/protocol`, `packages/crypto`, `packages/webrtc`, `packages/client-core`): this repository is a fork of [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote). It keeps the upstream `ds-harness-remote` package and Remote workspace capabilities, and extends its Noise IK end-to-end encrypted protocol, Host/Client runtime, and WebRTC transport with `mesh.*` RPCs, binary backup/drop protocols, and remote input.

> **Relationship to upstream**: root `package.json` (`name: ds-harness-remote`) and `packages/plugin` still carry the full upstream Remote plugin surface (sidebar Remote entry, remote workspaces, ACP / Codex workspaces) for protocol interop and upstream merges. DSH Orb's interconnect, Super Memory, and quick-drop features live in the separate **`@dsh-mesh/plugin`** package. They have different entry points — regular users should **not** install both manually (see below).

---

## Which package should I install? (Read first)

If you found this repo from the promo video: **most users do not need to install any package from this repository separately.** `@dsh-mesh/plugin` is already bundled into the two end-user products:

| What you want | Where to get it | Is this repo's engine included? |
| --- | --- | --- |
| **Floating ball + swarm interconnect on a computer** (macOS / Windows) | Desktop plugin [`dsh-orb`](https://github.com/mini-yifan/dsh-orb-cordis): type `dsh-orb` in the DSH plugin page, or run `dsh plugin add dsh-orb` (**0.4.0+** recommended for Super Memory, backup, quick drop and remote input) | **Bundled**: `@dsh-mesh/plugin` is packed inside `dsh-orb` at build time (mounted as `dsh-orb/mesh`) |
| **DSH + swarm interconnect on a phone** (Android 8.0+ arm64) | DSH Orb Android app [`dsh-orb-android`](https://github.com/mini-yifan/dsh-orb-android): download the APK from [www.dshorb.top](https://www.dshorb.top/) or GitHub Releases | **Bundled**: the `@dsh-mesh/plugin` tarball is injected into the app's local Linux runtime rootfs |
| **Run your own swarm server / build custom distributions** | **This repository** (`apps/server` and `packages/mesh-plugin`) | See [Self-hosting the server](#self-hosting-the-interconnect-server) and [Building and integration](#source-build-packaging-and-integration) |

> **Don't confuse two Android apps**: `apps/android` in *this* repo is the upstream `ds-harness-remote` React Native / Expo client (for connecting to upstream Remote Hosts). The phone app shown in the DSH Orb Swarm video is a separate Flutter application whose source lives in **[mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android)**. Likewise, `apps/browser` (browser extension entry) and `apps/vscode` belong to the upstream Remote client family.

### The three ecosystem repositories

| Repository | Role | License |
| --- | --- | --- |
| [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis) | Desktop `dsh-orb` floating-ball plugin (Computer Use, dual-track agent, voice, built-in interconnect & Super Memory UI) | MIT |
| [mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android) | DSH Orb phone app (on-device DSH engine, phone control, floating orb, interconnect / Super Memory / remote control screens) | AGPL-3.0 (`sdk/` and `examples/` MIT) |
| **mini-yifan/dsh-mesh** (this repo) | Swarm engine, distributable `@dsh-mesh/plugin`, interconnect server, and Remote encrypted protocol stack | MIT |

Deep dive: **[Personal Agent Swarm — Architecture and Protocols](docs/personal-agent-swarm.md)** ([中文版](docs/personal-agent-swarm.zh.md)).

---

## How "swarm" maps to code in this repo

The three-step story from the promo video maps directly onto modules here:

### Step 1: Every device is capable on its own (this repo connects them)

Single-device capability comes from the desktop plugin (13 Computer Use GUI tools + background `code_agent`) and the phone app (on-device DSH engine + accessibility phone control). This repo makes those capable nodes **discoverable, reachable, and governable**:

- **Device tree and presence**: `MeshService` tracks local and account peers, workspaces, and remote session trees (`tree` / `nodes` / `status`), supports renaming "this device" (duplicate names get a numeric suffix), and pushes live presence via SSE (`/.dsh-mesh/v1/events`).
- **Two ways to join, matching the server's two modes**:
  - **Account + browser authorization** (server in `DSH_MESH_MODE=account`, e.g. official `dshorb.top`): turn on **Join interconnect** → client calls `POST /api/v1/link/start` and opens the portal in a browser → user signs in with an email verification code and approves → client polls `/link/poll` and adopts paired credentials automatically. **No manual pairing code copy-paste.**
  - **Pairing string / pairing code** (server in `personal` mode, or any deployment with a pairing admin page): paste a `dshmesh://<host>/pair?v=1&code=<8-char-code>[&fp=<fingerprint>]` string or scan a QR code (`parsePairing` strictly validates scheme, version, code pattern, and fingerprint format), or fill host + code + fingerprint manually. Pairing codes are single-use (`CODE_USED`, `CODE_EXPIRED`, and rate-limit errors are mapped to explicit codes).

### Step 2: Shared cross-device Super Memory (`SuperMemoryManager` + `SuperMemoryStore` + `memory-crypto`)

- **Unified data model** in local `node:sqlite` (`super-memory.sqlite` — built into Node, zero native SQLite add-on build, completely separate from Android's companion-room database):
  - **Episodes (work events)**: title, summary, `openLoops` (unresolved follow-ups), tags, origin device, touched file artifacts, and backup receipts.
  - **Facts (long-term memory)**: `profile`, `preference`, `project`, or `note`. Core pinned profile/habits are injected every turn; other facts are recalled by relevance.
  - **OpLog**: every insert/update/delete becomes an idempotent, source-ordered operation log entry — the atomic unit of cross-device sync.
- **Hybrid async distillation (`memory-distiller.ts`)**:
  - File changes, sub-agent completions, and explicit notes distill immediately; pure conversation buffers 3 turns or 15 seconds idle before distilling.
  - One lightweight `llm.stream` call produces the prose summary, `aliases` (colloquial synonyms for zero-embedding bilingual recall), and fact `add`/`update` actions; on model failure it falls back to deterministic local rules so memories never drop.
  - **Receipts are separated from prose**: backup coordinates, `sha256`, and verification status are written by **worker code** (`VERIFIED_BACKUP` receipts), never composed by an LLM.
  - Text is redacted with `redactSensitiveText` before storage. `memory_note` supports `save`, `update` (correct stale facts by ID), and `forget` (permanent deletion via tombstone OpLog, with optional `deleteBackup` to remove linked file copies on the backup device).
- **Local recall with zero model calls**: before each user message, relevant context is assembled locally — device/backup posture brief, recent cross-device activity brief, and keyword/alias-matched memories — **no retrieval LLM call and no vector DB required**. Agents can also explicitly call `memory_search` (compact index, default 10 / max 30 per kind) then `memory_get` (1–10 items by exact ID or short prefix, returning `originPath`, `VERIFIED_BACKUP`, `sha256`, `smartPeek`, and `openLoops`).
- **Equal-peer sync + strict zero server storage**:
  - `propagateOps` pushes `mesh.memory.push` directly to all online peers over their **Noise IK** (`Noise_IK_25519_ChaChaPoly_SHA256`) encrypted channels. On connect or manual sync, peers exchange watermarks (`mesh.memory.watermarks` / `mesh.memory.pull`) and pull/push missing deltas in batches (enabling multi-hop gossip relay through a phone between two computers that never overlap in uptime).
  - **Zero-storage invariant**: when `offlineMailboxEnabled` is `false` (default), `propagateOps` returns right after direct pushes and **makes zero server mailbox requests**.
- **Optional zero-knowledge offline encrypted mailbox** (`offlineMailboxEnabled = true`):
  - Only incremental ops **not delivered to online peers** are encrypted into envelopes with the group Sync Key (32 bytes, **AES-256-GCM**) and uploaded to `/api/v1/memory/mailbox/put`. The Sync Key is exchanged/converged over peer Noise E2EE RPC (`mesh.memory.keyExchange`) — **the server never sees the key**.
  - Server-side `MailboxStore` enforces: **256 KiB** max ciphertext per envelope; per-owner (`owner` account scope) and per-recipient `nodeId` addressing; on `pull` + `ack` a device is removed from `pendingNodeIds`, and **once `pendingNodeIds` becomes empty the envelope is physically removed from persisted storage immediately**. Revoking a device triggers `removeNode` cleanup of its pending envelopes. Default TTL is **7 days** (max **14 days**) with expiry destruction. Count and byte quotas also cap growth (per owner: 200 envelopes / 2 MiB; global: 4,000 envelopes / 16 MiB).
  - **Never stores files**: the mailbox schema accepts only ciphertext text-op envelopes. Attachments and backup files never pass through it.

### Step 3: File transfer, remote operation, and offline handoff

#### 3.1 Model-facing cross-device tools

| Entry subpath / tools | Purpose and guardrails |
| --- | --- |
| `@dsh-mesh/plugin/device-agent`<br>`device_agent`, `device_agent_devices`, `device_agent_status`, `device_agent_stop` | Dispatch a complete job to another device's agent session (multi-step coding, documents, builds, operating desktop software or phone apps). Supports local attachments, follow-up on an existing `session_id` (`mode: "interrupt"` default, `"queue"` to wait), status polling, and stopping remote tasks. |
| `@dsh-mesh/plugin/remote-direct-tools`<br>`remote_fs_roots` / `list` / `search` / `read` / `write` / `manage` / `copy`, `remote_exec` | Operate remote files and shell directly without spawning a remote LLM turn. `remote_fs_roots` discovers common roots (Desktop/Downloads/Documents/drives, phone `/sdcard/DCIM`, configured `receiveDir`) and Android storage-permission status. `remote_fs_copy` without `to_path` lands in the target's `receiveDir`. Every call requires a `purpose` string for audit. |
| `@dsh-mesh/plugin/memory-tools`<br>`memory_search`, `memory_get`, `memory_note`, `backup_files` | Search/fetch memory details, save/update/forget memories, and explicitly back up local files/folders to the configured backup device (`backup_files` requires `confirmed: true` after user confirmation for large folders > 50 files or > 200 MB). |
| `@dsh-mesh/plugin/return-files`<br>`mesh_return_files` | Explicitly return deliverable file paths from a background cross-device task to the caller. |

**Two-tier approval for `remote_exec` (`command-policy.ts`)**:
- **Strict read-only allowlist + syntactic guards** (both sides of a pipeline must be allowlisted read-only commands). `readonly` commands run without a prompt (`auto_readonly`), but only after `assertNotSensitiveCommand` blocks credential-reading variants.
- Everything else is `requires_approval`: a cross-device command-execution confirmation card pops up on the origin device showing purpose, target device, directory, and the **redacted command** (`redactCommand`). Only explicit user approval dispatches it; rejection or unavailable approval returns stable reason codes (`USER_REJECTED` / `APPROVAL_UNAVAILABLE`) and is audited. Timeout is capped at `120s`.

#### 3.2 Memory-driven file backup (`backup-client.ts` + Host backup bridge)

- **Deterministic background worker**: serial queue running outside model context (**0 inference tokens**). Receipts (device, target path, hash, size) enter memory and broadcast **only after** files arrive and pass atomic **SHA-256** verification on the target. Offline target or transfer error → recorded honestly as not backed up.
- **High-speed transfer**:
  - **Direct-first**: LAN / P2P direct (512 KiB chunks) with graceful fallback to encrypted Relay (256 KiB chunks); concurrency window capped at **4** so chat/control/memory traffic never suffers head-of-line blocking; bounded retries.
  - **Dedup and delta**: instant whole-file SHA-256 dedup (`already_synced`); **ZIP entry-level delta** (`zip-delta`) for `.pptx` / `.docx` / `.xlsx`; **FastCDC content-defined block delta** (`block-delta`) for other files; resumable staging bitmaps (`resumeIndices`); and smart compression (`smartCompress`).
  - **Binary payloads**: when the peer advertises `mesh.backup.binary.v1`, chunks use raw `"DSHB"` binary frames to avoid Base64 overhead.
- **Receiver governance**: the Host backup bridge controls the local backup receive folder (`backupDir`), per-file size cap (1–500 MB configurable in desktop UI, default 100 MB), and local backup disk quota (default 10 GB).
- **Routing rule (FR-B5)**: if the origin device is online, prefer it. Only when the origin is offline, memory contains a `VERIFIED_BACKUP` receipt for that file, and the backup device is online does the agent route work to the backup copy. Without a recorded backup, the agent tells the user honestly instead of rummaging through the backup machine's folders.

#### 3.3 Orb Drop quick file transfer (`drop-client.ts`)

- Powers the desktop "drag files onto the floating ball → device bar" flow: pre-inspection (`inspectDropPaths`) counts files/bytes/kinds, skips Office lock files (`~$*`), `.DS_Store`, `*.tmp`, `*.part`, etc., and applies `RemoteFsGuard` credential denylists and symlink checks on every path.
- Uses the same direct-first chunked/binary transport (capability `mesh.drop.binary.v1`), costing **0 LLM tokens and never writing to Super Memory**. Files land in the receiver's `receiveDir` (auto-renamed on conflict, never overwriting) and emit `onBatchReceived` for system notifications.
- Large-batch guards: confirmation required above **200 files or 500 MB** for quick drops, **50 files or 200 MB** for computer backup.
- Local receive toggle `prefs.dropEnabled` (default `true`): turning it off makes `dropHost` refuse inbound quick drops while leaving AI-driven `remote_fs_copy` transfers unaffected.

#### 3.4 Remote keyboard/mouse and desktop app integration (Remote Input)

- Defines and forwards remote input RPCs (mouse move/down/up/click/scroll, key chords, text, `releaseAll`, desktop app launch, remote floating-ball `orb` pin/draft/send, and orb avatar snapshots). On the Host side, `remoteInput` is exposed **only when `prefs.allowIncoming` is true**.
- Actual keystroke/mouse synthesis is injected by the host product as a Cordis service named **`orbRemoteInput`** (desktop `dsh-orb` implements it on macOS / Windows via native `koffi`; the Android engine runtime does not provide a desktop input backend, so phones primarily act as **controllers** of computers).
- The phone app's **Remote control** screen consumes these RPCs: trackpad gestures, shortcut chords, typed/spoken text to cursor, quick app launch, and remote ball control.

---

## Security and permission model (explicit boundaries)

- **End-to-end transport encryption**: uses the fixed `Noise_IK_25519_ChaChaPoly_SHA256` suite inherited from `ds-harness-remote` (see [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)). LAN, P2P, TURN, and WebSocket Relay only carry ciphertext; the cipher suite never changes with the network path.
- **Two-layer authorization & trust assumptions**: connections require both server-side account membership (same account, not revoked) and local identity-key pinning (a known `deviceId` presenting a changed public key is rejected with `identity_mismatch`). For first-time pairing with a new device on your account, the public key is distributed via the server's device list (trust-on-first-use pinning), so you must trust the account management of the interconnect server you use — self-host to avoid trusting a public operator.
- **Hard credential path denylist (`RemoteFsGuard`)**: enforced uniformly across remote FS, backup, and drop bridges. Blocks `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker/config.json`, `.npmrc`, `.netrc`, the `~/.dsh/auth*` family, macOS Keychains, Windows Credentials, `/etc/shadow`, `/proc/self/environ`, `/proc/environ`, and this plugin's own `stateDir`. For non-existent write targets it realpath-resolves the nearest existing ancestor so a symlinked parent cannot redirect writes into credential directories. Violations throw `SENSITIVE_PATH_DENIED`.
- **Inbound admission (`admitPeer`)**: `prefs.allowIncoming` is the master switch; `allowedCallers` is an allowlist of device IDs or names (**empty list = allow any device on this account**; non-empty restricts to listed entries). Preferences are read via `prefsProvider` on every inbound connection, so changes apply immediately.
- **Audit log (`audit-log.ts`)**: records timestamp, direction (outbound/inbound), peer device, task `purpose`, operation kind (read/write/transfer/manage/exec), approval outcome (`auto_readonly` / `user_allowed` / rejected), and result — **never file contents**. Local routes support query (`GET /audit`) and clear (`DELETE /audit`).
- **Server privacy hygiene**: in `personal` mode, Caddy exposes only the device control plane and WebSocket on public 443 and binds the admin page to `127.0.0.1:8080` (SSH tunnel only); public requests to `/api/v1/admin/*` get 404. The `account` Caddy config strips query strings (which can carry link IDs) and verbose headers/TLS metadata from access logs. Refresh-token rotation supports lost-response recovery with replay protection (see protocol docs).

---

## Self-hosting the interconnect server

The server is a standalone Node process (`apps/server`), built into a container via `apps/server/Dockerfile` and `deploy/`. CI builds and pushes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/<owner>/dsh-mesh/server` (e.g. `ghcr.io/mini-yifan/dsh-mesh/server`) on `v*` tags; building from source always works (`deploy/compose*.yaml` builds locally from source by default).

### Choose between `personal` and `account`

| Aspect | `personal` (personal mode, default) | `account` (account mode — what official `dshorb.top` runs) |
| :--- | :--- | :--- |
| Trust domain | One deployment = one trust domain | One email account = one trust domain (multi-tenant isolation) |
| How devices join | Admin password on admin page → generate **one-time pairing code / string** → client uses manual pairing or pastes `dshmesh://…` | Client **Join interconnect** → browser portal with **email-code sign-in and approve** (`/api/v1/link/*` device-link polling auto-pairs). Portal can also issue pairing strings |
| Web UI | Minimal admin page, bound to **`127.0.0.1:8080` only** (Caddy on public 443 proxies only device control APIs and WS, returning 404 for admin/login paths) | Full public SPA portal (sign-in, `/app/login` approval, device list, pairing-code management) |
| Mail server | **Not needed** | Required (SMTP: Alibaba DirectMail, SES, Resend, Mailgun, etc.). `console` transport is for local trials only — on a public URL it is rejected unless you explicitly set `DSH_MESH_ALLOW_CONSOLE_MAIL=1` (**never enable on production**) |
| Account routes | `/api/v1/auth/email/*`, `/api/v1/portal/*`, `/api/v1/link/*` are **not mounted (404 by design)** | Mounted, backed by `accounts.sqlite3` for accounts/challenges/sessions plus `state.json` for device state |
| Memory mailbox routes | Supported in **both** modes (`/api/v1/memory/mailbox/put\|pull\|ack\|clear`; zero traffic unless a client opts into the mailbox) | Same |
| TLS and fingerprint pinning | Self-signed cert + `fp` (SPKI SHA-256) fingerprint pinning by default; no domain required | Public CA cert (auto-issued by Caddy); clients verify via system CA store (`DSH_SERVER_CERT_FINGERPRINT` left empty) |

> **Most common self-host mistake**: running a `personal` server and clicking "Join interconnect" expecting a browser email login page. `personal` does not mount `/link/*` or email-auth routes (they return 404) — use the **pairing string** from the admin page under **Pair manually**. For the "flip switch → browser login → approve" UX shown in the video, deploy **`account`** mode.

### Option A: Personal quick self-host (`personal` — no domain or mail server needed)

On your server (with Docker and docker compose):

```bash
git clone https://github.com/mini-yifan/dsh-mesh.git
cd dsh-mesh/deploy

# 1) Generate a self-signed cert and print its SPKI SHA-256 fingerprint (replace $SERVER_IP)
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 3650 \
  -subj "/CN=$SERVER_IP" -addext "subjectAltName=IP:$SERVER_IP"
openssl x509 -in certs/cert.pem -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl base64 -A | tr '+/' '-_' | tr -d '='
# The last output line is your 43-char SPKI fingerprint for DSH_SERVER_CERT_FINGERPRINT below

# 2) Create server.env
cp server.env.example server.env
chmod 600 server.env
```

Edit `server.env`:
- `DSH_MESH_MODE=personal` (already default)
- `DSH_SERVER_PUBLIC_URL=https://<your-server-ip>` (must include `https://`, no path)
- `DSH_SERVER_ACCOUNT=<admin-account-id>` and `DSH_SERVER_PASSWORD=<strong password, >=12 chars>`
- `DSH_SERVER_CERT_FINGERPRINT=<the 43-char fingerprint above>`

Start and verify:

```bash
docker compose up -d --build
curl -k https://127.0.0.1/health     # expect {"status":"ok","meshApi":1,...}
```

Open the admin page to generate a pairing string (via SSH tunnel, since admin UI is not exposed publicly):

```bash
ssh -L 8080:127.0.0.1:8080 root@<server-ip>
# Open http://127.0.0.1:8080 in your local browser, log in, generate pairing code / string
```

On each device (desktop **Settings → Interconnect (`dsh-orb互联`)** or phone interconnect page), use **manual pairing** and paste `dshmesh://<IP>/pair?v=1&code=…&fp=…` (or fill host + 8-char code + fingerprint). When rotating certificates, keeping the same private key keeps the SPKI fingerprint unchanged; otherwise devices must re-pair with the new fingerprint.

Full walkthrough in [deploy/README.md](deploy/README.md).

### Option B: Full account portal (`account` — for teams / multi-account)

Requires: **a public domain pointing to your server** (ports 80/443 reachable for Caddy automatic TLS) and **an SMTP sending account**.

1. Add an A record for `mesh.example.com` pointing to your server.
2. Create `deploy/server.env` (`cp deploy/server.env.example deploy/server.env`) and set:
   - `DSH_MESH_MODE=account`
   - `DSH_SERVER_PUBLIC_URL=https://mesh.example.com` (must match the browser origin **exactly** — scheme, host, non-default port; no path. Mismatches cause Caddy/server Origin checks to reject assets with 403 or white-screen pages)
   - `DSH_MESH_ACCOUNT_PEPPER=<random string >=32 chars>` (generate with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`; **rotating it invalidates all pending email codes and active web sessions**, while already paired device credentials remain valid because only their hashes are stored)
   - Mail: `DSH_MESH_MAIL_TRANSPORT=smtp` and `DSH_MESH_SMTP_HOST` / `DSH_MESH_SMTP_PORT` (465 implicit TLS or 25/587 STARTTLS) / `DSH_MESH_SMTP_SECURITY` (`ssl` or `starttls`) / `DSH_MESH_SMTP_USERNAME` / `DSH_MESH_SMTP_PASSWORD` / `DSH_MESH_MAIL_FROM` (or use `DSH_MESH_MAIL_REGION` shortcut like `cn-hangzhou`)
   - Optional: `DSH_MESH_INVITE_CODE=<invite code for new accounts>` and `DSH_MESH_ADMIN_EMAILS=<comma-separated admin emails>`
3. **Prepare your Caddyfile**: `deploy/Caddyfile.account` in this repo is tailored to the author's production `dshorb.top` and `www.dshorb.top` sites (it references a separate `dsh-orb-site` container and `/app/update.json` update routes). For your own domain, copy it or write a minimal Caddyfile (e.g. `deploy/Caddyfile.selfhost`) that simply proxies your domain to `server:8080`, and mount it in compose:

   ```caddyfile
   mesh.example.com {
       encode zstd gzip
       reverse_proxy server:8080 {
           header_up X-Forwarded-For {remote_host}
           header_up X-Real-IP {remote_host}
       }
   }
   ```

   In `compose.account.yaml`, change the `./Caddyfile.account:/etc/caddy/Caddyfile:ro` mount to your file. (`compose.account.yaml` already sets `DSH_SERVER_HOST=0.0.0.0`, a dedicated account SQLite volume, and `DSH_SERVER_TRUSTED_PROXY_IPS: 172.16.0.0/12` for the Caddy container network.)
4. Start and verify:

   ```bash
   cd deploy
   docker compose -f compose.account.yaml up -d --build
   curl https://mesh.example.com/health
   ```

5. Client setup: on desktop open **Settings → Interconnect** and choose "Another server" with `https://mesh.example.com` (enter the same server URL on the phone), turn on **Join interconnect**, and complete email-code login and approval on your own portal.

For rate limits (code TTL 600s, 60s cooldown, daily email caps) and operational details, see **[docs/server-accounts.md](docs/server-accounts.md)** and `deploy/server.env.example` (code in `apps/server/src/config.ts` and `account-config.ts` is authoritative).

### STUN/TURN and Relay pacing on self-hosted servers

- Without ICE config, connections fall back to encrypted Relay. Setting `DSH_SERVER_STUN_URLS` helps peers establish direct P2P across NATs.
- For symmetric NAT fallback, deploy coturn and set `DSH_SERVER_TURN_URLS` with either `DSH_SERVER_TURN_SECRET` (coturn REST API shared secret) or static `DSH_SERVER_TURN_USERNAME` / `DSH_SERVER_TURN_PASSWORD` (never both). The server issues short-lived credentials via `GET /api/v1/turn/credentials` and never exposes a shared secret to clients.
- Optional lossless Relay byte-rate pacing via `DSH_SERVER_RELAY_MAX_BPS_PER_LINK` and `DSH_SERVER_RELAY_MAX_BPS_GLOBAL` uses TCP backpressure (`ws.pause`/`resume`) without dropping frames or breaking Noise frame ordering.

---

## Source build, packaging, and integration

### Package layout

| Path | Package / role | Notes |
| --- | --- | --- |
| `packages/mesh` | `@dsh-mesh/mesh` | Core TypeScript implementation: `MeshService`, `MeshHost`, `SuperMemoryManager`, `BackupClient`, `DropClient`, memory SQLite store & crypto, tool definitions, local HTTP routes `registerMeshRoutes` |
| `packages/mesh-plugin` | `@dsh-mesh/plugin` | **Distribution unit**: re-exports `@dsh-mesh/mesh`, bundles via tsdown into self-contained `bundle/`, packed deterministically into `dist-phone/dsh-mesh-plugin-<version>.tgz` |
| `packages/plugin` (+ root) | `ds-harness-remote` | Forked upstream Host runtime and internal bridges (`ds-harness-remote/internal`: `HostPluginRuntime`, `RemoteFsBridge`, `RemoteExecBridge`, `BackupHostBridge`, drop/input bridges, `RemoteFsGuard`) |
| `packages/protocol` / `crypto` / `webrtc` / `client-core` | `@dsh-remote/*` | Wire protocol, Noise crypto, WebRTC data channels, and adaptive transport client core |
| `apps/server` | `@dsh-remote/server` | Interconnect server (Node HTTP/WebSocket + Vite-built portal SPA) |

### Building and packing `@dsh-mesh/plugin`

Environment: Node.js **24.x** (dev/CI baseline `24.9.0`; code uses built-in `node:sqlite`) and pnpm **9.15.4** (pinned by root `package.json` `packageManager`, via `corepack`).

```bash
pnpm install --frozen-lockfile

# 1) Build core package @dsh-mesh/mesh (src -> dist)
pnpm --filter @dsh-mesh/mesh build

# 2) Bundle with tsdown — the tsdown binary lives in root node_modules, run from root context
cd packages/mesh-plugin
../../node_modules/.bin/tsdown --config tsdown.config.ts

# 3) Deterministic phone tarball (fixed mtime/uid/gid, sorted entries, zero gzip mtime)
pnpm pack:phone    # runs python3 scripts/pack-phone.py -> dist-phone/dsh-mesh-plugin-<version>.tgz
```

> **Release discipline (load-bearing)**:
> - Keep `version` in `packages/mesh-plugin/package.json` and `packages/mesh-plugin/dsh-plugin.json` **in sync and bumped together**; the phone runtime refuses to extract a tarball whose `DSH_PLUGIN_VERSION` disagrees with `package.json`.
> - **Bumping a version is not shipping it**: neither consumer rebuilds this package. After packing you must push it into both consumers:
>   - **Desktop**: in `dsh-orb-cordis/packages/bundle` run `node scripts/sync-mesh.mjs` (picks the highest version-sorted `.tgz` in `../dsh-mesh/packages/mesh-plugin/dist-phone/` and refreshes `vendor/mesh` — check with `diff -rq` so stale extra tarballs don't fool you), then run `pnpm --filter dsh-orb run pack`.
>   - **Phone**: place the new tarball into `dsh-orb-android`'s runtime packaging inputs with its updated pinned SHA-256, rebuild the rootfs (see `runtime/` in `dsh-orb-android`), and rebuild the APK/runtime package.
> - Full rules (why old tarballs referenced by consumers must be kept, keeping the two Agent prompt copies in sync, etc.) are in **[packages/mesh-plugin/README.md](packages/mesh-plugin/README.md)**.

### How the desktop and phone consumers wire it in

- **Desktop `dsh-orb`** (`packages/bundle/cordis.patch.yml`): mounts the vendored bundle under `dsh-orb/mesh`:
  - App-level row: `- id: dsh-mesh  name: 'dsh-orb/mesh'` (with `defaultServer: 'https://dshorb.top'`, etc.).
  - Tool rows in the Computer Use preset: `dsh-orb/mesh/device-agent`, `dsh-orb/mesh/remote-direct-tools`, `dsh-orb/mesh/memory-tools`; background return preset uses `dsh-orb/mesh/return-files`.
  - Desktop host also provides the `orbRemoteInput` Cordis service and adapts `/.dsh-orb/mesh/*` to `/.dsh-mesh/v1/*` for the settings page and helper interconnect window.
- **DSH Orb Android**: `runtime/` unpacks the tarball into the rootfs plugin folder; engine overlay (`cordis.patch.yml` and `phone-background.patch.yml`) mounts `@dsh-mesh/plugin` at app level and attaches `device-agent` / `remote-direct-tools` / `memory-tools` / `return-files` by absolute export path into `orb-phone` and background presets, with matching tool/memory routing instructions in prompts. Flutter talks to it over the app ↔ engine HTTP bridge.

### Mounting in a custom Cordis host (advanced)

For a DeepSeek Harness Host process that already provides `typertGateway` (`@dsh-mesh/plugin` injects `typertGateway`; local HTTP admin routes also use optional `webServer` and `connection` services):

- App-level plugin row: `id: dsh-mesh`, `name: '@dsh-mesh/plugin'`
- Tool subpath rows for your agent preset(s):
  - `@dsh-mesh/plugin/device-agent`
  - `@dsh-mesh/plugin/remote-direct-tools`
  - `@dsh-mesh/plugin/memory-tools`
  - `@dsh-mesh/plugin/return-files` (where background deliverables should return to callers)

Main `MeshConfig` fields (defaults in `packages/mesh/src/config.ts`):

| Field | Type / default | Meaning |
| --- | --- | --- |
| `defaultServer` | `string`, default `""` | Prefilled default server in UI. **The published source tree bundles no public server URL** — distributions inject it (e.g. `dsh-orb` sets `https://dshorb.top`) |
| `deviceName` | `string` | Preferred local device name (defaults to normalized hostname; duplicate names get a numeric suffix) |
| `stateDir` | `string`, default `~/.dsh/dsh-mesh` | Root directory for identity keys, pairing state, `memory-sync-key.json`, `super-memory.sqlite`, and audit logs (subdirectories scoped per server origin) |
| `receiveDir` | `string` | Default receive directory (if unset, derived per platform: `Downloads/dsh-mesh` on desktop, `/sdcard/Download/DSH-Go/mesh` on Android) |
| `forceRelay` | `boolean`, default `false` | Force server Relay only; disables adaptive LAN/P2P/TURN direct upgrades |
| `serverUrl` / `serverFingerprint` | `string` | Recovery escape hatch for a profile whose `state.json` was lost; normal setups use pairing/login flows |
| `mock` | `boolean`, default `false` | Static mock data mode for UI development only (no real connections or transfers) |
| `logLevel` | `'debug' \| 'info' \| 'warn' \| 'error'`, default `'info'` | Plugin log level |

Once activated, the plugin provides a Cordis service **`mesh`** (`MeshService`, resolvable via `ctx.get('mesh')`) and registers local HTTP routes under `/.dsh-mesh/v1/*` (authenticated / loopback-origin protected):

- Status & pairing: `GET /status`, `POST /pair`, `POST /unpair`, `POST /link`, `POST /link/poll`, `POST /link/cancel`, `GET /link/status`, `POST /name`
- Prefs, tree & audit: `GET/PUT /prefs`, `GET /nodes`, `GET /tree`, `GET /events` (SSE), `GET /interactions`, `GET /tasks`, `GET/DELETE /audit`
- Memory: `GET /memory/status`, `GET/PUT /memory/prefs`, `POST /memory/incognito`, `GET/POST /memory/items`, `POST /memory/sync`
- Backup & drop: `GET /backup/status`, `PUT /backup/prefs`, `POST /backup/files`, `POST /drop/inspect`, `POST /drop/send`, `GET /drop/jobs`, `GET /drop/events`

---

## Build, typecheck, and test commands

Root `package.json` intentionally has no top-level `scripts` — run per-package via `pnpm --filter`, matching CI:

```bash
# Core swarm engine tests (vitest) and typecheck
pnpm --filter @dsh-mesh/mesh test
pnpm --filter @dsh-mesh/mesh check

# Forked Remote host plugin
pnpm --filter ds-harness-remote build
pnpm --filter ds-harness-remote test

# Server check, build and tests
pnpm --filter @dsh-remote/server check
pnpm --filter @dsh-remote/server build
pnpm --filter @dsh-remote/server test
```

Release verification scripts live in `scripts/` (`verify-dsh-plugin.mjs`, `verify-packed-webrtc.mjs`, etc.). Passing unit tests does not replace cross-machine E2E checks over real NATs, aggressive mobile OEM background policies, or elevated Windows windows — see `AGENTS.md` for previously recorded verification boundaries.

---

## Protocol, compatibility, and upstream docs

This repo carries both the upstream `ds-harness-remote` wire protocol and DSH Orb mesh extensions. Keep the two entry surfaces straight when reading older docs:

### Swarm-specific (Orb Mesh / Super Memory / Drop)

- **[Personal Agent Swarm — Architecture and Protocols](docs/personal-agent-swarm.md)** ([中文版](docs/personal-agent-swarm.zh.md))
- [packages/mesh-plugin/README.md](packages/mesh-plugin/README.md) — authoritative packaging, versioning, and cross-repo sync rules
- [packages/plugin/README.md](packages/plugin/README.md) — upstream host plugin and Remote Tool injection docs
- [docs/device-pairing-v1.md](docs/device-pairing-v1.md) — device pairing notes
- [docs/PRIVACY.md](docs/PRIVACY.md) — privacy notes for upstream Remote; for the Super Memory "zero server storage by default / encrypted mailbox" policy, follow this README and the Swarm architecture doc

### Encryption, network, and protocol base

- [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md) — Noise IK suite, identity pinning, two-layer authorization, and first-key trust boundaries
- [docs/network.md](docs/network.md) — outbound connections, LAN / P2P / TURN / Relay routing and recovery
- [docs/protocol.md](docs/protocol.md) — Remote Protocol v1 wire specification
- [docs/server-accounts.md](docs/server-accounts.md) — authoritative `DSH_MESH_MODE=account` design (matches this repo's code)
- [deploy/README.md](deploy/README.md) — `personal` self-signed deployment guide
- [docs/compatibility.zh.md](docs/compatibility.zh.md) ([English](docs/compatibility.md)) — upstream Remote plugin compatibility with DSH `0.2.x` carriers. Note desktop `dsh-orb@0.4.0` targets `0.4.0-rc.1` and declares `>=0.1.7-rc.2 <0.5.0-0`, while the mesh host plugin relies on official Typert (`typertGateway`) carriers.
- [docs/README.md](docs/README.md) — full documentation index (including upstream ACP, `apps/vscode`, etc.)

---

## Upstream credits and attribution

This repository is derived from **[liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)** by **Liguo Bao (liguobao)** under the [MIT License](LICENSE), with git `upstream` pointing to `https://github.com/liguobao/ds-harness-remote.git`.

Its foundational **Noise IK end-to-end encryption protocol, Host/Client Typert runtime wrappers, adaptive WebRTC (LAN/P2P/TURN) transport, relay, and device credential model** are what made a DSH Orb swarm foundation feasible on top. Our thanks to Liguo Bao and all upstream contributors.

What this fork adds or changes on top:

- New `packages/mesh` (`@dsh-mesh/mesh`) and `packages/mesh-plugin` (`@dsh-mesh/plugin`) — a separately packaged swarm plugin without the upstream sidebar UI.
- Cross-device Super Memory engine, AES-256-GCM zero-knowledge mailbox protocol and background backup worker; server `/api/v1/memory/mailbox/*` endpoints and storage quotas.
- Extended Host/Client bridges inside Remote internals: direct FS/exec bridges (`RemoteFsBridge` / `RemoteExecBridge`), backup host bridge, Orb Drop bridge, remote input bridge, `"DSHB"` binary frames, and ZIP/block-level delta transfer.
- Server `DSH_MESH_MODE` dual-mode support (`personal` and multi-tenant `account` with email codes, device-link approval polling, portal, and account-isolated SQLite storage), plus lossless Relay byte-rate pacing and transport-selection logging.
- Upstream Remote's multi-backend remote workspaces (ACP for Codex, Cursor, Antigravity, etc.) and sidebar remote access remain maintained in the root `ds-harness-remote` package; their verification scope follows upstream docs and CI and is not implied for the DSH Orb swarm UI.

## License

[MIT](LICENSE). Upstream-derived portions remain copyright their original authors and contributors under MIT. Third-party dependencies in subpackages keep their own licenses.

DSH Orb and dsh-mesh are community open-source projects with no affiliation to, endorsement by, or connection with DeepSeek AI. DeepSeek names and marks belong to their respective owners.
