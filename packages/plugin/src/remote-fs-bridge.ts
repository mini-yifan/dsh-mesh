/**
 * Host-side `mesh.fs.*` implementation (design doc §3.1 / TD-4 / TD-6 / TD-8).
 *
 * One instance is created per authenticated peer connection, so the inbound
 * audit sink already knows the Noise-verified peer identity. All filesystem
 * access goes through `RemoteFsGuard` (sensitive paths + symlink escapes) and
 * `assertAndroidStorage` (three-state permission detection) before touching
 * disk. Writes are staged in a hidden temp file and atomically renamed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  accessSync, closeSync, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { z } from 'zod'
import { RpcError } from './safe-error.js'
import { sha256File, smartCompress } from './backup-delta.js'
import {
  DIRECT_FILE_MAX_BYTES, FS_FAST_CHUNK_MAX_BYTES, RELAY_FILE_MAX_BYTES,
  fsMethodSchemas, type FsMethod, type FsEntry, type FsRoot,
  type AndroidStorageStatus,
} from './remote-direct-contract.js'
import {
  RemoteFsGuard, androidStorageStatus, assertAndroidStorage, fileKind,
} from './remote-fs-guard.js'

/** What the Host records for each inbound RPC (TD-7). */
export interface InboundFsAudit {
  purpose: string
  action: string
  targetSummary: string
  bytes?: number
  outcome: 'ok' | 'rejected' | 'permission_denied' | 'error'
  errorCode?: string
  durationMs: number
}

export type InboundFsAuditSink = (entry: InboundFsAudit) => void

export interface RemoteFsBridgeOptions {
  stateDir: string
  platform: string
  /** Extra semantic roots (e.g. the DSH workspace path). */
  workspacePaths?: readonly string[]
  /** Configured default receive directory for quick drop & agent default transfers. */
  receiveDir?: () => string
  /** Additional denied paths on top of the built-in credential blacklist. */
  extraDenied?: readonly string[]
  transportMode?: () => string | undefined
  audit?: InboundFsAuditSink
}

interface Upload {
  id: string
  path: string
  tempPath: string
  totalBytes: number
  received: number
  ranges: Map<number, number>
  expectedSha256?: string
  overwrite: boolean
  existed: boolean
  handle: number
  createdAt: number
  /**
   * Purpose carried by `writeOpen` — the chunk and commit calls have no audit
   * field of their own, so the staged upload is what remembers why the user
   * asked for it. Without this the inbound log would never see a write.
   */
  purpose: string
  startedAt: number
}

const UPLOAD_TTL_MS = 10 * 60 * 1000
const MAX_SEARCH_FILES = 20_000

export class RemoteFsBridge {
  private readonly guard: RemoteFsGuard
  private readonly uploads = new Map<string, Upload>()
  private readonly expiryTimer: ReturnType<typeof setInterval>

  constructor(private readonly options: RemoteFsBridgeOptions) {
    this.guard = new RemoteFsGuard({ stateDir: options.stateDir, extraDenied: options.extraDenied ?? [] })
    this.expiryTimer = setInterval(() => this.expire(), 60_000)
    this.expiryTimer.unref?.()
  }

  closeAll(): void {
    clearInterval(this.expiryTimer)
    for (const upload of this.uploads.values()) {
      try { closeSync(upload.handle) } catch { /* already closed */ }
      try { rmSync(upload.tempPath, { force: true }) } catch { /* best effort */ }
    }
    this.uploads.clear()
  }

