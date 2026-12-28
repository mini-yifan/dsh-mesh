/**
 * Host-side Orb Drop receiver (`mesh.drop.*`).
 *
 * - Writes into the user's configured `receiveDir`, preserving relative folder structure.
 * - Never overwrites existing files/folders (allocates `name (1).ext` / `folder (1)`).
 * - Stages every file in a `.part` temp file, validates per-chunk & whole-file SHA-256,
 *   then atomically renames into place.
 * - Checks Android shared storage permission (`assertAndroidStorage`) before touching disk.
 * - Emits one inbound audit record per batch and fires `onBatchReceived` for OS notification.
 * - Never writes into Super Memory.
 */
import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { sha256File, sha256Hex, smartDecompress } from './backup-delta.js'
import {
  DROP_DIRECT_MAX_BYTES,
  DROP_RELAY_MAX_BYTES,
  dropMethodSchemas,
  type DropBatchCommitResult,
  type DropBatchOpenResult,
  type DropFileCommitResult,
  type DropFileOpenResult,
  type DropReceivedEvent,
  type DropRpcMethod,
} from './drop-contract.js'
import { RemoteFsGuard, assertAndroidStorage } from './remote-fs-guard.js'
import { RpcError } from './safe-error.js'

const TRANSFER_TTL_MS = 10 * 60_000
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export interface InboundDropAudit {
  purpose: string
  action: string
  targetSummary: string
  bytes?: number
  outcome: 'ok' | 'rejected' | 'permission_denied' | 'error'
  errorCode?: string
  durationMs: number
}

export interface DropHostBridgeOptions {
  stateDir: string
  platform: string
  receiveDir: () => string
  enabled?: () => boolean
  transportMode?: () => string | undefined
  audit?: (entry: InboundDropAudit) => void
  onBatchReceived?: (event: Omit<DropReceivedEvent, 'seq'>) => void
}

interface DropBatchState {
  batchId: string
  senderNodeId: string
  senderDeviceName: string
  receiveDir: string
  topNameMap: Record<string, string>
  createdDirs: string[]
  startedAt: number
  updatedAt: number
}

interface DropTransferState {
  transferId: string
  batchId: string
  targetPath: string
  partPath: string
  totalBytes: number
  expectedSha256: string
  handle: number
  createdAt: number
  updatedAt: number
}

