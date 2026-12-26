/**
 * High-speed deterministic backup client.
 *
 * - Runs outside LLM context (0 tokens, zero hallucinated receipts).
 * - Prefers LAN/P2P direct channels (`512 KiB` chunks); degrades cleanly to Relay (`256 KiB`).
 * - Concurrency window strictly capped at 4 (leaving half of MAX_IN_FLIGHT_SECURE_MESSAGES=8
 *   for real-time chat, control and memory sync so there is zero head-of-line blocking).
 * - Uses raw `"DSHB"` binary payloads when the peer advertises `mesh.backup.binary.v1`.
 * - Supports instant SHA-256 dedup, OOXML/ZIP byte-exact delta, FastCDC block delta,
 *   smart gzip compression, resumable staging bitmaps and bounded retry.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { RemoteClientCore } from '@dsh-remote/client-core'
import {
  BACKUP_BINARY_CAPABILITY,
  RemoteFsGuard,
  indexFileBlocks,
  indexZipFile,
  isZipContainerExtension,
  readFileSlice,
  sha256File,
  sha256Hex,
  smartCompress,
  type BackupCommitRecipeItem,
  type BackupReceipt,
} from 'ds-harness-remote/internal'
import type { BackupJobProgress } from './memory-types.js'

const MAX_WINDOW = 4
const DIRECT_CHUNK_BYTES = 512 * 1024
const RELAY_CHUNK_BYTES = 256 * 1024
const MAX_RETRIES = 2

export interface BackupPeerTarget {
  nodeId: string
  deviceName: string
  client: Pick<RemoteClientCore, 'rpc'> & Partial<Pick<RemoteClientCore, 'getStats'>>
  capabilities?: readonly string[]
}

export interface BackupFileInput {
  originNodeId: string
  originDeviceName: string
  originPath: string
  relativePath?: string
  maxFileBytes: number
}

interface ProbeResponse {
  status: 'already_synced' | 'need_transfer'
  receipt?: BackupReceipt
  transferId?: string
  mode?: 'zip-delta' | 'block-delta' | 'full'
  chunkSize?: number
  resumeIndices?: number[]
  missingEntries?: number[]
  needTail?: boolean
  missingBlocks?: number[]
  recipe?: BackupCommitRecipeItem[]
  savedBytes?: number
}

interface ChunkTask {
  index: number
  offset: number
  length: number
}

export class BackupClient {
  private readonly guard: RemoteFsGuard

  constructor(
    stateDir: string,
    private readonly onProgress?: (progress: BackupJobProgress) => void,
  ) {
    this.guard = new RemoteFsGuard({ stateDir })
  }

  private emit(job: BackupJobProgress): void {
    job.updatedAt = Date.now()
    this.onProgress?.({ ...job })
  }

  async backupFile(
    target: BackupPeerTarget,
    input: BackupFileInput,
    signal?: AbortSignal,
  ): Promise<BackupReceipt> {
    const fileName = basename(input.originPath)
    const job: BackupJobProgress = {
      jobId: randomUUID(),
      fileName,
      originPath: input.originPath,
      targetNodeId: target.nodeId,
      targetDeviceName: target.deviceName,
      status: 'probing',
      percent: 0,
      bytesSent: 0,
      totalBytes: 0,
      savedBytes: 0,
      speedBps: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.emit(job)

    let transferId: string | undefined
    try {
      if (!this.guard.allows(input.originPath)) {
        throw new Error('SENSITIVE_PATH_DENIED')
      }
      if (!existsSync(input.originPath)) {
        throw new Error('FILE_NOT_FOUND')
      }
      const stat = statSync(input.originPath)
      if (!stat.isFile()) throw new Error('NOT_A_FILE')
      if (stat.size > input.maxFileBytes) throw new Error('FILE_TOO_LARGE')

      const { sha256, bytes } = sha256File(input.originPath)
      job.totalBytes = bytes
      const transportMode = target.client.getStats?.().mode ?? 'Relay'
      job.transportMode = transportMode
      const isDirect = transportMode === 'LAN' || transportMode === 'P2P'
      const chunkSize = isDirect ? DIRECT_CHUNK_BYTES : RELAY_CHUNK_BYTES
      const useBinary = target.capabilities === undefined || target.capabilities.includes(BACKUP_BINARY_CAPABILITY)

      // Prepare lightweight delta fingerprints when worthwhile.
      const zipIndex = isZipContainerExtension(fileName) && bytes >= 256 * 1024
        ? indexZipFile(input.originPath)
        : undefined
      const blockIndex = zipIndex === undefined && bytes >= 1024 * 1024
        ? indexFileBlocks(input.originPath)
        : undefined

      const probe = await target.client.rpc<ProbeResponse>('mesh.backup.probe', {
        originNodeId: input.originNodeId,
        originDeviceName: input.originDeviceName,
        originPath: input.originPath,
        ...(input.relativePath === undefined ? {} : { relativePath: input.relativePath }),
        fileName,
        totalBytes: bytes,
        sha256,
        chunkSize,
        ...(zipIndex === undefined ? {} : {
          zipEntries: zipIndex.entries,
          tailSliceLength: zipIndex.tailSliceLength,
          tailSliceSha256: zipIndex.tailSliceSha256,
        }),
        ...(blockIndex === undefined ? {} : { blocks: blockIndex }),
      }, signal, { timeoutMs: 60_000 })

      if (probe.status === 'already_synced' && probe.receipt) {
        job.status = 'done'
        job.mode = 'instant'
        job.percent = 100
        job.savedBytes = bytes
        this.emit(job)
        return probe.receipt
      }

      if (!probe.transferId) throw new Error('BACKUP_PROBE_INVALID')
      transferId = probe.transferId
      const mode = probe.mode ?? 'full'
      job.mode = mode
      job.savedBytes = probe.savedBytes ?? 0
      const resumeSet = new Set(probe.resumeIndices ?? [])

      // Build chunk upload plan.
      const tasks: ChunkTask[] = []
      let recipe: BackupCommitRecipeItem[] | undefined
      if (mode === 'zip-delta' && zipIndex && probe.recipe) {
        recipe = probe.recipe
        let idx = 0
        for (const entryIdx of probe.missingEntries ?? []) {
          const entry = zipIndex.entries[entryIdx]
          if (entry) {
            tasks.push({ index: idx, offset: entry.sliceOffset, length: entry.sliceLength })
            idx += 1
          }
        }
        if (probe.needTail) {
          tasks.push({ index: idx, offset: zipIndex.tailSliceOffset, length: zipIndex.tailSliceLength })
        }
      } else if (mode === 'block-delta' && blockIndex && probe.recipe) {
        recipe = probe.recipe
        let idx = 0
        for (const bIdx of probe.missingBlocks ?? []) {
          const block = blockIndex[bIdx]
          if (block) {
            tasks.push({ index: idx, offset: block.offset, length: block.length })
            idx += 1
          }
        }
      } else {
        const effectiveChunk = probe.chunkSize ?? chunkSize
        let idx = 0
        for (let off = 0; off < bytes; off += effectiveChunk) {
          tasks.push({ index: idx, offset: off, length: Math.min(effectiveChunk, bytes - off) })
          idx += 1
        }
      }

      const pending = tasks.filter(t => !resumeSet.has(t.index))
      const totalToSend = pending.reduce((sum, t) => sum + t.length, 0)
      const resumedBytes = tasks.filter(t => resumeSet.has(t.index)).reduce((sum, t) => sum + t.length, 0)
      job.status = 'uploading'
      const uploadStartedAt = Date.now()
      let rawSent = 0
      let cursor = 0

      const sendOne = async (task: ChunkTask): Promise<void> => {
        const raw = readFileSlice(input.originPath, task.offset, task.length)
        const digest = sha256Hex(raw)
        const { payload, compressed } = smartCompress(raw, fileName)
        let lastError: unknown
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
          try {
            if (useBinary) {
              await target.client.rpc('mesh.backup.chunk', {
                transferId,
                index: task.index,
                compressed,
                rawLength: raw.byteLength,
                sha256: digest,
              }, signal, { timeoutMs: 60_000, binaryPayload: payload })
            } else {
              await target.client.rpc('mesh.backup.chunk', {
                transferId,
                index: task.index,
                compressed,
                rawLength: raw.byteLength,
                sha256: digest,
                dataBase64: payload.toString('base64'),
              }, signal, { timeoutMs: 60_000 })
            }
            rawSent += task.length
            job.bytesSent += payload.byteLength
            const elapsedSec = Math.max(0.05, (Date.now() - uploadStartedAt) / 1000)
            job.speedBps = Math.round(job.bytesSent / elapsedSec)
            const denom = Math.max(1, totalToSend + resumedBytes)
            job.percent = Math.min(99, Math.round(((resumedBytes + rawSent) / denom) * 100))
            this.emit(job)
            return
          } catch (error) {
            lastError = error
            if (signal?.aborted) throw error
            if (attempt < MAX_RETRIES) {
              await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)))
            }
          }
        }
        throw lastError
      }

      const workers = Array.from({ length: Math.min(MAX_WINDOW, Math.max(1, pending.length)) }, async () => {
        for (;;) {
          signal?.throwIfAborted()
          const next = pending[cursor]
          cursor += 1
          if (!next) return
          await sendOne(next)
        }
      })
      await Promise.all(workers)

      job.status = 'verifying'
      job.percent = 99
      this.emit(job)

      const receipt = await target.client.rpc<BackupReceipt>('mesh.backup.commit', {
        transferId,
        expectedSha256: sha256,
        totalBytes: bytes,
        chunkCount: tasks.length,
        ...(recipe === undefined ? {} : { recipe }),
      }, signal, { timeoutMs: 120_000 })

      job.status = 'done'
      job.percent = 100
      job.savedBytes = receipt.savedBytes
      this.emit(job)
      return receipt
    } catch (error) {
      // Keep staging chunks on transient disconnects so reconnection can resume.
      const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code ?? '') : ''
      const permanent = code === 'CHECKSUM_MISMATCH' || code === 'SENSITIVE_PATH_DENIED' || code === 'FILE_TOO_LARGE'
      if (transferId !== undefined && permanent) {
        await target.client.rpc('mesh.backup.abort', { transferId, discardStaging: true }, AbortSignal.timeout(5_000)).catch(() => undefined)
      }
      job.status = 'failed'
      job.error = error instanceof Error ? error.message : 'backup_failed'
      this.emit(job)
      throw error
    }
  }
}