  /**
   * Dispatch one `mesh.fs.*` method. `params` is already allowlisted by the router.
   *
   * Audit policy (TD-7): one row per user-visible operation, never one per
   * chunk. A 50 MiB transfer is ~400 `readChunk`/`writeChunk` calls plus a
   * pre-flight `stat`; recording each of them would push every earlier row out
   * of the 500-row window and leave the log useless. Chunk calls and internal
   * `stat` probes are therefore silent, and the transfer's terminal call
   * (`writeCommit`) records the total byte count.
   */
  async call(method: FsMethod, rawParams: unknown, binaryPayload?: Uint8Array): Promise<unknown> {
    const startedAt = performance.now()
    const schema = fsMethodSchemas[method]
    let params: Record<string, unknown>
    try {
      params = schema.parse(rawParams) as Record<string, unknown>
    } catch (error) {
      if (error instanceof z.ZodError) throw new RpcError('INVALID_MESSAGE', 'The mesh.fs request is invalid.')
      throw error
    }
    const purpose = (params.audit as { purpose?: string } | undefined)?.purpose ?? ''
    const action = method.replace('mesh.fs.', '')
    const audit = purpose === '' ? 'never' : auditMode(method)
    // `writeChunk`/`writeCommit` carry no `audit` field; the staged upload from
    // `writeOpen` is the only holder of the purpose, so capture it before the
    // dispatch deletes the entry.
    const staged = method === 'mesh.fs.writeCommit'
      ? this.uploads.get(String(params.uploadId))
      : undefined
    try {
      const result = await this.dispatch(method, params, binaryPayload)
      const completedPull = method === 'mesh.fs.readChunk'
        && purpose !== ''
        && (result as { eof?: boolean }).eof === true
      const alreadySyncedWrite = method === 'mesh.fs.writeOpen'
        && purpose !== ''
        && (result as { alreadySynced?: boolean }).alreadySynced === true
      if (audit !== 'never' && audit !== 'failure-only') {
        this.record(purpose, action, this.summaryOf(method, params), 'ok', undefined, startedAt, result)
      } else if (alreadySyncedWrite) {
        this.record(purpose, action, this.summaryOf(method, params), 'ok', undefined, startedAt, undefined,
          Number(params.totalBytes ?? 0))
      } else if (staged !== undefined && staged.purpose !== '') {
        this.record(staged.purpose, action, `mesh.fs.writeCommit(${staged.path.slice(0, 240)})`, 'ok', undefined, staged.startedAt, result)
      } else if (completedPull) {
        // Chunks stay silent, but the target still has to record that a whole
        // file left the device. The last chunk (`eof`) is the only terminal
        // point a pull has, so that is where its single row lands.
        this.record(purpose, action, this.summaryOf(method, params), 'ok', undefined, startedAt, undefined,
          (result as { size?: number }).size)
      }
      return result
    } catch (error) {
      const code = error instanceof RpcError ? error.code : 'IO_ERROR'
      const outcome = code === 'ANDROID_STORAGE_PERMISSION_DENIED'
        || code === 'ANDROID_STORAGE_RESTART_REQUIRED' ? 'permission_denied' : 'error'
      if (audit !== 'never') {
        this.record(purpose, action, this.summaryOf(method, params), outcome, code, startedAt)
      } else if (staged !== undefined && staged.purpose !== '') {
        this.record(staged.purpose, action, `mesh.fs.writeCommit(${staged.path.slice(0, 240)})`, outcome, code, staged.startedAt)
      }
      throw error
    }
  }

  private record(
    purpose: string, action: string, targetSummary: string,
    outcome: InboundFsAudit['outcome'], errorCode: string | undefined,
    startedAt: number, result?: unknown, bytesOverride?: number,
  ): void {
    if (this.options.audit === undefined) return
    const bytes = bytesOverride ?? (typeof result === 'object' && result !== null && 'bytes' in result
      ? Number((result as { bytes?: number }).bytes ?? 0)
      : undefined)
    this.options.audit({
      purpose, action, targetSummary, bytes, outcome, errorCode,
      durationMs: Math.round(performance.now() - startedAt),
    })
  }

  private summaryOf(method: FsMethod, params: Record<string, unknown>): string {
    const path = typeof params.path === 'string' ? params.path
      : typeof params.root === 'string' ? params.root
        : typeof params.fromPath === 'string' ? params.fromPath : ''
    return `${method}(${path.slice(0, 240)})`
  }

  private async dispatch(method: FsMethod, params: Record<string, unknown>, binaryPayload?: Uint8Array): Promise<unknown> {
    switch (method) {
      case 'mesh.fs.roots': return this.roots()
      case 'mesh.fs.list': return this.list(params as never)
      case 'mesh.fs.stat': return this.stat(params as never)
      case 'mesh.fs.search': return this.search(params as never)
      case 'mesh.fs.readText': return this.readText(params as never)
      case 'mesh.fs.readChunk': return this.readChunk(params as never)
      case 'mesh.fs.writeOpen': return this.writeOpen(params as never)
      case 'mesh.fs.writeChunk': return this.writeChunk(params as never, binaryPayload)
      case 'mesh.fs.writeCommit': return this.writeCommit(params as never)
      case 'mesh.fs.writeAbort': return this.writeAbort(params as never)
      case 'mesh.fs.mkdir': return this.mkdir(params as never)
      case 'mesh.fs.move': return this.move(params as never)
      case 'mesh.fs.delete': return this.remove(params as never)
      default: throw new RpcError('METHOD_NOT_FOUND', 'Unknown mesh.fs method.')
    }
  }

