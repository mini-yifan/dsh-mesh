import {
  ClientConnection,
  ClientServerApi,
  DROP_RECEIVE_CAPABILITY,
  IdentityStore,
  RemoteTypertGateway,
  SafeLogger,
  loadNodeRtcFactory,
  type HostIdentity,
  type ResolvedConfig,
  type ServerHostDevice,
} from 'ds-harness-remote/internal'
import type { MeshNode } from './types.js'
import type { ResolvedMeshConfig } from './config.js'

export interface PeerEntry {
  node: MeshNode
  status: 'connecting' | 'online' | 'offline'
  gateway?: RemoteTypertGateway
  connection?: ClientConnection
  remote?: Awaited<ReturnType<ClientConnection['connect']>>
  error?: string
  /** Protocol code behind `error`, when the throw carried one. */
  errorCode?: string
  /**
   * Latest presence answer from the Server. `node.online` is the *local* view
   * (whether our tunnel is up), so the retry cadence needs the Server's answer
   * kept separately.
   */
  serverOnline?: boolean
  retryTimer?: ReturnType<typeof setTimeout>
  retryAttempt?: number
  nextRetryAt?: number
  lastCapProbeAt?: number
  capProbing?: boolean
  upgradeAbort?: AbortController
}

const RETRY_BACKOFF_MS = [4_000, 8_000, 16_000, 32_000, 60_000]
const CAP_PROBE_TTL_MS = 5 * 60_000
const PRESENCE_POLL_MS = 10_000

/**
 * One Client control connection per remote Host. The upstream client runtime
 * keeps a single active Host; this manager owns the N-per-node topology v0
 * needs and never touches the official Typert gateway or the UI singleton.
 */
export class MeshPeers {
  private readonly entries = new Map<string, PeerEntry>()
  private timer?: ReturnType<typeof setInterval>
  private refreshPromise?: Promise<void>
  private closed = false

  constructor(
    private readonly config: ResolvedMeshConfig,
    private readonly runtimeConfig: ResolvedConfig,
    private readonly server: ClientServerApi,
    private readonly identity: HostIdentity,
    private readonly identities: IdentityStore,
    private readonly logger: SafeLogger,
    private readonly createWebSocket: (url: string) => WebSocket,
    private readonly selfNodeId?: string,
    private readonly selfHostDeviceId?: string,
    private readonly onPeerOnline?: (nodeId: string) => void,
  ) {}

  async start(): Promise<void> {
    // A transient API rate limit or network error must not permanently disable
    // the peer manager; the presence poll retries on its own.
    await this.refresh().catch(error => {
      this.logger.warn('mesh presence refresh failed', { code: error instanceof Error ? error.message.slice(0, 120) : 'unknown' })
    })
    this.timer = setInterval(() => { void this.refresh().catch(() => undefined) }, PRESENCE_POLL_MS)
    this.timer.unref?.()
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    for (const entry of this.entries.values()) {
      if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer)
      entry.upgradeAbort?.abort()
      entry.upgradeAbort = undefined
      await entry.remote?.client.close().catch(() => undefined)
    }
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  onlineCount(): number {
    return [...this.entries.values()].filter(entry => entry.status === 'online').length
  }

  nodes(): MeshNode[] {
    return [...this.entries.values()].map(entry => {
      const online = entry.status === 'online'
      const transport = online ? entry.remote?.client.getStats().mode : undefined
      return {
        ...entry.node,
        online,
        ...(transport === undefined ? {} : { transport }),
      }
    })
  }

  peer(nodeId: string): PeerEntry | undefined {
    return this.entries.get(nodeId)
  }

  async refresh(): Promise<void> {
    if (this.closed) return
    if (this.refreshPromise !== undefined) return this.refreshPromise
    this.refreshPromise = this.refreshOnce().finally(() => { this.refreshPromise = undefined })
    return this.refreshPromise
  }

