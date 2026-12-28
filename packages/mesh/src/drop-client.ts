/**
 * High-speed deterministic Orb Drop sender & path inspector.
 *
 * - Prefers LAN/P2P direct channels (`512 KiB` chunks); degrades cleanly to Relay (`256 KiB`).
 * - Concurrency window strictly capped at 4 (zero head-of-line blocking for chat/control).
 * - Uses raw `"DSHB"` binary payloads when the peer advertises `mesh.drop.binary.v1`.
 * - Enforces `RemoteFsGuard` credential blacklists & symlink loop protection.
 * - Filters office lock files and OS junk (`~$*`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.tmp`, `*.part`).
 * - 0 LLM tokens, never writes to Super Memory; emits one outbound audit row per batch.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { RemoteClientCore } from '@dsh-remote/client-core'
import {
  DROP_BINARY_CAPABILITY,
  RemoteFsGuard,
  readFileSlice,
  sha256File,
  sha256Hex,
  smartCompress,
  type DropBatchCommitResult,
  type DropBatchOpenResult,
  type DropFileCommitResult,
  type DropFileOpenResult,
} from 'ds-harness-remote/internal'

const MAX_WINDOW = 4
const DIRECT_CHUNK_BYTES = 512 * 1024
const RELAY_CHUNK_BYTES = 256 * 1024
const MAX_RETRIES = 2
const DROP_CONFIRM_FILES = 200
const DROP_CONFIRM_BYTES = 500 * 1024 * 1024
const BACKUP_CONFIRM_FILES = 50
const BACKUP_CONFIRM_BYTES = 200 * 1024 * 1024

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

function shouldIgnoreDropName(name: string): boolean {
  return IGNORED_NAMES.has(name) || name.startsWith('~$') || name.endsWith('.tmp') || name.endsWith('.part')
}

function isImageName(name: string): boolean {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && IMAGE_EXTS.has(lower.slice(dot))
}

export interface DropInspectedItem {
  path: string
  name: string
  kind: 'file' | 'dir'
  bytes: number
  fileCount: number
  isImage: boolean
  emptyDir: boolean
}

export interface DropInspectResult {
  items: DropInspectedItem[]
  blocked: Array<{ path: string; reason: string }>
  duplicates: string[]
  totalFiles: number
  totalBytes: number
  emptyDirCount: number
  needsConfirmDrop: boolean
  needsConfirmBackup: boolean
}

interface DropScanPlan {
  inspect: DropInspectResult
  files: Array<{ absPath: string; topName: string; relativePath: string; bytes: number }>
  emptyDirs: string[]
  batchItems: Array<{ kind: 'file' | 'dir'; topName: string; relativePath?: string; size?: number }>
}

function normalizePathKey(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

export function scanDropPaths(rawPaths: readonly string[], stateDir: string): DropScanPlan {
  const guard = new RemoteFsGuard({ stateDir })
  const seenKeys = new Set<string>()
  const items: DropInspectedItem[] = []
  const blocked: Array<{ path: string; reason: string }> = []
  const duplicates: string[] = []
  const files: DropScanPlan['files'] = []
  const emptyDirs: string[] = []
  const batchItems: DropScanPlan['batchItems'] = []

  let totalFiles = 0
  let totalBytes = 0
  let emptyDirCount = 0

  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const abs = resolve(raw)
    if (!guard.allows(abs)) {
      blocked.push({ path: abs, reason: 'SENSITIVE_PATH_DENIED' })
      continue
    }
    if (!existsSync(abs)) {
      blocked.push({ path: abs, reason: 'FILE_NOT_FOUND' })
      continue
    }
    const key = normalizePathKey(abs)
    if (seenKeys.has(key)) {
      duplicates.push(abs)
      continue
    }
    seenKeys.add(key)

    let st
    try {
      st = statSync(abs)
    } catch {
      blocked.push({ path: abs, reason: 'UNREADABLE' })
      continue
    }

    const name = basename(abs)
    if (st.isFile()) {
      const item: DropInspectedItem = {
        path: abs,
        name,
        kind: 'file',
        bytes: st.size,
        fileCount: 1,
        isImage: isImageName(name),
        emptyDir: false,
      }
      items.push(item)
      batchItems.push({ kind: 'file', topName: name, relativePath: name, size: st.size })
      files.push({ absPath: abs, topName: name, relativePath: name, bytes: st.size })
      totalFiles += 1
      totalBytes += st.size
      continue
    }

    if (st.isDirectory()) {
      const visitedRealDirs = new Set<string>()
      let dirFiles = 0
      let dirBytes = 0
      const relRoot = name
      batchItems.push({ kind: 'dir', topName: name })

      const walk = (realDir: string, currentDir: string, relPrefix: string) => {
        if (visitedRealDirs.has(realDir)) return
        visitedRealDirs.add(realDir)
        let entries: string[]
        try {
          entries = readdirSync(currentDir)
        } catch {
          return
        }
        let childKept = 0
        for (const entryName of entries) {
          if (shouldIgnoreDropName(entryName)) continue
          const childAbs = join(currentDir, entryName)
          if (!guard.allows(childAbs)) {
            blocked.push({ path: childAbs, reason: 'SENSITIVE_PATH_DENIED' })
            continue
          }
          let childReal: string
          try {
            childReal = realpathSync(childAbs)
          } catch {
            continue
          }
          let childStat
          try {
            childStat = statSync(childReal)
          } catch {
            continue
          }
          const childRel = `${relPrefix}/${entryName}`
          if (childStat.isDirectory()) {
            childKept += 1
            walk(childReal, childReal, childRel)
          } else if (childStat.isFile()) {
            childKept += 1
            dirFiles += 1
            dirBytes += childStat.size
            files.push({ absPath: childReal, topName: name, relativePath: childRel, bytes: childStat.size })
          }
        }
        if (childKept === 0) {
          emptyDirs.push(relPrefix)
        }
      }

      const rootReal = normalizePathKey(abs)
      walk(rootReal, rootReal, relRoot)

      const isEmpty = dirFiles === 0
      if (isEmpty) {
        emptyDirCount += 1
        if (!emptyDirs.includes(relRoot)) emptyDirs.push(relRoot)
      }
      items.push({
        path: abs,
        name,
        kind: 'dir',
        bytes: dirBytes,
        fileCount: dirFiles,
        isImage: false,
        emptyDir: isEmpty,
      })
      totalFiles += dirFiles
      totalBytes += dirBytes
    }
  }

  return {
    inspect: {
      items,
      blocked,
      duplicates,
      totalFiles,
      totalBytes,
      emptyDirCount,
      needsConfirmDrop: totalFiles > DROP_CONFIRM_FILES || totalBytes > DROP_CONFIRM_BYTES,
      needsConfirmBackup: totalFiles > BACKUP_CONFIRM_FILES || totalBytes > BACKUP_CONFIRM_BYTES,
    },
    files,
    emptyDirs,
    batchItems,
  }
}

export function inspectDropPaths(rawPaths: readonly string[], stateDir: string): DropInspectResult {
  return scanDropPaths(rawPaths, stateDir).inspect
}

export interface DropPeerTarget {
  nodeId: string
  deviceName: string
  client: Pick<RemoteClientCore, 'rpc'> & Partial<Pick<RemoteClientCore, 'getStats'>>
  capabilities?: readonly string[]
}

export interface DropJobRecord {
  jobId: string
  batchId: string
  targetNodeId: string
  targetDeviceName: string
  status: 'preparing' | 'sending' | 'done' | 'failed' | 'cancelled'
  percent: number
  bytesSent: number
  totalBytes: number
  filesSent: number
  totalFiles: number
  label: string
  transportMode?: string
  speedBps: number
  receiveDir?: string
  error?: string
  errorCode?: string
  startedAt: number
  updatedAt: number
}

export interface DropStartResult {
  needsConfirmation?: boolean
  fileCount?: number
  totalBytes?: number
  previewNames?: string[]
  blocked?: Array<{ path: string; reason: string }>
  job?: DropJobRecord
}

function extractErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '')
    if (code) return code
  }
  const message = error instanceof Error ? error.message : String(error)
  for (const known of [
    'ANDROID_STORAGE_PERMISSION_DENIED',
    'ANDROID_STORAGE_RESTART_REQUIRED',
    'DISK_FULL',
    'RECEIVE_DIR_NOT_WRITABLE',
    'FILE_TOO_LARGE',
    'SENSITIVE_PATH_DENIED',
    'CHECKSUM_MISMATCH',
    'PEER_OFFLINE',
  ]) {
    if (message.includes(known)) return known
  }
  return 'DROP_FAILED'
}

function formatDropErrorMessage(code: string, rawMessage: string): string {
  switch (code) {
    case 'ANDROID_STORAGE_PERMISSION_DENIED':
      return '手机端未开启「所有文件访问权限」，请在手机系统设置中开启后重试'
    case 'ANDROID_STORAGE_RESTART_REQUIRED':
      return '手机端已开启存储权限，但引擎尚未挂载共享存储，请重启手机端引擎后重试'
    case 'DISK_FULL':
      return '目标设备存储空间不足'
    case 'RECEIVE_DIR_NOT_WRITABLE':
      return '目标设备接收目录不可写'
    case 'SENSITIVE_PATH_DENIED':
      return '受保护的凭据路径不允许外传'
    case 'FILE_TOO_LARGE':
      return rawMessage || '文件超出当前链路单文件上限'
    case 'PEER_OFFLINE':
      return '对方已离线'
    case 'CONNECTION_CLOSED':
    case 'NETWORK_ERROR':
      return '连接中断'
    default:
      return rawMessage || '快传失败'
  }
}

function batchLabel(items: readonly DropInspectedItem[]): string {
  if (items.length === 1) return items[0]!.name
  return `${items.length} 个项目（${items[0]!.name} 等）`
}

export class DropClient {
  private readonly jobs = new Map<string, DropJobRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly activeTargets = new Map<string, DropPeerTarget>()

  constructor(
    private readonly stateDir: string,
    private readonly selfNodeId: () => string,
    private readonly selfDeviceName: () => string,
    private readonly onAudit?: (entry: {
      peerNodeId: string
      peerDeviceName: string
      purpose: string
      targetSummary: string
      bytes: number
      outcome: 'ok' | 'error'
      errorCode?: string
      durationMs: number
    }) => void,
    private readonly onJobChange?: (job: DropJobRecord) => void,
  ) {}

  listJobs(): DropJobRecord[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 30)
      .map(j => ({ ...j }))
  }

  getJob(jobId: string): DropJobRecord | undefined {
    const job = this.jobs.get(jobId)
    return job ? { ...job } : undefined
  }

  private emit(job: DropJobRecord): void {
    job.updatedAt = Date.now()
    this.onJobChange?.({ ...job })
  }

  private pruneJobs(): void {
    if (this.jobs.size <= 40) return
    const finished = [...this.jobs.values()]
      .filter(j => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled')
      .sort((a, b) => a.updatedAt - b.updatedAt)
    while (this.jobs.size > 40 && finished.length > 0) {
      const oldest = finished.shift()!
      this.jobs.delete(oldest.jobId)
    }
  }

  startSend(
    target: DropPeerTarget,
    rawPaths: readonly string[],
    options: { confirmLarge?: boolean } = {},
  ): DropStartResult {
    const plan = scanDropPaths(rawPaths, this.stateDir)
    if (plan.inspect.items.length === 0) {
      return {
        blocked: plan.inspect.blocked,
      }
    }
    if (plan.inspect.needsConfirmDrop && options.confirmLarge !== true) {
      return {
        needsConfirmation: true,
        fileCount: plan.inspect.totalFiles,
        totalBytes: plan.inspect.totalBytes,
        previewNames: plan.inspect.items.slice(0, 8).map(i => i.name),
        blocked: plan.inspect.blocked,
      }
    }

    const jobId = randomUUID()
    const batchId = randomUUID()
    const transportMode = target.client.getStats?.().mode ?? 'Relay'
    const job: DropJobRecord = {
      jobId,
      batchId,
      targetNodeId: target.nodeId,
      targetDeviceName: target.deviceName,
      status: 'preparing',
      percent: 0,
      bytesSent: 0,
      totalBytes: plan.inspect.totalBytes,
      filesSent: 0,
      totalFiles: plan.files.length,
      label: batchLabel(plan.inspect.items),
      transportMode,
      speedBps: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    const controller = new AbortController()
    this.jobs.set(jobId, job)
    this.controllers.set(jobId, controller)
    this.activeTargets.set(jobId, target)
    this.pruneJobs()
    this.emit(job)

    void this.runJob(job, target, plan, controller.signal)
    return {
      blocked: plan.inspect.blocked,
      job: { ...job },
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId)
    const controller = this.controllers.get(jobId)
    const target = this.activeTargets.get(jobId)
    if (!job) return false
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return false
    controller?.abort()
    job.status = 'cancelled'
    job.error = '已取消'
    this.emit(job)
    if (target) {
      await target.client.rpc('mesh.drop.abort', { batchId: job.batchId }, AbortSignal.timeout(5_000)).catch(() => undefined)
    }
    return true
  }

  private async runJob(
    job: DropJobRecord,
    target: DropPeerTarget,
    plan: DropScanPlan,
    signal: AbortSignal,
  ): Promise<void> {
    const startedAt = performance.now()
    const savedPaths: string[] = []
    let rawBytesSent = 0
    const isDirect = job.transportMode === 'LAN' || job.transportMode === 'P2P'
    const chunkSize = isDirect ? DIRECT_CHUNK_BYTES : RELAY_CHUNK_BYTES
    const useBinary = target.capabilities === undefined || target.capabilities.includes(DROP_BINARY_CAPABILITY)
    const totalDenom = Math.max(1, job.totalBytes)

    try {
      const openBatch = await target.client.rpc<DropBatchOpenResult>('mesh.drop.batchOpen', {
        batchId: job.batchId,
        senderNodeId: this.selfNodeId(),
        senderDeviceName: this.selfDeviceName(),
        items: plan.batchItems,
        ...(plan.emptyDirs.length === 0 ? {} : { emptyDirs: plan.emptyDirs }),
      }, signal, { timeoutMs: 60_000 })
      job.receiveDir = openBatch.receiveDir
      job.status = 'sending'
      this.emit(job)

      const uploadStartedAt = Date.now()
      for (let i = 0; i < plan.files.length; i += 1) {
        signal.throwIfAborted()
        const file = plan.files[i]!
        const { sha256, bytes } = sha256File(file.absPath)
        const opened = await target.client.rpc<DropFileOpenResult>('mesh.drop.fileOpen', {
          batchId: job.batchId,
          fileId: `f-${i}`,
          relativePath: file.relativePath,
          fileName: basename(file.absPath),
          totalBytes: bytes,
          sha256,
          chunkSize,
        }, signal, { timeoutMs: 60_000 })

        const tasks: Array<{ index: number; offset: number; length: number }> = []
        let idx = 0
        for (let off = 0; off < bytes; off += opened.chunkSize) {
          tasks.push({ index: idx, offset: off, length: Math.min(opened.chunkSize, bytes - off) })
          idx += 1
        }

        let cursor = 0
        const sendOne = async (task: { index: number; offset: number; length: number }) => {
          const raw = readFileSlice(file.absPath, task.offset, task.length)
          const digest = sha256Hex(raw)
          const { payload, compressed } = smartCompress(raw, file.absPath)
          let lastError: unknown
          for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
            try {
              if (useBinary) {
                await target.client.rpc('mesh.drop.chunk', {
                  transferId: opened.transferId,
                  index: task.index,
                  offset: task.offset,
                  compressed,
                  rawLength: raw.byteLength,
                  sha256: digest,
                }, signal, { timeoutMs: 60_000, binaryPayload: payload })
              } else {
                await target.client.rpc('mesh.drop.chunk', {
                  transferId: opened.transferId,
                  index: task.index,
                  offset: task.offset,
                  compressed,
                  rawLength: raw.byteLength,
                  sha256: digest,
                  dataBase64: payload.toString('base64'),
                }, signal, { timeoutMs: 60_000 })
              }
              rawBytesSent += task.length
              job.bytesSent += payload.byteLength
              const elapsedSec = Math.max(0.05, (Date.now() - uploadStartedAt) / 1000)
              job.speedBps = Math.round(job.bytesSent / elapsedSec)
              job.percent = Math.min(99, Math.round((rawBytesSent / totalDenom) * 100))
              this.emit(job)
              return
            } catch (error) {
              lastError = error
              if (signal.aborted) throw error
              if (attempt < MAX_RETRIES) {
                await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)))
              }
            }
          }
          throw lastError
        }

        if (tasks.length > 0) {
          const workers = Array.from({ length: Math.min(MAX_WINDOW, tasks.length) }, async () => {
            for (;;) {
              signal.throwIfAborted()
              const next = tasks[cursor]
              cursor += 1
              if (!next) return
              await sendOne(next)
            }
          })
          await Promise.all(workers)
        }

        const committed = await target.client.rpc<DropFileCommitResult>('mesh.drop.fileCommit', {
          transferId: opened.transferId,
          expectedSha256: sha256,
          totalBytes: bytes,
        }, signal, { timeoutMs: 120_000 })
        savedPaths.push(committed.savedPath)
        job.filesSent = i + 1
        if (job.totalBytes === 0) {
          job.percent = Math.min(99, Math.round(((i + 1) / Math.max(1, plan.files.length)) * 100))
        }
        this.emit(job)
      }

      const finalSaved = savedPaths.length > 0 ? savedPaths : openBatch.createdDirs
      await target.client.rpc<DropBatchCommitResult>('mesh.drop.batchCommit', {
        batchId: job.batchId,
        savedPaths: finalSaved,
        totalBytes: job.totalBytes,
        itemCount: plan.inspect.items.length,
        label: job.label,
      }, signal, { timeoutMs: 60_000 })

      job.status = 'done'
      job.percent = 100
      this.emit(job)
      this.onAudit?.({
        peerNodeId: target.nodeId,
        peerDeviceName: target.deviceName,
        purpose: `隔空快传发送至 ${target.deviceName}`,
        targetSummary: `${job.label} -> ${openBatch.receiveDir}`,
        bytes: job.totalBytes,
        outcome: 'ok',
        durationMs: Math.round(performance.now() - startedAt),
      })
    } catch (error) {
      await target.client.rpc('mesh.drop.abort', { batchId: job.batchId }, AbortSignal.timeout(5_000)).catch(() => undefined)
      if (job.status === 'cancelled' || signal.aborted) {
        job.status = 'cancelled'
        job.error = '已取消'
        this.emit(job)
        return
      }
      const code = extractErrorCode(error)
      const rawMsg = error instanceof Error ? error.message : String(error)
      job.status = 'failed'
      job.errorCode = code
      job.error = formatDropErrorMessage(code, rawMsg)
      this.emit(job)
      this.onAudit?.({
        peerNodeId: target.nodeId,
        peerDeviceName: target.deviceName,
        purpose: `隔空快传发送至 ${target.deviceName}`,
        targetSummary: job.label,
        bytes: job.totalBytes,
        outcome: 'error',
        errorCode: code,
        durationMs: Math.round(performance.now() - startedAt),
      })
    } finally {
      this.controllers.delete(job.jobId)
      this.activeTargets.delete(job.jobId)
    }
  }
}