  private assertPath(path: string): string {
    const resolved = this.guard.resolve(path)
    assertAndroidStorage(resolved, this.options.platform)
    return resolved
  }

  private storageStatus(): AndroidStorageStatus {
    return androidStorageStatus(this.options.platform)
  }

  private roots(): {
    platform: string
    home: string
    receiveDir?: string
    roots: FsRoot[]
    storageStatus: AndroidStorageStatus
    storageHint?: string
  } {
    const h = process.env.HOME ?? process.env.USERPROFILE ?? '/root'
    const receiveDir = this.options.receiveDir?.().trim() ?? ''
    const candidates: Array<{ id: string; label: string; path: string; isDefaultReceiveDir?: boolean }> = this.options.platform === 'android'
      ? [
          ...(receiveDir !== '' ? [{ id: 'receive_dir', label: '文件互传默认接收目录', path: receiveDir, isDefaultReceiveDir: true }] : []),
          { id: 'sdcard', label: '内部共享存储', path: '/sdcard' },
          { id: 'download', label: '下载', path: '/sdcard/Download' },
          { id: 'dcim', label: '相册', path: '/sdcard/DCIM' },
          { id: 'screenshots', label: '截图', path: '/sdcard/Pictures/Screenshots' },
          { id: 'wechat', label: '微信文件', path: '/sdcard/Android/data/com.tencent.mm/MicroMsg/Download' },
          { id: 'qq', label: 'QQ 文件', path: '/sdcard/Android/data/com.tencent.mobileqq/Tencent/QQfile_recv' },
          { id: 'workspace', label: '默认工作区', path: '/root/workspace' },
        ]
      : [
          ...(receiveDir !== '' ? [{ id: 'receive_dir', label: '文件互传默认接收目录', path: receiveDir, isDefaultReceiveDir: true }] : []),
          { id: 'home', label: '用户主目录', path: h },
          { id: 'desktop', label: '桌面', path: join(h, 'Desktop') },
          { id: 'downloads', label: '下载', path: join(h, 'Downloads') },
          { id: 'documents', label: '文档', path: join(h, 'Documents') },
          ...(this.options.workspacePaths ?? []).map((path, i) => ({
            id: `workspace-${i}`, label: 'DSH 工作区', path,
          })),
          ...windowsDrives(),
        ]
    const status = this.storageStatus()
    const roots = candidates.map(root => {
      let exists = false
      let writable = false
      try {
        const info = statSync(root.path)
        exists = info.isDirectory()
        writable = exists && isWritable(root.path)
      } catch { /* missing root is reported as exists: false */ }
      return { ...root, exists, writable }
    })
    const hint = status === 'permission_denied'
      ? '手机端尚未开启「访问所有文件」系统权限，请先在手机端 dsh-Go 或系统设置中开启后再试。'
      : status === 'restart_required'
        ? '权限已开启，请在手机端重启引擎以挂载 /sdcard。'
        : undefined
    return {
      platform: this.options.platform,
      home: h,
      ...(receiveDir !== '' ? { receiveDir } : {}),
      roots,
      storageStatus: status,
      ...(hint === undefined ? {} : { storageHint: hint }),
    }
  }

