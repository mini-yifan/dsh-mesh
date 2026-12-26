/**
 * Host-side deterministic atomic backup receiver with instant dedup, OOXML ZIP-slice
 * delta, FastCDC block delta, resumable chunk staging, SHA-256 verification and LRU quota.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { RpcError } from './safe-error.js'
import { RemoteFsGuard } from './remote-fs-guard.js'
import { indexFileBlocks, indexZipFile, sha256File, sha256Hex, smartDecompress } from './backup-delta.js'
import {
  BACKUP_DIRECT_MAX_BYTES,
  BACKUP_RELAY_MAX_BYTES,
  backupMethodSchemas,
  type BackupCommitRecipeItem,
  type BackupReceipt,
  type BackupRpcMethod,
  type BackupStatsResult,
} from './memory-backup-contract.js'

const STAGING_TTL_MS = 24 * 60 * 60_000
const DEFAULT_QUOTA_BYTES = 10 * 1024 * 1024 * 1024
const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024

export interface BackupHostConfig {
  enabled: boolean
  backupDir: string
  quotaBytes?: number
  maxFileBytes?: number
}

interface BackupIndexRecord {
  originNodeId: string
  originPath: string
  fileName: string
  backupPath: string
  sha256: string
  bytes: number
  backedUpAt: number
  lastAccessedAt: number
}

interface StagingMeta {
  transferId: string
  originNodeId: string
  originDeviceName: string
  originPath: string
  fileName: string
  targetPath: string
  baseBackupPath?: string
  totalBytes: number
  expectedSha256: string
  mode: 'zip-delta' | 'block-delta' | 'full'
  chunkSize: number
  receivedIndices: number[]
  transferredBytes: number
  savedBytes: number
  createdAt: number
  updatedAt: number
}

export interface BackupHostBridgeOptions {
  stateDir: string
  selfNodeId: () => string
  selfDeviceName: () => string
  config: () => BackupHostConfig
  transportMode?: () => string | undefined
}

function safeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/gu, '_').replace(/^\.+|[. ]+$/gu, '').trim()
  return cleaned === '' ? fallback : cleaned.slice(0, 120)
}

function pathKey(originNodeId: string, originPath: string): string {
  return createHash('sha256').update(`${originNodeId}\0${originPath}`).digest('hex')
}

export class BackupHostBridge {
  private readonly guard: RemoteFsGuard
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  constructor(private readonly options: BackupHostBridgeOptions) {
    this.guard = new RemoteFsGuard({ stateDir: options.stateDir })
    this.cleanupTimer = setInterval(() => this.sweepStaging(), 30 * 60_000)
    this.cleanupTimer.unref?.()
  }

  closeAll(): void {
    clearInterval(this.cleanupTimer)
  }

  private cfg(): { enabled: boolean; backupDir: string; quotaBytes: number; maxFileBytes: number } {
    const raw = this.options.config()
    return {
      enabled: raw.enabled,
      backupDir: resolve(raw.backupDir),
      quotaBytes: typeof raw.quotaBytes === 'number' && raw.quotaBytes > 0 ? raw.quotaBytes : DEFAULT_QUOTA_BYTES,
      maxFileBytes: typeof raw.maxFileBytes === 'number' && raw.maxFileBytes > 0 ? raw.maxFileBytes : DEFAULT_MAX_FILE_BYTES,
    }
  }

  private indexFile(backupDir: string): string {
    return join(backupDir, '.orb-backup-index.json')
  }

  private stagingRoot(backupDir: string): string {
    return join(backupDir, '.orb-staging')
  }

  private loadIndex(backupDir: string): Record<string, BackupIndexRecord> {
    const file = this.indexFile(backupDir)
    if (!existsSync(file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { items?: Record<string, BackupIndexRecord> }
      return parsed.items && typeof parsed.items === 'object' ? parsed.items : {}
    } catch {
      return {}
    }
  }

  private saveIndex(backupDir: string, items: Record<string, BackupIndexRecord>): void {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const file = this.indexFile(backupDir)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ v: 1, items }, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  }

  private assertInsideBackupDir(backupDir: string, candidate: string): string {
    const abs = resolve(candidate)
    const prefix = backupDir.endsWith(sep) ? backupDir : `${backupDir}${sep}`
    if (abs !== backupDir && !abs.startsWith(prefix)) {
      throw new RpcError('SENSITIVE_PATH_DENIED', 'Backup target escapes the configured backup directory.')
    }
    return abs
  }

  private resolveTargetPath(backupDir: string, originDeviceName: string, originNodeId: string, fileName: string, relativePath?: string, originPath?: string): string {
    const deviceDir = safeSegment(originDeviceName || originNodeId, 'device')
    if (relativePath && relativePath.trim() !== '') {
      const parts = relativePath.replaceAll('\\', '/').split('/').filter(p => p !== '' && p !== '.' && p !== '..').map(p => safeSegment(p, 'part'))
      if (parts.length > 0) return this.assertInsideBackupDir(backupDir, join(backupDir, deviceDir, ...parts))
    }
    const shortHash = createHash('sha256').update(originPath ?? fileName).digest('hex').slice(0, 8)
    const safeName = safeSegment(fileName, 'file')
    return this.assertInsideBackupDir(backupDir, join(backupDir, deviceDir, shortHash, safeName))
  }

  private maxAllowedBytes(): number {
    const mode = this.options.transportMode?.()
    const transportMax = mode === 'LAN' || mode === 'P2P' ? BACKUP_DIRECT_MAX_BYTES : BACKUP_RELAY_MAX_BYTES
    return Math.min(transportMax, Math.max(this.cfg().maxFileBytes, BACKUP_RELAY_MAX_BYTES))
  }

  private sweepStaging(): void {
    try {
      const { backupDir } = this.cfg()
      const root = this.stagingRoot(backupDir)
      if (!existsSync(root)) return
      const cutoff = Date.now() - STAGING_TTL_MS
      for (const name of readdirSync(root)) {
        const dir = join(root, name)
        const metaFile = join(dir, 'meta.json')
        try {
          if (!existsSync(metaFile)) {
            if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true })
            continue
          }
          const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as StagingMeta
          if ((meta.updatedAt ?? 0) < cutoff) rmSync(dir, { recursive: true, force: true })
        } catch {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    } catch { /* best effort */ }
  }

  private findResumableStaging(backupDir: string, originNodeId: string, originPath: string, expectedSha256: string): StagingMeta | undefined {
    const root = this.stagingRoot(backupDir)
    if (!existsSync(root)) return undefined
    const cutoff = Date.now() - STAGING_TTL_MS
    for (const name of readdirSync(root)) {
      const metaFile = join(root, name, 'meta.json')
      if (!existsSync(metaFile)) continue
      try {
        const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as StagingMeta
        if (meta.updatedAt >= cutoff && meta.originNodeId === originNodeId && meta.originPath === originPath && meta.expectedSha256 === expectedSha256) {
          return meta
        }
      } catch { /* skip corrupt */ }
    }
    return undefined
  }

  private writeMeta(dir: string, meta: StagingMeta): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, 'meta.json.tmp')
    writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 })
    renameSync(tmp, join(dir, 'meta.json'))
  }

  private enforceQuota(backupDir: string, items: Record<string, BackupIndexRecord>, quotaBytes: number, keepKey: string): void {
    let total = 0
    for (const rec of Object.values(items)) total += rec.bytes
    if (total <= quotaBytes) return
    const candidates = Object.entries(items)
      .filter(([k]) => k !== keepKey)
      .sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt)
    for (const [key, rec] of candidates) {
      if (total <= quotaBytes) break
      try { rmSync(rec.backupPath, { force: true }) } catch { /* ignore */ }
      total -= rec.bytes
      delete items[key]
    }
  }

  async call(method: BackupRpcMethod, rawParams: unknown, binaryPayload?: Uint8Array): Promise<unknown> {
    const schema = backupMethodSchemas[method]
    const params = schema.parse(rawParams) as Record<string, unknown>
    const cfg = this.cfg()
    switch (method) {
      case 'mesh.backup.stats': {
        const items = this.loadIndex(cfg.backupDir)
        let usedBytes = 0
        let fileCount = 0
        for (const rec of Object.values(items)) {
          if (existsSync(rec.backupPath)) {
            usedBytes += rec.bytes
            fileCount += 1
          }
        }
        const stats: BackupStatsResult = {
          enabled: cfg.enabled,
          backupDir: cfg.backupDir,
          usedBytes,
          quotaBytes: cfg.quotaBytes,
          maxFileBytes: cfg.maxFileBytes,
          fileCount,
        }
        return stats
      }
      case 'mesh.backup.probe':
        return this.probe(cfg.backupDir, params)
      case 'mesh.backup.chunk':
        return this.chunk(cfg.backupDir, params, binaryPayload)
      case 'mesh.backup.commit':
        return this.commit(cfg.backupDir, cfg.quotaBytes, params)
      case 'mesh.backup.abort':
        return this.abort(cfg.backupDir, params)
      case 'mesh.backup.delete':
        return this.remove(cfg.backupDir, params)
    }
  }

  private probe(backupDir: string, params: Record<string, unknown>) {
    this.sweepStaging()
    const originNodeId = String(params.originNodeId)
    const originDeviceName = String(params.originDeviceName)
    const originPath = String(params.originPath)
    const relativePath = typeof params.relativePath === 'string' ? params.relativePath : undefined
    const fileName = String(params.fileName)
    const totalBytes = Number(params.totalBytes)
    const expectedSha256 = String(params.sha256)
    const chunkSize = Number(params.chunkSize)

    // Ensure origin path isn't a credential path sneaking in via backup metadata.
    if (!this.guard.allows(originPath)) {
      throw new RpcError('SENSITIVE_PATH_DENIED', 'Sensitive credential files cannot be backed up.')
    }
    if (totalBytes > this.maxAllowedBytes()) {
      throw new RpcError('FILE_TOO_LARGE', 'Backup file exceeds the transport size limit.')
    }

    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const items = this.loadIndex(backupDir)
    const key = pathKey(originNodeId, originPath)
    const existing = items[key]
    if (existing && existsSync(existing.backupPath)) {
      const real = sha256File(existing.backupPath)
      if (real.sha256 === expectedSha256) {
        existing.lastAccessedAt = Date.now()
        this.saveIndex(backupDir, items)
        const receipt: BackupReceipt = {
          deviceNodeId: this.options.selfNodeId(),
          deviceName: this.options.selfDeviceName(),
          backupPath: existing.backupPath,
          sha256: real.sha256,
          bytes: real.bytes,
          backedUpAt: existing.backedUpAt,
          mode: 'instant',
          transferredBytes: 0,
          savedBytes: real.bytes,
        }
        return { status: 'already_synced', receipt }
      }
    }

    const targetPath = this.resolveTargetPath(backupDir, originDeviceName, originNodeId, fileName, relativePath, originPath)
    const baseBackupPath = existing && existsSync(existing.backupPath) ? existing.backupPath : undefined

    // Resumable staging check first!
    const resumable = this.findResumableStaging(backupDir, originNodeId, originPath, expectedSha256)
    if (resumable) {
      return {
        status: 'need_transfer',
        transferId: resumable.transferId,
        mode: resumable.mode,
        chunkSize: resumable.chunkSize,
        resumeIndices: resumable.receivedIndices,
      }
    }

    const transferId = randomUUID()
    const stagingDir = join(this.stagingRoot(backupDir), transferId)
    let mode: 'zip-delta' | 'block-delta' | 'full' = 'full'
    let recipe: BackupCommitRecipeItem[] | undefined
    let missingEntries: number[] | undefined
    let needTail = false
    let missingBlocks: number[] | undefined
    let savedBytes = 0

    // 1. OOXML / ZIP byte-exact delta
    const zipEntries = params.zipEntries as Array<{ index: number; name: string; crc32: number; compressedSize: number; sliceOffset: number; sliceLength: number; sha256: string }> | undefined
    if (baseBackupPath && Array.isArray(zipEntries) && zipEntries.length > 0 && typeof params.tailSliceSha256 === 'string') {
      const baseIndex = indexZipFile(baseBackupPath)
      if (baseIndex) {
        const bySha = new Map<string, { sliceOffset: number; sliceLength: number }>()
        for (const e of baseIndex.entries) {
          bySha.set(`${e.sliceLength}:${e.sha256}`, { sliceOffset: e.sliceOffset, sliceLength: e.sliceLength })
        }
        const computedRecipe: BackupCommitRecipeItem[] = []
        const missing: number[] = []
        let chunkIdx = 0
        for (const entry of zipEntries) {
          const hit = bySha.get(`${entry.sliceLength}:${entry.sha256}`)
          if (hit) {
            computedRecipe.push({ kind: 'copy', srcOffset: hit.sliceOffset, length: hit.sliceLength })
            savedBytes += hit.sliceLength
          } else {
            computedRecipe.push({ kind: 'chunk', index: chunkIdx, length: entry.sliceLength })
            missing.push(entry.index)
            chunkIdx += 1
          }
        }
        const tailLen = Number(params.tailSliceLength ?? 0)
        if (baseIndex.tailSliceLength === tailLen && baseIndex.tailSliceSha256 === params.tailSliceSha256) {
          computedRecipe.push({ kind: 'copy', srcOffset: baseIndex.tailSliceOffset, length: baseIndex.tailSliceLength })
          savedBytes += baseIndex.tailSliceLength
        } else {
          computedRecipe.push({ kind: 'chunk', index: chunkIdx, length: tailLen })
          needTail = true
        }
        if (savedBytes > 0) {
          mode = 'zip-delta'
          recipe = computedRecipe
          missingEntries = missing
        }
      }
    }

    // 2. Generic FastCDC block delta
    const blocks = params.blocks as Array<{ index: number; offset: number; length: number; sha256: string }> | undefined
    if (mode === 'full' && baseBackupPath && Array.isArray(blocks) && blocks.length > 0) {
      const baseBlocks = indexFileBlocks(baseBackupPath)
      if (baseBlocks.length > 0) {
        const bySha = new Map<string, { offset: number; length: number }>()
        for (const b of baseBlocks) bySha.set(`${b.length}:${b.sha256}`, { offset: b.offset, length: b.length })
        const computedRecipe: BackupCommitRecipeItem[] = []
        const missing: number[] = []
        let chunkIdx = 0
        for (const b of blocks) {
          const hit = bySha.get(`${b.length}:${b.sha256}`)
          if (hit) {
            computedRecipe.push({ kind: 'copy', srcOffset: hit.offset, length: hit.length })
            savedBytes += hit.length
          } else {
            computedRecipe.push({ kind: 'chunk', index: chunkIdx, length: b.length })
            missing.push(b.index)
            chunkIdx += 1
          }
        }
        if (savedBytes > 0) {
          mode = 'block-delta'
          recipe = computedRecipe
          missingBlocks = missing
        }
      }
    }

    const meta: StagingMeta = {
      transferId,
      originNodeId,
      originDeviceName,
      originPath,
      fileName,
      targetPath,
      ...(baseBackupPath === undefined ? {} : { baseBackupPath }),
      totalBytes,
      expectedSha256,
      mode,
      chunkSize,
      receivedIndices: [],
      transferredBytes: 0,
      savedBytes,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.writeMeta(stagingDir, meta)
    return {
      status: 'need_transfer',
      transferId,
      mode,
      chunkSize,
      resumeIndices: [],
      ...(missingEntries === undefined ? {} : { missingEntries }),
      ...(needTail ? { needTail: true } : {}),
      ...(missingBlocks === undefined ? {} : { missingBlocks }),
      ...(recipe === undefined ? {} : { recipe }),
      savedBytes,
    }
  }

  private chunk(backupDir: string, params: Record<string, unknown>, binaryPayload?: Uint8Array) {
    const transferId = String(params.transferId)
    const index = Number(params.index)
    const compressed = params.compressed === true
    const rawLength = Number(params.rawLength)
    const expectedSha256 = String(params.sha256)
    const stagingDir = this.assertInsideBackupDir(backupDir, join(this.stagingRoot(backupDir), safeSegment(transferId, '')))
    const metaFile = join(stagingDir, 'meta.json')
    if (!existsSync(metaFile)) throw new RpcError('UPLOAD_NOT_FOUND', 'Backup transfer session not found.')
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as StagingMeta

    let wireBytes: Buffer
    if (binaryPayload !== undefined) {
      wireBytes = Buffer.from(binaryPayload.buffer, binaryPayload.byteOffset, binaryPayload.byteLength)
    } else if (typeof params.dataBase64 === 'string') {
      wireBytes = Buffer.from(params.dataBase64, 'base64')
    } else {
      throw new RpcError('INVALID_MESSAGE', 'Backup chunk is missing binary or base64 payload.')
    }
    const raw = smartDecompress(wireBytes, compressed)
    if (raw.byteLength !== rawLength || sha256Hex(raw) !== expectedSha256) {
      throw new RpcError('CHECKSUM_MISMATCH', 'Backup chunk checksum verification failed.')
    }

    const chunkFile = join(stagingDir, `chunk-${index}.bin`)
    const tmpChunk = `${chunkFile}.tmp`
    writeFileSync(tmpChunk, raw, { mode: 0o600 })
    renameSync(tmpChunk, chunkFile)

    if (!meta.receivedIndices.includes(index)) {
      meta.receivedIndices.push(index)
      meta.receivedIndices.sort((a, b) => a - b)
      meta.transferredBytes += wireBytes.byteLength
    }
    meta.updatedAt = Date.now()
    this.writeMeta(stagingDir, meta)
    return { transferId, index, receivedBytes: raw.byteLength }
  }

  private commit(backupDir: string, quotaBytes: number, params: Record<string, unknown>): BackupReceipt {
    const transferId = String(params.transferId)
    const expectedSha256 = String(params.expectedSha256)
    const totalBytes = Number(params.totalBytes)
    const stagingDir = this.assertInsideBackupDir(backupDir, join(this.stagingRoot(backupDir), safeSegment(transferId, '')))
    const metaFile = join(stagingDir, 'meta.json')
    if (!existsSync(metaFile)) throw new RpcError('UPLOAD_NOT_FOUND', 'Backup transfer session not found.')
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as StagingMeta
    if (meta.expectedSha256 !== expectedSha256 || meta.totalBytes !== totalBytes) {
      throw new RpcError('INVALID_MESSAGE', 'Commit parameters do not match staged backup.')
    }

    mkdirSync(dirname(meta.targetPath), { recursive: true, mode: 0o700 })
    const partPath = `${meta.targetPath}.${transferId.slice(0, 8)}.part`
    const outFd = openSync(partPath, 'w', 0o600)
    const baseFd = meta.baseBackupPath && existsSync(meta.baseBackupPath) ? openSync(meta.baseBackupPath, 'r') : undefined
    const hash = createHash('sha256')
    let writtenTotal = 0

    const writeAll = (buf: Buffer) => {
      let off = 0
      while (off < buf.byteLength) {
        const w = writeSync(outFd, buf, off, buf.byteLength - off)
        if (w <= 0) throw new RpcError('IO_ERROR', 'Failed to write backup data.')
        off += w
      }
      hash.update(buf)
      writtenTotal += buf.byteLength
    }

    try {
      const recipe = params.recipe as BackupCommitRecipeItem[] | undefined
      if (Array.isArray(recipe) && recipe.length > 0) {
        const copyBuf = Buffer.allocUnsafe(256 * 1024)
        for (const step of recipe) {
          if (step.kind === 'copy') {
            if (baseFd === undefined) throw new RpcError('BASE_FILE_MISSING', 'Base file missing during delta commit.')
            let rem = step.length
            let pos = step.srcOffset
            while (rem > 0) {
              const n = readSync(baseFd, copyBuf, 0, Math.min(copyBuf.length, rem), pos)
              if (n <= 0) throw new RpcError('BASE_FILE_CORRUPT', 'Short read from base backup file.')
              writeAll(n === copyBuf.length ? copyBuf : copyBuf.subarray(0, n))
              pos += n
              rem -= n
            }
          } else {
            const cFile = join(stagingDir, `chunk-${step.index}.bin`)
            if (!existsSync(cFile)) throw new RpcError('UPLOAD_INCOMPLETE', `Missing backup chunk ${step.index}.`)
            const buf = readFileSync(cFile)
            writeAll(buf)
          }
        }
      } else {
        const chunkCount = Number(params.chunkCount ?? meta.receivedIndices.length)
        for (let i = 0; i < chunkCount; i += 1) {
          const cFile = join(stagingDir, `chunk-${i}.bin`)
          if (!existsSync(cFile)) throw new RpcError('UPLOAD_INCOMPLETE', `Missing backup chunk ${i}.`)
          writeAll(readFileSync(cFile))
        }
      }
    } catch (error) {
      try { closeSync(outFd) } catch { /* ignore */ }
      if (baseFd !== undefined) try { closeSync(baseFd) } catch { /* ignore */ }
      try { rmSync(partPath, { force: true }) } catch { /* ignore */ }
      throw error
    }

    if (baseFd !== undefined) try { closeSync(baseFd) } catch { /* ignore */ }
    closeSync(outFd)

    const digest = hash.digest('hex')
    if (writtenTotal !== expectedBytes(totalBytes) || digest !== expectedSha256) {
      try { rmSync(partPath, { force: true }) } catch { /* ignore */ }
      throw new RpcError('CHECKSUM_MISMATCH', 'Assembled backup file SHA-256 mismatch.')
    }

    // Atomic publication: never expose a half-written file at targetPath.
    renameSync(partPath, meta.targetPath)
    const now = Date.now()
    const items = this.loadIndex(backupDir)
    const key = pathKey(meta.originNodeId, meta.originPath)
    items[key] = {
      originNodeId: meta.originNodeId,
      originPath: meta.originPath,
      fileName: meta.fileName,
      backupPath: meta.targetPath,
      sha256: digest,
      bytes: writtenTotal,
      backedUpAt: now,
      lastAccessedAt: now,
    }
    this.enforceQuota(backupDir, items, quotaBytes, key)
    this.saveIndex(backupDir, items)
    rmSync(stagingDir, { recursive: true, force: true })

    return {
      deviceNodeId: this.options.selfNodeId(),
      deviceName: this.options.selfDeviceName(),
      backupPath: meta.targetPath,
      sha256: digest,
      bytes: writtenTotal,
      backedUpAt: now,
      mode: meta.mode,
      transferredBytes: meta.transferredBytes,
      savedBytes: Math.max(0, writtenTotal - meta.transferredBytes),
    }
  }

  private abort(backupDir: string, params: Record<string, unknown>) {
    const transferId = String(params.transferId)
    const discard = params.discardStaging === true
    const stagingDir = this.assertInsideBackupDir(backupDir, join(this.stagingRoot(backupDir), safeSegment(transferId, '')))
    if (discard && existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true })
    }
    return { aborted: true, discarded: discard }
  }

  private remove(backupDir: string, params: Record<string, unknown>) {
    const originNodeId = String(params.originNodeId)
    const originPath = String(params.originPath)
    const items = this.loadIndex(backupDir)
    const key = pathKey(originNodeId, originPath)
    const existing = items[key]
    let removed = false
    if (existing) {
      const target = this.assertInsideBackupDir(backupDir, existing.backupPath)
      if (existsSync(target)) {
        rmSync(target, { force: true })
        removed = true
      }
      delete items[key]
      this.saveIndex(backupDir, items)
    } else if (typeof params.backupPath === 'string' && params.backupPath.trim() !== '') {
      const target = this.assertInsideBackupDir(backupDir, params.backupPath)
      if (existsSync(target)) {
        rmSync(target, { force: true })
        removed = true
      }
    }
    return { removed, file: basename(originPath) }
  }
}

function expectedBytes(value: number): number {
  return value
}
