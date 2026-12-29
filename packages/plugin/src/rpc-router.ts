import {
  createRpcError,
  createRpcResponse,
  parseRemoteWorkspaceTypes,
  type RemoteMessage,
  type RemoteWorkspaceTypeDescription,
  type RpcErrorPayload,
  type RpcRequestPayload,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import type { LoopbackHost } from './loopback-host.js'
import type { RemoteFileViewerBridge } from './file-viewer-bridge.js'
import type { HarnessRemoteBridge } from './harness-remote-bridge.js'
import type { SafeLogger } from './logging.js'
import type { CodexPeerBridge } from './codex/peer-bridge.js'
import type { AcpPeerBridge } from './acp/peer-bridge.js'
import { RpcError, safeErrorCode } from './safe-error.js'
import type { WorkspaceUploadHost } from './workspace-upload.js'
import type { PluginRouteBridge } from './plugin-route-bridge.js'
import type { RemoteFsBridge } from './remote-fs-bridge.js'
import type { RemoteExecBridge } from './remote-exec-bridge.js'
import type { BackupHostBridge } from './backup-host-bridge.js'
import type { DropHostBridge } from './drop-host-bridge.js'
import { FS_METHODS, EXEC_METHOD, DIRECT_FS_CAPABILITY, DIRECT_FS_FAST_CAPABILITY, DIRECT_EXEC_CAPABILITY } from './remote-direct-contract.js'
import {
  BACKUP_BINARY_CAPABILITY, BACKUP_RPC_METHODS, BACKUP_TRANSFER_CAPABILITY,
  MEMORY_RPC_METHODS, MEMORY_SYNC_CAPABILITY, type BackupRpcMethod, type MemoryRpcMethod,
} from './memory-backup-contract.js'
import {
  DROP_BINARY_CAPABILITY, DROP_RECEIVE_CAPABILITY, DROP_RPC_METHODS, type DropRpcMethod,
} from './drop-contract.js'
import {
  REMOTE_INPUT_APPS_METHOD,
  REMOTE_INPUT_CAPABILITY,
  REMOTE_INPUT_METHODS,
  REMOTE_INPUT_ORB_AVATAR_METHOD,
  REMOTE_INPUT_SEND_METHOD,
  REMOTE_INPUT_STATUS_METHOD,
  remoteInputAppsParams,
  remoteInputOrbAvatarParams,
  remoteInputSendParams,
  remoteInputStatusParams,
  type RemoteInputHandler,
} from './remote-input-contract.js'

export { RpcError } from './safe-error.js'

const wireRequestSchema = z.object({ method: z.string().min(1), params: z.unknown() }).strict()
const emptyParamsSchema = z.object({}).strict()
const historyConfigureSchema = z.object({ compact: z.boolean() }).strict()
const apiMethods = new Set([
  'harness.transport.describe',
  'remote.history.configure',
  'harness.remote.call',
  'harness.remote.transfer.open',
  'harness.remote.transfer.chunk',
  'harness.remote.transfer.commit',
  'harness.remote.transfer.read',
  'harness.remote.transfer.close',
  'harness.remote.stream.open',
  'harness.remote.stream.close',
  'loopback.call',
  'fileviewer.call',
  'codex.app.call',
  'codex.app.respond',
  'codex.app.stream.open',
  'codex.app.stream.close',
  'codex.app.transfer.open',
  'codex.app.transfer.chunk',
  'codex.app.transfer.commit',
  'codex.app.transfer.read',
  'codex.app.transfer.close',
  'agent.acp.call',
  'agent.acp.respond',
  'agent.acp.stream.open',
  'agent.acp.stream.close',
  'agent.acp.transfer.open',
  'agent.acp.transfer.chunk',
  'agent.acp.transfer.commit',
  'agent.acp.transfer.read',
  'agent.acp.transfer.close',
  'plugin.route.call',
  'workspace.upload.open',
  'workspace.upload.chunk',
  'workspace.upload.commit',
  'workspace.upload.abort',
  ...FS_METHODS,
  EXEC_METHOD,
  ...MEMORY_RPC_METHODS,
  ...BACKUP_RPC_METHODS,
  ...DROP_RPC_METHODS,
  ...REMOTE_INPUT_METHODS,
])

export const HOST_CAPABILITIES = [
  'harness.remote.v1',
  'harness.remote.transfer.v1',
  'fileviewer.read.v1',
  'workspace.upload.v1',
  'codex.appserver.v1',
  'codex.appserver.transfer.v1',
  'agent.acp.v1',
  'agent.acp.transfer.v1',
  DIRECT_FS_CAPABILITY,
  DIRECT_FS_FAST_CAPABILITY,
  DIRECT_EXEC_CAPABILITY,
  MEMORY_SYNC_CAPABILITY,
  BACKUP_TRANSFER_CAPABILITY,
  BACKUP_BINARY_CAPABILITY,
  DROP_RECEIVE_CAPABILITY,
  DROP_BINARY_CAPABILITY,
  REMOTE_INPUT_CAPABILITY,
] as const

export class RpcRouter {
  private active = 0

  constructor(
    private readonly maxPending = 128,
    private readonly logger?: SafeLogger,
    private readonly fileViewer?: RemoteFileViewerBridge,
    private readonly harnessRemote?: HarnessRemoteBridge,
    private readonly capabilities: () => readonly string[] = () => HOST_CAPABILITIES,
    private readonly codex?: CodexPeerBridge,
    private readonly acp?: AcpPeerBridge,
    private readonly loopback?: LoopbackHost,
    private readonly workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
    private readonly pluginRoute?: PluginRouteBridge,
    private readonly workspaceUpload?: WorkspaceUploadHost,
    /** Direct FS / Exec bridges are per-connection: they carry the inbound audit sink. */
    private readonly remoteFs?: RemoteFsBridge,
    private readonly remoteExec?: RemoteExecBridge,
    private readonly backupHost?: BackupHostBridge,
    private readonly memoryRpc?: (method: MemoryRpcMethod, params: unknown) => Promise<unknown>,
    private readonly remoteInput?: () => RemoteInputHandler | undefined,
    private readonly dropHost?: DropHostBridge,
  ) {}

  async closePeerStreams(): Promise<void> {
    this.loopback?.closeAll()
    await Promise.all([
      this.harnessRemote?.closeAll(),
      this.codex?.closeAll(),
      this.acp?.closeAll(),
      this.workspaceUpload?.closeAll(),
      Promise.resolve(this.remoteFs?.closeAll()),
      Promise.resolve(this.backupHost?.closeAll()),
      Promise.resolve(this.dropHost?.closeAll()),
      Promise.resolve(this.remoteInput?.()?.releaseAll()).catch(() => undefined),
    ])
  }

  async handle(message: RemoteMessage): Promise<RemoteMessage> {
    if (message.type !== 'rpc.request') {
      return createRpcError(message.id, 'INVALID_MESSAGE', 'Only RPC requests are accepted on the Host business channel.')
    }
    const parsedPayload = wireRequestSchema.safeParse(message.payload)
    if (!parsedPayload.success) return createRpcError(message.id, 'INVALID_MESSAGE', 'The RPC request payload is invalid.')
    if (!apiMethods.has(parsedPayload.data.method)) {
      return createRpcError(message.id, 'METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
    const request = message as RemoteMessage<RpcRequestPayload>
    if (this.active >= this.maxPending) {
      return createRpcError(request.id, 'RATE_LIMITED', 'Too many Host requests are already pending.', undefined, true)
    }
    this.active += 1
    const startedAt = performance.now()
    try {
      const result = await this.invoke(request.payload.method, request.payload.params, request.binaryPayload)
      const subMethod = typeof (request.payload.params as Record<string, unknown> | undefined)?.method === 'string'
        ? String((request.payload.params as Record<string, unknown>).method)
        : undefined
      if (request.payload.method === REMOTE_INPUT_SEND_METHOD) {
        this.logger?.debug('host rpc ok', {
          method: request.payload.method,
          durationMs: Math.round(performance.now() - startedAt),
        })
      } else {
        this.logger?.info('host rpc ok', {
          method: request.payload.method,
          ...(subMethod ? { subMethod } : {}),
          durationMs: Math.round(performance.now() - startedAt),
        })
      }
      if (
        result !== null
        && typeof result === 'object'
        && !Array.isArray(result)
        && 'binaryPayload' in result
        && (result as { binaryPayload?: unknown }).binaryPayload instanceof Uint8Array
      ) {
        const { binaryPayload: responseBinary, ...jsonResult } = result as Record<string, unknown> & { binaryPayload: Uint8Array }
        return createRpcResponse(request.id, jsonResult, responseBinary)
      }
      return createRpcResponse(request.id, result)
    } catch (error: unknown) {
      const response = errorResponse(request.id, error)
      const failedEndpoint = !request.payload.method.startsWith('workspace.upload.')
        && typeof (request.payload.params as Record<string, unknown> | undefined)?.endpoint === 'string'
        ? String((request.payload.params as Record<string, unknown>).endpoint)
        : undefined
      this.logger?.warn('host rpc failed', {
        method: request.payload.method,
        ...(failedEndpoint ? { endpoint: failedEndpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
        code: response.payload.code,
        retryable: response.payload.retryable,
      })
      return response
    } finally {
      this.active -= 1
    }
  }

  private invoke(method: string, params: unknown, binaryPayload?: Uint8Array): Promise<unknown> | unknown {
    switch (method) {
      case 'harness.transport.describe': {
        emptyParamsSchema.parse(params)
        const capabilities = [...new Set([...this.capabilities(), 'remote.history.compact.v1',
          ...(this.harnessRemote === undefined ? [] : ['harness.remote.stream.transfer.v1']),
        ])]
        let workspaceTypes: RemoteWorkspaceTypeDescription[] | undefined
        if (this.workspaceTypes !== undefined) {
          try {
            workspaceTypes = parseRemoteWorkspaceTypes(this.workspaceTypes())
          } catch {
            workspaceTypes = []
          }
        }
        return {
          capabilities,
          ...(workspaceTypes === undefined ? {} : { workspaceTypes }),
        }
      }
      case 'remote.history.configure': {
        const { compact } = historyConfigureSchema.parse(params)
        for (const bridge of [this.harnessRemote, this.codex, this.acp]) {
          if (bridge !== undefined) bridge.compactHistoryEnabled = compact
        }
        return { compact }
      }
      case 'harness.remote.call': return this.requireRemoteGateway().call(params)
      case 'harness.remote.transfer.open': return this.requireRemoteGateway().openTransfer(params)
      case 'harness.remote.transfer.chunk': return this.requireRemoteGateway().appendTransfer(params)
      case 'harness.remote.transfer.commit': return this.requireRemoteGateway().commitTransfer(params)
      case 'harness.remote.transfer.read': return this.requireRemoteGateway().readTransfer(params)
      case 'harness.remote.transfer.close': return this.requireRemoteGateway().closeTransfer(params)
      case 'harness.remote.stream.open': return this.requireRemoteGateway().openStream(params)
      case 'harness.remote.stream.close': return this.requireRemoteGateway().closeStream(params)
      case 'loopback.call': {
        if (this.loopback === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Loopback preview is unavailable on this Host.')
        return this.loopback.call(params)
      }
      case 'fileviewer.call': {
        if (this.fileViewer === undefined) {
          throw new RpcError('FILE_VIEWER_UNAVAILABLE', 'The Remote Host does not have DSH File Viewer available.')
        }
        return this.fileViewer.call(params)
      }
      case 'codex.app.call': return this.requireCodex().call(params)
      case 'codex.app.respond': return this.requireCodex().respond(params)
      case 'codex.app.stream.open': return this.requireCodex().openStream(params)
      case 'codex.app.stream.close': return this.requireCodex().closeStream(params)
      case 'codex.app.transfer.open': return this.requireCodex().openTransfer(params)
      case 'codex.app.transfer.chunk': return this.requireCodex().appendTransfer(params)
      case 'codex.app.transfer.commit': return this.requireCodex().commitTransfer(params)
      case 'codex.app.transfer.read': return this.requireCodex().readTransfer(params)
      case 'codex.app.transfer.close': return this.requireCodex().closeTransfer(params)
      case 'agent.acp.call': return this.requireAcp().call(params)
      case 'agent.acp.respond': return this.requireAcp().respond(params)
      case 'agent.acp.stream.open': return this.requireAcp().openStream(params)
      case 'agent.acp.stream.close': return this.requireAcp().closeStream(params)
      case 'agent.acp.transfer.open': return this.requireAcp().openTransfer(params)
      case 'agent.acp.transfer.chunk': return this.requireAcp().appendTransfer(params)
      case 'agent.acp.transfer.commit': return this.requireAcp().commitTransfer(params)
      case 'agent.acp.transfer.read': return this.requireAcp().readTransfer(params)
      case 'agent.acp.transfer.close': return this.requireAcp().closeTransfer(params)
      case 'workspace.upload.open':
      case 'workspace.upload.chunk':
      case 'workspace.upload.commit':
      case 'workspace.upload.abort': {
        if (!this.workspaceUpload) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace upload is unavailable on this Host.')
        return this.workspaceUpload.call(method, params)
      }
      case 'plugin.route.call': return this.requirePluginRoute().call(params)
      case 'mesh.fs.roots':
      case 'mesh.fs.list':
      case 'mesh.fs.stat':
      case 'mesh.fs.search':
      case 'mesh.fs.readText':
      case 'mesh.fs.readChunk':
      case 'mesh.fs.writeOpen':
      case 'mesh.fs.writeChunk':
      case 'mesh.fs.writeCommit':
      case 'mesh.fs.writeAbort':
      case 'mesh.fs.mkdir':
      case 'mesh.fs.move':
      case 'mesh.fs.delete': {
        return binaryPayload !== undefined
          ? this.requireRemoteFs().call(method as Parameters<RemoteFsBridge['call']>[0], params, binaryPayload)
          : this.requireRemoteFs().call(method as Parameters<RemoteFsBridge['call']>[0], params)
      }
      case 'mesh.exec.run': return this.requireRemoteExec().run(params)
      case 'mesh.memory.watermarks':
      case 'mesh.memory.pull':
      case 'mesh.memory.push':
      case 'mesh.memory.keyExchange': {
        if (this.memoryRpc === undefined) {
          throw new RpcError('FEATURE_NOT_SUPPORTED', 'Super memory sync is unavailable on this Host.')
        }
        return this.memoryRpc(method as MemoryRpcMethod, params)
      }
      case 'mesh.backup.probe':
      case 'mesh.backup.chunk':
      case 'mesh.backup.commit':
      case 'mesh.backup.abort':
      case 'mesh.backup.delete':
      case 'mesh.backup.stats': {
        if (this.backupHost === undefined) {
          throw new RpcError('FEATURE_NOT_SUPPORTED', 'Backup receiver is unavailable on this Host.')
        }
        return this.backupHost.call(method as BackupRpcMethod, params, binaryPayload)
      }
      case 'mesh.drop.batchOpen':
      case 'mesh.drop.fileOpen':
      case 'mesh.drop.chunk':
      case 'mesh.drop.fileCommit':
      case 'mesh.drop.batchCommit':
      case 'mesh.drop.abort':
      case 'mesh.drop.notifyReceived': {
        if (this.dropHost === undefined) {
          throw new RpcError('FEATURE_NOT_SUPPORTED', 'Drop receiver is unavailable on this Host.')
        }
        return this.dropHost.call(method as DropRpcMethod, params, binaryPayload)
      }
      case REMOTE_INPUT_STATUS_METHOD: {
        remoteInputStatusParams.parse(params ?? {})
        const handler = this.remoteInput?.()
        if (handler === undefined) {
          return {
            supported: false,
            platform: process.platform,
            accessibilityGranted: false,
            reason: 'unavailable',
          }
        }
        return handler.status()
      }
      case REMOTE_INPUT_SEND_METHOD: {
        return this.invokeRemoteInputSend(params)
      }
      case REMOTE_INPUT_APPS_METHOD: {
        return this.invokeRemoteInputApps(params)
      }
      case REMOTE_INPUT_ORB_AVATAR_METHOD: {
        return this.invokeRemoteInputOrbAvatar(params)
      }
      default: throw new RpcError('METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
  }

  private async invokeRemoteInputSend(params: unknown): Promise<unknown> {
    const parsed = remoteInputSendParams.parse(params)
    const handler = this.remoteInput?.()
    if (handler === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Remote input is unavailable on this Host.')
    }
    try {
      return await handler.apply(parsed.events)
    } catch (error: unknown) {
      if (error instanceof RpcError) throw error
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      const message = error instanceof Error ? error.message : 'Remote input failed.'
      if (code === 'PERMISSION_DENIED' || code === 'FEATURE_NOT_SUPPORTED' || code === 'INVALID_MESSAGE') {
        throw new RpcError(code, message)
      }
      throw error
    }
  }

  private async invokeRemoteInputApps(params: unknown): Promise<unknown> {
    const parsed = remoteInputAppsParams.parse(params ?? {})
    const handler = this.remoteInput?.()
    if (handler === undefined || typeof handler.listApps !== 'function') {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Remote app discovery is unavailable on this Host.')
    }
    try {
      return await handler.listApps(parsed)
    } catch (error: unknown) {
      if (error instanceof RpcError) throw error
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      const message = error instanceof Error ? error.message : 'Remote app discovery failed.'
      if (code === 'PERMISSION_DENIED' || code === 'FEATURE_NOT_SUPPORTED' || code === 'INVALID_MESSAGE') {
        throw new RpcError(code, message)
      }
      throw error
    }
  }

  private async invokeRemoteInputOrbAvatar(params: unknown): Promise<unknown> {
    remoteInputOrbAvatarParams.parse(params ?? {})
    const handler = this.remoteInput?.()
    if (handler === undefined || typeof handler.orbAvatar !== 'function') {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Remote orb avatar is unavailable on this Host.')
    }
    try {
      const result = await handler.orbAvatar()
      if (result === null || result === undefined) {
        return { version: '', mime: '', dataBase64: '' }
      }
      return result
    } catch (error: unknown) {
      if (error instanceof RpcError) throw error
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      const message = error instanceof Error ? error.message : 'Remote orb avatar failed.'
      if (code === 'PERMISSION_DENIED' || code === 'FEATURE_NOT_SUPPORTED' || code === 'INVALID_MESSAGE') {
        throw new RpcError(code, message)
      }
      throw error
    }
  }

  private requireRemoteGateway(): HarnessRemoteBridge {
    if (this.harnessRemote === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Harness version does not provide the Remote Gateway transport.')
    }
    return this.harnessRemote
  }

  private requireCodex(): CodexPeerBridge {
    if (this.codex === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Codex Remote is disabled or unavailable on this Host.')
    }
    return this.codex
  }

  private requireAcp(): AcpPeerBridge {
    if (this.acp === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Agent ACP is disabled or unavailable on this Host.')
    }
    return this.acp
  }

  private requirePluginRoute(): PluginRouteBridge {
    if (this.pluginRoute === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Host cannot forward local plugin routes.')
    }
    return this.pluginRoute
  }

  private requireRemoteFs(): RemoteFsBridge {
    if (this.remoteFs === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Direct filesystem access is unavailable on this Host.')
    }
    return this.remoteFs
  }

  private requireRemoteExec(): RemoteExecBridge {
    if (this.remoteExec === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Direct command execution is unavailable on this Host.')
    }
    return this.remoteExec
  }
}

function errorResponse(requestId: string, error: unknown): RemoteMessage<RpcErrorPayload> {
  const code = safeErrorCode(error)
  if (error instanceof RpcError) return createRpcError(requestId, code, error.message, error.details, error.retryable)
  return createRpcError(
    requestId,
    code,
    code === 'INVALID_MESSAGE' ? 'The RPC parameters are invalid.' : 'The Host could not complete the request.',
  )
}