  private list(params: {
    path: string; sort?: 'name' | 'mtime' | 'size'; order?: 'asc' | 'desc'
    includeHidden?: boolean; limit?: number; cursor?: number
  }): { path: string; entries: FsEntry[]; total: number; truncated: boolean } {
    const path = this.assertPath(params.path)
    const info = statSync(path)
    if (!info.isDirectory()) throw new RpcError('IO_ERROR', 'The target is not a directory.')
    const names = readdirSync(path)
    const entries: FsEntry[] = []
    for (const name of names) {
      if (!params.includeHidden && name.startsWith('.')) continue
      const child = join(path, name)
      try {
        const st = lstatSync(child)
        entries.push({
          name,
          path: child,
          type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
          ...(st.isFile() ? { size: st.size } : {}),
          mtimeMs: st.mtimeMs,
        })
      } catch { /* broken symlink: skip */ }
    }
    const sort = params.sort ?? 'name'
    const order = params.order ?? 'asc'
    entries.sort((a, b) => {
      const av = sort === 'name' ? a.name : sort === 'size' ? (a.size ?? 0) : (a.mtimeMs ?? 0)
      const bv = sort === 'name' ? b.name : sort === 'size' ? (b.size ?? 0) : (b.mtimeMs ?? 0)
      const cmp = typeof av === 'string' && typeof bv === 'string'
        ? av.localeCompare(bv) : Number(av) - Number(bv)
      return order === 'desc' ? -cmp : cmp
    })
    const cursor = params.cursor ?? 0
    const limit = params.limit ?? 500
    return {
      path,
      entries: entries.slice(cursor, cursor + limit),
      total: entries.length,
      truncated: cursor + limit < entries.length,
    }
  }

  private stat(params: { path: string }): {
    exists: boolean; path: string; type: 'file' | 'directory' | 'other'
    size: number; mtimeMs: number; mime?: string; isText: boolean; isImage: boolean
  } {
    const path = this.assertPath(params.path)
    try {
      const st = statSync(path)
      const kind = fileKind(basename(path))
      return {
        exists: true, path,
        type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
        size: st.size, mtimeMs: st.mtimeMs,
        ...(kind.mime === undefined ? {} : { mime: kind.mime }),
        isText: kind.isText && st.isFile(), isImage: kind.isImage && st.isFile(),
      }
    } catch {
      return {
        exists: false, path, type: 'other', size: 0, mtimeMs: 0,
        isText: false, isImage: false,
      }
    }
  }

  private search(params: {
    root: string; glob?: string; query?: string; maxResults?: number; maxDepth?: number
  }): { root: string; matches: Array<{ path: string; type: string; size?: number; mtimeMs?: number; line?: number; preview?: string }>; truncated: boolean } {
    const root = this.assertPath(params.root)
    if (params.glob === undefined && params.query === undefined) {
      throw new RpcError('INVALID_MESSAGE', 'A glob or content query is required.')
    }
    const pattern = params.glob === undefined ? undefined : globToRegExp(params.glob)
    const maxResults = Math.min(params.maxResults ?? 100, 500)
    const maxDepth = Math.min(params.maxDepth ?? 8, 20)
    const matches: Array<{ path: string; type: string; size?: number; mtimeMs?: number; line?: number; preview?: string }> = []
    let visited = 0
    let truncated = false
    const walk = (dir: string, depth: number): void => {
      if (matches.length >= maxResults || visited >= MAX_SEARCH_FILES) { truncated = true; return }
      if (depth > maxDepth) return
      let names: string[]
      try { names = readdirSync(dir) } catch { return }
      for (const name of names) {
        if (matches.length >= maxResults || visited >= MAX_SEARCH_FILES) { truncated = true; return }
        const child = join(dir, name)
        let st
        try { st = lstatSync(child) } catch { continue }
        visited += 1
        if (st.isDirectory()) {
          if (name.startsWith('.')) continue
          // A search root may sit above a protected directory (e.g. ~/Library
          // or %APPDATA%), so every descendant is re-checked, not just the
          // entry root. Otherwise `search(~/Library)` would read Keychains.
          if (!this.guard.allows(child)) continue
          walk(child, depth + 1)
          continue
        }
        if (!st.isFile()) continue
        if (!this.guard.allows(child)) continue
        const nameMatch = pattern === undefined || pattern.test(name)
        if (nameMatch && params.query === undefined) {
          matches.push({ path: child, type: 'file', size: st.size, mtimeMs: st.mtimeMs })
          continue
        }
        if (params.query !== undefined && st.size <= 8 * 1024 * 1024) {
          for (const hit of this.readTextLines(child, params.query)) {
            matches.push({ path: child, type: 'file', size: st.size, mtimeMs: st.mtimeMs, ...hit })
            if (matches.length >= maxResults) break
          }
        }
      }
    }
    walk(root, 0)
    return { root, matches, truncated }
  }