function safeSegment(raw: string, fallback = 'file'): string {
  const leaf = raw.replaceAll('\\', '/').split('/').at(-1) ?? raw
  const cleaned = leaf
    .replace(/[/\\\x00-\x1f\x7f<>:"|?*]/gu, '_')
    .replace(/[. ]+$/gu, '')
    .trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? fallback : cleaned.slice(0, 180)
}

function splitRelativeSegments(raw: string): string[] {
  const normalized = raw.replaceAll('\\', '/')
  const parts = normalized.split('/')
  const result: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') throw new RpcError('INVALID_MESSAGE', 'Path traversal is not allowed in drop paths.')
    result.push(safeSegment(part, 'item'))
  }
  return result
}

function suffixedName(name: string, index: number, isDir: boolean): string {
  if (index === 0) return name
  if (isDir) return `${name} (${index})`
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)} (${index})${name.slice(dot)}` : `${name} (${index})`
}

function mapFsError(error: unknown, fallbackMessage: string): RpcError {
  if (error instanceof RpcError) return error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOSPC') {
    return new RpcError('DISK_FULL', '目标设备存储空间不足')
  }
  if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') {
    return new RpcError('RECEIVE_DIR_NOT_WRITABLE', '目标设备接收目录不可写')
  }
  const message = error instanceof Error ? error.message : fallbackMessage
  return new RpcError('IO_ERROR', message)
}

export class DropHostBridge {
  private readonly guard: RemoteFsGuard
  private readonly batches = new Map<string, DropBatchState>()
  private readonly transfers = new Map<string, DropTransferState>()
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  constructor(private readonly options: DropHostBridgeOptions) {
    this.guard = new RemoteFsGuard({ stateDir: options.stateDir })
    this.cleanupTimer = setInterval(() => this.sweepExpired(), 60_000)
    this.cleanupTimer.unref?.()
  }

  closeAll(): void {
    clearInterval(this.cleanupTimer)
    for (const transfer of this.transfers.values()) {
      this.cleanupTransfer(transfer)
    }
    this.transfers.clear()
    this.batches.clear()
  }

  private cleanupTransfer(transfer: DropTransferState): void {
    try { closeSync(transfer.handle) } catch { /* already closed */ }
    try { rmSync(transfer.partPath, { force: true }) } catch { /* best effort */ }
  }

  private sweepExpired(): void {
    const cutoff = Date.now() - TRANSFER_TTL_MS
    for (const [id, transfer] of this.transfers) {
      if (transfer.updatedAt < cutoff) {
        this.cleanupTransfer(transfer)
        this.transfers.delete(id)
      }
    }
    for (const [batchId, batch] of this.batches) {
      if (batch.updatedAt < cutoff) {
        this.batches.delete(batchId)
      }
    }
  }

  private resolveSafeReceiveDir(): string {
    const raw = this.options.receiveDir().trim()
    if (raw === '') {
      throw new RpcError('RECEIVE_DIR_NOT_WRITABLE', '目标设备接收目录不可写')
    }
    assertAndroidStorage(raw, this.options.platform)
    return this.guard.resolve(raw)
  }

  private assertInside(rootDir: string, candidate: string): string {
    const absRoot = resolve(rootDir)
    const absCandidate = resolve(candidate)
    const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`
    if (absCandidate === absRoot || !absCandidate.startsWith(prefix)) {
      throw new RpcError('INVALID_MESSAGE', 'Drop target escapes the configured receive directory.')
    }
    return absCandidate
  }

  private allocateTopName(receiveDir: string, rawName: string, isDir: boolean, reserved: Set<string>): string {
    const base = safeSegment(rawName, isDir ? 'folder' : 'file')
    for (let i = 0; i < 10_000; i += 1) {
      const candidate = suffixedName(base, i, isDir)
      const lower = candidate.toLowerCase()
      if (reserved.has(lower)) continue
      const full = join(receiveDir, candidate)
      if (!existsSync(full)) {
        reserved.add(lower)
        return candidate
      }
    }
    throw new RpcError('IO_ERROR', 'Too many conflicting file names in receive directory.')
  }

  private maxAllowedBytes(): number {
    const mode = this.options.transportMode?.()
    return mode === 'LAN' || mode === 'P2P' ? DROP_DIRECT_MAX_BYTES : DROP_RELAY_MAX_BYTES
  }

  private ensureDir(dir: string): void {
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      throw mapFsError(error, '目标设备接收目录不可写')
    }
  }

  async call(method: DropRpcMethod, rawParams: unknown, binaryPayload?: Uint8Array): Promise<unknown> {
    const schema = dropMethodSchemas[method]
    let params: Record<string, unknown>
    try {
      params = schema.parse(rawParams) as Record<string, unknown>
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', 'The mesh.drop request is invalid.')
      }
      throw error
    }
    switch (method) {
      case 'mesh.drop.batchOpen':
        return this.batchOpen(params)
      case 'mesh.drop.fileOpen':
        return this.fileOpen(params)
      case 'mesh.drop.chunk':
        return this.chunk(params, binaryPayload)
      case 'mesh.drop.fileCommit':
        return this.fileCommit(params)
      case 'mesh.drop.batchCommit':
        return this.batchCommit(params)
      case 'mesh.drop.abort':
        return this.abort(params)
      case 'mesh.drop.notifyReceived':
        return this.notifyReceived(params)
    }
  }

  private batchOpen(params: Record<string, unknown>): DropBatchOpenResult {
    this.sweepExpired()
    const startedAt = performance.now()
    const batchId = String(params.batchId)
    const senderNodeId = String(params.senderNodeId)
    const senderDeviceName = String(params.senderDeviceName)
    const items = params.items as Array<{ kind: 'file' | 'dir'; topName: string; relativePath?: string; size?: number }>
    const emptyDirs = (params.emptyDirs as string[] | undefined) ?? []

    if (this.options.enabled?.() === false) {
      this.options.audit?.({
        purpose: `隔空快传接收（来自 ${senderDeviceName}）`,
        action: 'drop',
        targetSummary: `batchOpen(${items.length} items)`,
        outcome: 'rejected',
        errorCode: 'DROP_DISABLED',
        durationMs: Math.round(performance.now() - startedAt),
      })
      throw new RpcError('DROP_DISABLED', '目标设备未开启文件互传')
    }

    let receiveDir: string
    try {
      receiveDir = this.resolveSafeReceiveDir()
      this.ensureDir(receiveDir)
    } catch (error) {
      const rpcErr = mapFsError(error, '目标设备接收目录不可写')
      this.options.audit?.({
        purpose: `隔空快传接收（来自 ${senderDeviceName}）`,
        action: 'drop',
        targetSummary: `batchOpen(${items.length} items)`,
        outcome: rpcErr.code === 'ANDROID_STORAGE_PERMISSION_DENIED' || rpcErr.code === 'ANDROID_STORAGE_RESTART_REQUIRED'
          ? 'permission_denied' : 'error',
        errorCode: rpcErr.code,
        durationMs: Math.round(performance.now() - startedAt),
      })
      throw rpcErr
    }

    const reserved = new Set<string>()
    const topNameMap: Record<string, string> = {}
    for (const item of items) {
      if (Object.prototype.hasOwnProperty.call(topNameMap, item.topName)) continue
      topNameMap[item.topName] = this.allocateTopName(receiveDir, item.topName, item.kind === 'dir', reserved)
    }

    const createdDirs: string[] = []
    for (const relDir of emptyDirs) {
      const parts = splitRelativeSegments(relDir)
      if (parts.length === 0) continue
      const mappedTop = topNameMap[parts[0]!] ?? this.allocateTopName(receiveDir, parts[0]!, true, reserved)
      topNameMap[parts[0]!] = mappedTop
      const targetDir = this.assertInside(receiveDir, join(receiveDir, mappedTop, ...parts.slice(1)))
      this.ensureDir(targetDir)
      createdDirs.push(targetDir)
    }

    this.batches.set(batchId, {
      batchId,
      senderNodeId,
      senderDeviceName,
      receiveDir,
      topNameMap,
      createdDirs,
      startedAt,
      updatedAt: Date.now(),
    })

    return { batchId, receiveDir, topNameMap, createdDirs }
  }

  private fileOpen(params: Record<string, unknown>): DropFileOpenResult {
    const batchId = String(params.batchId)
    const relativePath = String(params.relativePath)
    const totalBytes = Number(params.totalBytes)
    const expectedSha256 = String(params.sha256)
    const chunkSize = Number(params.chunkSize)

    const receiveDir = this.resolveSafeReceiveDir()
    const batch = this.batches.get(batchId)
    if (!batch) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Drop batch not found or expired.')
    }
    batch.updatedAt = Date.now()

    const mode = this.options.transportMode?.()
    const limit = this.maxAllowedBytes()
    if (totalBytes > limit) {
      const label = mode === 'LAN' || mode === 'P2P' ? '直连通道' : 'Relay 中转通道'
      const limitMb = Math.round(limit / (1024 * 1024))
      throw new RpcError('FILE_TOO_LARGE', `文件超出当前${label}单文件上限（${limitMb} MB）`)
    }

    const parts = splitRelativeSegments(relativePath)
    if (parts.length === 0) {
      throw new RpcError('INVALID_MESSAGE', 'Drop file relativePath is empty.')
    }
    const rawTop = parts[0]!
    const mappedTop = batch.topNameMap[rawTop] ?? safeSegment(rawTop, 'file')
    batch.topNameMap[rawTop] = mappedTop
    const targetPath = this.assertInside(receiveDir, join(receiveDir, mappedTop, ...parts.slice(1)))
    this.ensureDir(dirname(targetPath))

    const transferId = randomUUID()
    const partPath = `${targetPath}.${transferId.slice(0, 8)}.part`
    let handle: number
    try {
      handle = openSync(partPath, 'w+', 0o600)
    } catch (error) {
      throw mapFsError(error, '目标设备接收目录不可写')
    }

    this.transfers.set(transferId, {
      transferId,
      batchId,
      targetPath,
      partPath,
      totalBytes,
      expectedSha256,
      handle,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    return { transferId, targetPath, chunkSize }
  }

  private chunk(params: Record<string, unknown>, binaryPayload?: Uint8Array): { ok: true; index: number } {
    const transferId = String(params.transferId)
    const index = Number(params.index)
    const offset = Number(params.offset)
    const compressed = params.compressed === true
    const rawLength = Number(params.rawLength)
    const expectedSha = String(params.sha256)

    const transfer = this.transfers.get(transferId)
    if (!transfer) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Drop transfer not found or expired.')
    }
    transfer.updatedAt = Date.now()

    let wireBytes: Buffer
    if (binaryPayload !== undefined) {
      wireBytes = Buffer.from(binaryPayload.buffer, binaryPayload.byteOffset, binaryPayload.byteLength)
    } else if (typeof params.dataBase64 === 'string') {
      wireBytes = Buffer.from(params.dataBase64, 'base64')
    } else {
      throw new RpcError('INVALID_MESSAGE', 'Missing drop chunk payload.')
    }

    let raw: Buffer
    try {
      raw = smartDecompress(wireBytes, compressed)
    } catch {
      throw new RpcError('INVALID_MESSAGE', 'Failed to decompress drop chunk.')
    }
    if (raw.byteLength !== rawLength) {
      throw new RpcError('CHECKSUM_MISMATCH', 'Drop chunk length mismatch.')
    }
    if (sha256Hex(raw) !== expectedSha) {
      throw new RpcError('CHECKSUM_MISMATCH', 'Drop chunk SHA-256 mismatch.')
    }
    if (offset + raw.byteLength > transfer.totalBytes) {
      throw new RpcError('INVALID_MESSAGE', 'Drop chunk exceeds declared file size.')
    }

    try {
      let written = 0
      while (written < raw.byteLength) {
        const n = writeSync(transfer.handle, raw, written, raw.byteLength - written, offset + written)
        if (n <= 0) throw new Error('short write')
        written += n
      }
    } catch (error) {
      throw mapFsError(error, '写入临时文件失败')
    }

    return { ok: true, index }
  }

  private fileCommit(params: Record<string, unknown>): DropFileCommitResult {
    const transferId = String(params.transferId)
    const expectedSha256 = String(params.expectedSha256)
    const totalBytes = Number(params.totalBytes)

    const transfer = this.transfers.get(transferId)
    if (!transfer) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Drop transfer not found or expired.')
    }
    this.transfers.delete(transferId)

    try {
      closeSync(transfer.handle)
    } catch { /* already closed */ }

    try {
      const check = sha256File(transfer.partPath)
      const actualSha = check.bytes === 0 ? EMPTY_SHA256 : check.sha256
      if (check.bytes !== totalBytes || actualSha !== expectedSha256) {
        try { rmSync(transfer.partPath, { force: true }) } catch { /* ignore */ }
        throw new RpcError('CHECKSUM_MISMATCH', '文件完整性校验失败，已清理临时文件')
      }

      let finalPath = transfer.targetPath
      if (existsSync(finalPath)) {
        const parent = dirname(finalPath)
        const base = safeSegment(finalPath, 'file')
        let allocated: string | undefined
        for (let i = 1; i < 10_000; i += 1) {
          const candidate = join(parent, suffixedName(base, i, false))
          if (!existsSync(candidate)) {
            allocated = candidate
            break
          }
        }
        if (!allocated) throw new RpcError('IO_ERROR', 'Too many conflicting file names.')
        finalPath = allocated
      }

      renameSync(transfer.partPath, finalPath)
      return { savedPath: finalPath, bytes: check.bytes, sha256: check.sha256 }
    } catch (error) {
      try { rmSync(transfer.partPath, { force: true }) } catch { /* ignore */ }
      throw mapFsError(error, '发布快传文件失败')
    }
  }

  private batchCommit(params: Record<string, unknown>): DropBatchCommitResult {
    const batchId = String(params.batchId)
    const savedPaths = params.savedPaths as string[]
    const totalBytes = Number(params.totalBytes)
    const itemCount = Number(params.itemCount)
    const label = String(params.label)

    const batch = this.batches.get(batchId)
    if (!batch) {
      throw new RpcError('TRANSFER_NOT_FOUND', 'Drop batch not found or expired.')
    }
    this.batches.delete(batchId)

    const eventId = randomUUID()
    const durationMs = Math.max(0, Math.round(performance.now() - batch.startedAt))
    this.options.audit?.({
      purpose: `隔空快传接收（来自 ${batch.senderDeviceName}）`,
      action: 'drop',
      targetSummary: `${label} -> ${batch.receiveDir}`,
      bytes: totalBytes,
      outcome: 'ok',
      durationMs,
    })

    this.options.onBatchReceived?.({
      eventId,
      batchId,
      senderNodeId: batch.senderNodeId,
      senderDeviceName: batch.senderDeviceName,
      receiveDir: batch.receiveDir,
      savedPaths,
      itemCount,
      totalBytes,
      label,
      receivedAt: Date.now(),
    })

    return { ok: true, eventId, receiveDir: batch.receiveDir }
  }

  private notifyReceived(params: Record<string, unknown>): DropBatchCommitResult {
    const senderNodeId = String(params.senderNodeId)
    const senderDeviceName = String(params.senderDeviceName)
    const savedPathsRaw = params.savedPaths as string[]
    const totalBytes = Number(params.totalBytes)
    const itemCount = Number(params.itemCount)
    const label = String(params.label)
    const receiveDir = this.resolveSafeReceiveDir()
    const safeSavedPaths = savedPathsRaw
      .map(p => this.guard.resolve(p))
      .filter(p => {
        try {
          this.assertInside(receiveDir, p)
          return true
        } catch {
          return false
        }
      })
    const eventId = randomUUID()
    this.options.onBatchReceived?.({
      eventId,
      batchId: `agent-${eventId}`,
      senderNodeId,
      senderDeviceName,
      receiveDir,
      savedPaths: safeSavedPaths.length > 0 ? safeSavedPaths : [receiveDir],
      itemCount,
      totalBytes,
      label,
      receivedAt: Date.now(),
    })
    return { ok: true, eventId, receiveDir }
  }

  private abort(params: Record<string, unknown>): { ok: true; cleaned: number } {
    const transferId = typeof params.transferId === 'string' ? params.transferId : undefined
    const batchId = typeof params.batchId === 'string' ? params.batchId : undefined
    let cleaned = 0

    if (transferId !== undefined) {
      const transfer = this.transfers.get(transferId)
      if (transfer) {
        this.cleanupTransfer(transfer)
        this.transfers.delete(transferId)
        cleaned += 1
      }
    }
    if (batchId !== undefined) {
      for (const [id, transfer] of this.transfers) {
        if (transfer.batchId === batchId) {
          this.cleanupTransfer(transfer)
          this.transfers.delete(id)
          cleaned += 1
        }
      }
      this.batches.delete(batchId)
    }

    return { ok: true, cleaned }
  }
}