  private async refreshOnce(): Promise<void> {
    const devices = await this.server.listDevices()
    const seen = new Set<string>()
    for (const device of devices) {
      if (device.deviceId === this.selfHostDeviceId) continue
      const nodeId = device.nodeId ?? device.deviceId
      if (nodeId === this.selfNodeId) continue
      seen.add(nodeId)
      const existing = this.entries.get(nodeId)
      const node = nodeFromDevice(device, nodeId)
      if (existing === undefined) {
        const entry: PeerEntry = { node, status: 'offline', serverOnline: device.online }
        this.entries.set(nodeId, entry)
        // Do not open a control socket for a Host the Server already reports
        // offline: the client would only fail one RTT later and add retry load.
        if (device.online !== false) void this.connect(entry)
      } else {
        const wasOffline = existing.serverOnline === false
        existing.node = { ...existing.node, ...node, online: existing.status === 'online' }
        existing.serverOnline = device.online
        if (device.online === false) {
          // Server explicitly reports peer offline: stop retrying until it comes back.
          if (existing.retryTimer !== undefined) {
            clearTimeout(existing.retryTimer)
            existing.retryTimer = undefined
          }
          existing.nextRetryAt = undefined
          existing.retryAttempt = 0
        } else if (device.online === true && existing.status === 'offline') {
          if (wasOffline) {
            // Peer just transitioned offline -> online: probe immediately.
            existing.nextRetryAt = undefined
            existing.retryAttempt = 0
          }
          const due = existing.nextRetryAt ?? 0
          if (Date.now() >= due && existing.retryTimer === undefined) {
            void this.connect(existing)
          }
        } else if (existing.status === 'online' && existing.remote?.client !== undefined && Date.now() - (existing.lastCapProbeAt ?? 0) > CAP_PROBE_TTL_MS) {
          void this.probeCapabilities(existing, existing.remote.client)
        }
      }
    }
    for (const [nodeId, entry] of this.entries) {
      if (seen.has(nodeId)) continue
      if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer)
      entry.upgradeAbort?.abort()
      entry.upgradeAbort = undefined
      void entry.remote?.client.close().catch(() => undefined)
      this.entries.delete(nodeId)
    }
  }

  private async connect(entry: PeerEntry): Promise<void> {
    if (this.closed || entry.status === 'connecting' || entry.status === 'online') return
    entry.status = 'connecting'
    entry.error = undefined
    const progress = {
      connectionProgressRun: 0,
      connectionProgress: undefined as { runId: number; targetDeviceId: string; phase: string } | undefined,
    }
    const connection = new ClientConnection({
      get connectionProgressRun() { return progress.connectionProgressRun },
      set connectionProgressRun(value: number) { progress.connectionProgressRun = value },
      get connectionProgress() { return progress.connectionProgress as never },
      set connectionProgress(value) { progress.connectionProgress = value as never },
      requireIdentity: () => this.identity,
      server: this.server,
      config: this.runtimeConfig,
      // Real RTC factory: without it every mesh tunnel is relay-only. The
      // server URL is passed as a route target so host candidates are limited
      // to the interface that can actually reach the account server.
      rtcFactoryProvider: this.config.forceRelay
        ? async () => undefined
        : () => loadNodeRtcFactory({
            routeTargets: this.runtimeConfig.serverUrl === undefined ? [] : [this.runtimeConfig.serverUrl],
          }),
      createWebSocket: this.createWebSocket,
      logger: this.logger,
      identities: this.identities,
    })
    entry.connection = connection
    entry.upgradeAbort?.abort()
    const upgradeAbort = new AbortController()
    entry.upgradeAbort = upgradeAbort
    try {
      const remote = await connection.connect(entry.node.hostDeviceId, undefined, {
        preferRelayFirst: !this.config.forceRelay,
      })
      if (this.closed) {
        upgradeAbort.abort()
        await remote.client.close().catch(() => undefined)
        return
      }
      entry.remote = remote
      entry.gateway = new RemoteTypertGateway(remote.client)
      entry.status = 'online'
      entry.retryAttempt = 0
      entry.nextRetryAt = undefined
      const transport = remote.client.getStats().mode
      entry.node = { ...entry.node, online: true, transport }
      this.onPeerOnline?.(entry.node.nodeId)
      void this.probeCapabilities(entry, remote.client)
      remote.client.onClose(() => {
        if (entry.remote !== remote || this.closed) return
        entry.upgradeAbort?.abort()
        entry.upgradeAbort = undefined
        entry.status = 'offline'
        entry.remote = undefined
        entry.gateway = undefined
        entry.node = { ...entry.node, online: false, transport: undefined, capabilities: undefined, supportsDrop: false }
        this.scheduleReconnect(entry)
      })
      this.logger.info('mesh peer connected', { nodeId: entry.node.nodeId, deviceId: entry.node.hostDeviceId, transport })
      if (!this.config.forceRelay && transport === 'Relay') {
        void connection.connectDirectOnly(entry.node.hostDeviceId, upgradeAbort.signal).then(upgraded => {
          if (upgraded !== undefined) this.applyDirectUpgrade(entry, remote, upgraded)
        }).catch(() => undefined)
      }
    } catch (error) {
      upgradeAbort.abort()
      if (entry.upgradeAbort === upgradeAbort) entry.upgradeAbort = undefined
      entry.status = 'offline'
      entry.error = error instanceof Error ? error.message : 'connection failed'
      // Classify instead of logging a bare message: "the Server says the Host is
      // online but my tunnel failed" is a very different problem from "the Host
      // is down", and only the first one is retried on the short cadence.
      entry.errorCode = errorCodeOf(error)
      this.logger.warn('mesh peer connection failed', {
        nodeId: entry.node.nodeId,
        code: entry.errorCode ?? entry.error.slice(0, 120),
        serverReportsOnline: entry.serverOnline,
      })
      this.scheduleReconnect(entry)
    }
  }

  /** Atomically promote an online Relay peer to a newly established LAN/P2P direct channel. */
  private applyDirectUpgrade(
    entry: PeerEntry,
    previous: Awaited<ReturnType<ClientConnection['connect']>>,
    upgraded: Awaited<ReturnType<ClientConnection['connect']>>,
  ): void {
    if (this.closed || entry.status !== 'online' || entry.remote !== previous) {
      void upgraded.client.close().catch(() => undefined)
      return
    }
    const transport = upgraded.client.getStats().mode
    entry.remote = upgraded
    entry.gateway = new RemoteTypertGateway(upgraded.client)
    entry.node = { ...entry.node, transport }
    upgraded.client.onClose(() => {
      if (entry.remote !== upgraded || this.closed) return
      entry.upgradeAbort?.abort()
      entry.upgradeAbort = undefined
      entry.status = 'offline'
      entry.remote = undefined
      entry.gateway = undefined
      entry.node = { ...entry.node, online: false, transport: undefined, capabilities: undefined, supportsDrop: false }
      this.scheduleReconnect(entry)
    })
    // Allow any in-flight RPCs on the old relay tunnel a brief drain window before closing it.
    const drain = setTimeout(() => { void previous.client.close().catch(() => undefined) }, 2_000)
    drain.unref?.()
    this.logger.info('mesh peer upgraded to direct transport', {
      nodeId: entry.node.nodeId,
      deviceId: entry.node.hostDeviceId,
      transport,
    })
  }

  /** Non-blockingly re-probe capabilities for online peers whose probe is older than `minIntervalMs`. */
  refreshOnlineCapabilities(minIntervalMs = 5_000): void {
    if (this.closed) return
    const now = Date.now()
    for (const entry of this.entries.values()) {
      if (entry.status !== 'online' || entry.remote?.client === undefined) continue
      if (entry.capProbing) continue
      if (now - (entry.lastCapProbeAt ?? 0) < minIntervalMs) continue
      void this.probeCapabilities(entry, entry.remote.client)
    }
  }

  private async probeCapabilities(
    entry: PeerEntry,
    client: Awaited<ReturnType<ClientConnection['connect']>>['client'],
  ): Promise<void> {
    if (entry.capProbing) return
    entry.capProbing = true
    entry.lastCapProbeAt = Date.now()
    try {
      const value = await client.rpc<{ capabilities?: unknown }>('harness.transport.describe', {}, AbortSignal.timeout(8_000))
      if (this.closed || entry.remote?.client !== client) return
      const caps = Array.isArray(value?.capabilities)
        ? value.capabilities.filter((c): c is string => typeof c === 'string')
        : []
      entry.node = {
        ...entry.node,
        capabilities: caps,
        supportsDrop: caps.includes(DROP_RECEIVE_CAPABILITY),
      }
    } catch {
      if (this.closed || entry.remote?.client !== client) return
      entry.node = {
        ...entry.node,
        capabilities: [],
        supportsDrop: false,
      }
    } finally {
      entry.capProbing = false
    }
  }

  private scheduleReconnect(entry: PeerEntry): void {
    if (this.closed || entry.retryTimer !== undefined) return
    // Do not spin reconnect timers while the Server explicitly says the peer is offline.
    if (entry.serverOnline === false) {
      entry.nextRetryAt = undefined
      entry.retryAttempt = 0
      return
    }
    const attempt = entry.retryAttempt ?? 0
    const baseMs = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)]
    const jitter = 0.8 + Math.random() * 0.4
    const delayMs = Math.round(baseMs * jitter)
    entry.retryAttempt = attempt + 1
    entry.nextRetryAt = Date.now() + delayMs
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined
      entry.nextRetryAt = undefined
      void this.connect(entry)
    }, delayMs)
    entry.retryTimer.unref?.()
  }
}

/** Pull a protocol error code off an unknown throw without trusting its shape. */
function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : undefined
}

function nodeFromDevice(device: ServerHostDevice, nodeId: string): MeshNode {
  return {
    nodeId,
    name: device.nodeName ?? device.name,
    platform: device.platform,
    online: device.online !== false,
    ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
    hostDeviceId: device.deviceId,
    ...(device.harnessVersion === undefined ? {} : { harnessVersion: device.harnessVersion }),
    ...(device.clientVersion === undefined ? {} : { appVersion: device.clientVersion }),
  }
}