  private readTextLines(path: string, query: string): Array<{ line: number; preview: string }> {
    let text: string
    try { text = readFileSync(path, 'utf8') } catch { return [] }
    const needle = query.toLowerCase()
    const lines = text.split('\n')
    const hits: Array<{ line: number; preview: string }> = []
    for (let i = 0; i < lines.length && hits.length < 20; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({ line: i + 1, preview: lines[i].trim().slice(0, 240) })
      }
    }
    return hits
  }

  private readText(params: {
    path: string; startLine?: number; lineCount?: number; maxBytes?: number
  }): { path: string; text: string; startLine: number; endLine: number; totalLines: number; truncated: boolean; mtimeMs: number; size: number } {
    const path = this.assertPath(params.path)
    const st = statSync(path)
    if (!st.isFile()) throw new RpcError('IO_ERROR', 'The target is not a file.')
    const startLine = Math.max(1, params.startLine ?? 1)
    const lineCount = Math.min(params.lineCount ?? 200, 5000)
    const window = scanLines(path, startLine, lineCount)
    return {
      path,
      text: window.text,
      startLine,
      endLine: startLine - 1 + window.returned,
      totalLines: window.totalLines,
      truncated: window.totalLines > startLine - 1 + window.returned,
      mtimeMs: st.mtimeMs,
      size: st.size,
    }
  }

  private versionOf(path: string): string {
    const st = statSync(path)
    return createHash('sha256').update(`${st.size}:${st.mtimeMs}:${st.ino}`).digest('hex').slice(0, 32)
  }

  private readChunk(params: {
    path: string; offset: number; length: number; expectedVersion?: string
    compress?: boolean; binary?: boolean
  }): {
    path: string; version: string; size: number; offset: number
    dataBase64?: string; binaryPayload?: Uint8Array
    compressed?: 'none' | 'gzip'; uncompressedBytes?: number; eof: boolean
  } {
    const path = this.assertPath(params.path)
    const st = statSync(path)
    if (!st.isFile()) throw new RpcError('IO_ERROR', 'The target is not a file.')
    const version = this.versionOf(path)
    if (params.expectedVersion !== undefined && params.expectedVersion !== version) {
      throw new RpcError('IO_ERROR', 'The file changed during transfer; retry the read.')
    }
    const length = Math.min(params.length, FS_FAST_CHUNK_MAX_BYTES)
    const handle = openSync(path, 'r')
    const buffer = Buffer.alloc(Math.min(length, Math.max(0, st.size - params.offset)))
    try {
      if (buffer.length > 0) readSync(handle, buffer, 0, buffer.length, params.offset)
    } finally {
      closeSync(handle)
    }
    const eof = params.offset + buffer.length >= st.size
    const comp = params.compress === true ? smartCompress(buffer, basename(path)) : { payload: buffer, compressed: false }
    const compressed: 'none' | 'gzip' = comp.compressed ? 'gzip' : 'none'
    if (params.binary === true) {
      return {
        path, version, size: st.size, offset: params.offset,
        compressed,
        uncompressedBytes: buffer.length,
        eof,
        binaryPayload: new Uint8Array(comp.payload),
      }
    }
    return {
      path, version, size: st.size, offset: params.offset,
      dataBase64: comp.payload.toString('base64'),
      ...(params.compress === true ? { compressed, uncompressedBytes: buffer.length } : {}),
      eof,
    }
  }

  private maxBytes(): number {
    const mode = this.options.transportMode?.()
    return mode === 'Relay' ? RELAY_FILE_MAX_BYTES : DIRECT_FILE_MAX_BYTES
  }

  private writeOpen(params: {
    path: string; totalBytes: number; overwrite: boolean; createParents?: boolean
    sha256?: string; audit?: { purpose?: string }
  }): { uploadId: string; resolvedPath: string; existed: boolean; alreadySynced?: boolean } {
    const path = this.assertPath(params.path)
    if (params.totalBytes > this.maxBytes()) {
      throw new RpcError('FILE_TOO_LARGE', 'The file exceeds the current transport limit.')
    }
    const existed = existsSync(path)
    if (existed && !params.overwrite) {
      throw new RpcError('ALREADY_EXISTS', 'The target path already exists.', { path })
    }
    if (existed && params.overwrite && typeof params.sha256 === 'string') {
      try {
        const st = statSync(path)
        if (st.isFile() && st.size === params.totalBytes && sha256File(path).sha256 === params.sha256) {
          return { uploadId: '', resolvedPath: path, existed: true, alreadySynced: true }
        }
      } catch {
        // Fall through to full transfer if stat/hash fails.
      }
    }
    if (params.createParents === true) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // Stage beside the target inside the same resolved directory, so a symlink
    // swap after open cannot redirect the final rename outside it.
    const tempPath = join(dirname(path), `.dsh-mesh-tmp-${randomUUID()}`)
    const handle = openSync(tempPath, 'wx', 0o600)
    const upload: Upload = {
      id: randomUUID(), path, tempPath, totalBytes: params.totalBytes,
      received: 0, ranges: new Map(), expectedSha256: params.sha256,
      overwrite: params.overwrite, existed, handle,
      createdAt: Date.now(),
      purpose: (params.audit as { purpose?: string } | undefined)?.purpose ?? '',
      startedAt: performance.now(),
    }
    this.uploads.set(upload.id, upload)
    return { uploadId: upload.id, resolvedPath: path, existed }
  }

  private writeChunk(
    params: {
      uploadId: string; offset: number; dataBase64?: string
      compressed?: 'none' | 'gzip'; uncompressedBytes?: number
    },
    binaryPayload?: Uint8Array,
  ): { receivedBytes: number } {
    const upload = this.uploads.get(params.uploadId)
    if (upload === undefined) throw new RpcError('INVALID_MESSAGE', 'Unknown upload id.')
    let raw: Buffer
    if (binaryPayload !== undefined) {
      raw = Buffer.from(binaryPayload.buffer, binaryPayload.byteOffset, binaryPayload.byteLength)
    } else if (typeof params.dataBase64 === 'string') {
      raw = Buffer.from(params.dataBase64, 'base64')
      if (raw.toString('base64') !== params.dataBase64) {
        throw new RpcError('INVALID_MESSAGE', 'Malformed base64 chunk.')
      }
    } else {
      throw new RpcError('INVALID_MESSAGE', 'Missing chunk payload.')
    }
    let data: Buffer
    if (params.compressed === 'gzip') {
      try {
        data = gunzipSync(raw, { maxOutputLength: FS_FAST_CHUNK_MAX_BYTES })
      } catch {
        throw new RpcError('INVALID_MESSAGE', 'Malformed gzip chunk.')
      }
    } else {
      data = raw
    }
    if (params.uncompressedBytes !== undefined && data.length !== params.uncompressedBytes) {
      throw new RpcError('INVALID_MESSAGE', 'Chunk uncompressed size mismatch.')
    }
    if (upload.totalBytes === 0 && params.offset === 0 && data.length === 0) {
      return { receivedBytes: 0 }
    }
    if (data.length === 0) {
      throw new RpcError('INVALID_MESSAGE', 'Empty chunk for non-empty upload.')
    }
    if (params.offset < 0 || params.offset + data.length > upload.totalBytes) {
      throw new RpcError('INVALID_MESSAGE', 'Chunk exceeds the declared total size.')
    }
    const end = params.offset + data.length
    for (const [start, len] of upload.ranges) {
      if (params.offset < start + len && end > start) {
        throw new RpcError('INVALID_MESSAGE', 'Chunk overlaps an already received range.')
      }
    }
    writeSync(upload.handle, data, 0, data.length, params.offset)
    upload.ranges.set(params.offset, data.length)
    upload.received += data.length
    return { receivedBytes: upload.received }
  }

  private writeCommit(params: { uploadId: string; expectedSha256?: string }): { path: string; bytes: number; mtimeMs: number; overwritten: boolean } {
    const upload = this.uploads.get(params.uploadId)
    if (upload === undefined) throw new RpcError('INVALID_MESSAGE', 'Unknown upload id.')
    this.uploads.delete(params.uploadId)
    try {
      closeSync(upload.handle)
      if (upload.received !== upload.totalBytes) {
        throw new RpcError('INVALID_MESSAGE', 'The upload is incomplete.')
      }
      if (upload.totalBytes > 0) {
        const sorted = [...upload.ranges.entries()].sort((a, b) => a[0] - b[0])
        let cursor = 0
        for (const [start, len] of sorted) {
          if (start !== cursor) {
            throw new RpcError('INVALID_MESSAGE', 'The upload contains gaps.')
          }
          cursor += len
        }
        if (cursor !== upload.totalBytes) {
          throw new RpcError('INVALID_MESSAGE', 'The upload is incomplete.')
        }
      }
      const expectedSha256 = params.expectedSha256 ?? upload.expectedSha256
      if (expectedSha256 !== undefined) {
        const actualSha256 = sha256File(upload.tempPath).sha256
        if (actualSha256 !== expectedSha256) {
          throw new RpcError('CHECKSUM_MISMATCH', 'The uploaded file checksum does not match.')
        }
      }
      if (!upload.overwrite && existsSync(upload.path)) {
        throw new RpcError('ALREADY_EXISTS', 'The target path already exists.', { path: upload.path })
      }
      renameSync(upload.tempPath, upload.path)
      const st = statSync(upload.path)
      return { path: upload.path, bytes: st.size, mtimeMs: st.mtimeMs, overwritten: upload.existed }
    } catch (error) {
      try { rmSync(upload.tempPath, { force: true }) } catch { /* best effort */ }
      if (error instanceof RpcError) throw error
      throw new RpcError('IO_ERROR', 'The write could not be committed.')
    }
  }

  private writeAbort(params: { uploadId: string }): { ok: true } {
    const upload = this.uploads.get(params.uploadId)
    if (upload !== undefined) {
      this.uploads.delete(params.uploadId)
      try { closeSync(upload.handle) } catch { /* already closed */ }
      try { rmSync(upload.tempPath, { force: true }) } catch { /* best effort */ }
    }
    return { ok: true }
  }

  private mkdir(params: { path: string; recursive?: boolean }): { path: string; created: boolean } {
    const path = this.assertPath(params.path)
    if (existsSync(path)) return { path, created: false }
    mkdirSync(path, { recursive: params.recursive ?? false, mode: 0o700 })
    return { path, created: true }
  }

  private move(params: { fromPath: string; toPath: string; overwrite: boolean }): { fromPath: string; toPath: string; overwritten: boolean } {
    const { from, to } = this.guard.resolvePair(params.fromPath, params.toPath)
    assertAndroidStorage(from, this.options.platform)
    assertAndroidStorage(to, this.options.platform)
    if (!existsSync(from)) throw new RpcError('NOT_FOUND', 'The source path does not exist.')
    const overwritten = existsSync(to)
    if (overwritten && !params.overwrite) {
      throw new RpcError('ALREADY_EXISTS', 'The destination path already exists.', { path: to })
    }
    renameSync(from, to)
    return { fromPath: from, toPath: to, overwritten }
  }

  private remove(params: { path: string; recursive?: boolean }): { path: string; deleted: true } {
    const path = this.assertPath(params.path)
    if (!isDeletableRoot(path)) {
      // A recursive delete of `/`, a drive root, the home directory or the
      // shared-storage root would destroy the device; no confirmation card can
      // make that safe, so it is refused outright.
      throw new RpcError('SENSITIVE_PATH_DENIED', 'Refusing to delete a filesystem or home root.')
    }
    if (!existsSync(path)) throw new RpcError('NOT_FOUND', 'The target path does not exist.')
    rmSync(path, { recursive: params.recursive ?? false, force: false })
    return { path, deleted: true }
  }

  private expire(): void {
    const now = Date.now()
    for (const [id, upload] of this.uploads) {
      if (now - upload.createdAt > UPLOAD_TTL_MS) {
        this.uploads.delete(id)
        try { closeSync(upload.handle) } catch { /* already closed */ }
        try { rmSync(upload.tempPath, { force: true }) } catch { /* best effort */ }
      }
    }
  }
}

/**
 * How a method lands in the audit log (TD-7).
 *
 * - `always`: one row per user-visible operation.
 * - `failure-only`: the row only appears when the step is rejected (a failed
 *   pre-flight `stat` or `writeOpen` is evidence worth keeping; a successful
 *   probe is not, because the following call logs the real operation).
 * - `never`: per-chunk plumbing that would otherwise flood the 500-row window.
 *   `writeCommit` is `never` for its params (it has no `audit` field) but is
 *   still logged from the staged upload's purpose.
 */
type AuditMode = 'always' | 'failure-only' | 'never'

function auditMode(method: FsMethod): AuditMode {
  switch (method) {
    case 'mesh.fs.readChunk':
    case 'mesh.fs.writeChunk':
    case 'mesh.fs.writeAbort':
      return 'never'
    case 'mesh.fs.stat':
    case 'mesh.fs.writeOpen':
    case 'mesh.fs.writeCommit':
      return 'failure-only'
    default:
      return 'always'
  }
}

/**
 * Read a window of lines out of a file of any size.
 *
 * The previous implementation read the first 512 KiB and split that, so a
 * `startLine` past the cut returned nothing and a truncated UTF-8 sequence at
 * the boundary produced a replacement char. This scans in bounded blocks,
 * only decoding complete lines, and counts the remaining lines so the caller
 * can still report `totalLines` without loading the file.
 */
function scanLines(
  path: string, startLine: number, lineCount: number,
): { text: string; returned: number; totalLines: number } {
  const BLOCK = 64 * 1024
  const MAX_LINE_BYTES = 2 * 1024 * 1024
  const handle = openSync(path, 'r')
  const buffer = Buffer.alloc(BLOCK)
  const wanted: string[] = []
  let totalLines = 0
  let currentLine = 1
  let carry: Buffer = Buffer.alloc(0)
  try {
    for (;;) {
      const read = readSync(handle, buffer, 0, BLOCK, null)
      if (read === 0) break
      let chunk = read === BLOCK ? buffer : buffer.subarray(0, read)
      if (carry.length > 0) chunk = Buffer.concat([carry, chunk])
      // Keep any trailing partial line (and a splittable multi-byte char) for
      // the next block so decoded text is never cut mid-character.
      const lastNewline = chunk.lastIndexOf(0x0a)
      if (lastNewline === -1) {
        if (chunk.length > MAX_LINE_BYTES) {
          throw new RpcError('IO_ERROR', 'Line exceeds maximum readable length.')
        }
        carry = Buffer.from(chunk)
        continue
      }
      carry = Buffer.from(chunk.subarray(lastNewline + 1))
      if (carry.length > MAX_LINE_BYTES) {
        throw new RpcError('IO_ERROR', 'Line exceeds maximum readable length.')
      }
      const lines = chunk.subarray(0, lastNewline).toString('utf8').split('\n')
      for (const line of lines) {
        if (currentLine >= startLine && wanted.length < lineCount) wanted.push(line)
        totalLines += 1
        currentLine += 1
      }
    }
    if (carry.length > 0) {
      if (currentLine >= startLine && wanted.length < lineCount) wanted.push(carry.toString('utf8'))
      totalLines += 1
    }
  } finally {
    closeSync(handle)
  }
  return { text: wanted.join('\n'), returned: wanted.length, totalLines }
}

/** Filesystem roots, drive roots, the home directory and /sdcard itself. */
function isDeletableRoot(path: string): boolean {
  const resolved = resolve(path)
  const parsed = parse(resolved)
  if (resolved === parsed.root) return false
  const home = process.env.HOME ?? process.env.USERPROFILE
  if (home !== undefined && resolve(home) === resolved) return false
  // Android: /sdcard and /storage are the shared-storage mounts themselves.
  if (/^\/sdcard$/i.test(resolved) || /^\/storage$/i.test(resolved)) return false
  return true
}

function isWritable(path: string): boolean {
  try {
    // access(W_OK) is advisory but never touches the directory: creating a
    // probe file would fire filesystem watchers and, on macOS, can trigger the
    // TCC prompt for Desktop/Documents/Downloads just by listing roots.
    accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function windowsDrives(): Array<{ id: string; label: string; path: string }> {
  if (process.platform !== 'win32') return []
  const drives: Array<{ id: string; label: string; path: string }> = []
  for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
    const letter = String.fromCharCode(code)
    const path = `${letter}:\\`
    if (existsSync(path)) drives.push({ id: `drive-${letter.toLowerCase()}`, label: `磁盘 ${letter}:`, path })
  }
  return drives
}

/** Convert a simple glob (`*`, `?`, `**`) to a RegExp on the basename. */
export function globToRegExp(glob: string): RegExp {
  const parts = glob.split('**')
  const escaped = parts.map(part => part
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/\\\\]*')
    .replace(/\?/g, '[^/\\\\]'))
  return new RegExp(`^${escaped.join('.*')}$`, 'i')
}
