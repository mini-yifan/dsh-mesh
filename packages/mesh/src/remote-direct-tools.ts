/**
 * Model tools for the Direct FS & Exec fast path (design doc §3.2).
 *
 * These tools run on the initiator's floating-orb Agent. They never wake a
 * background Agent on the target device, so only the initiating conversation
 * spends LLM tokens. Read-only calls are silent; writes/overwrites/deletes and
 * any non-whitelisted command auto-allow when the session runs in the
 * `danger-full-access` permission preset, and otherwise go through
 * `ctx.approval.request` first (fail closed when no responder is attached).
 * Every call still enforces sensitive-path denials, requires a mandatory
 * `purpose`, and writes an outbound audit entry; the target Host writes the
 * inbound one.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, posix, win32 } from 'node:path'
import {
  DIRECT_FILE_MAX_BYTES, DIRECT_FS_FAST_CAPABILITY, FS_CHUNK_BYTES,
  FS_FAST_CHUNK_MAX_BYTES, FS_RELAY_FAST_CHUNK_BYTES, IMAGE_READ_MAX_BYTES,
  RELAY_FILE_MAX_BYTES, DATA_BOUNDARY_PREFIX, assertNotSensitiveCommand,
  readFileSlice, sha256File, smartCompress, type FsMethod,
} from 'ds-harness-remote/internal'
import { classifyCommand, redactCommand } from './command-policy.js'
import type { MeshAuditInput, MeshAuditEntry } from './audit-log.js'
import type { MeshService } from './service.js'
import type { MeshNode } from './types.js'

export const name = 'tool-remote-direct-tools'
export const inject = ['tools']

export const REMOTE_FS_ROOTS = 'remote_fs_roots'
export const REMOTE_FS_LIST = 'remote_fs_list'
export const REMOTE_FS_SEARCH = 'remote_fs_search'
export const REMOTE_FS_READ = 'remote_fs_read'
export const REMOTE_FS_WRITE = 'remote_fs_write'
export const REMOTE_FS_MANAGE = 'remote_fs_manage'
export const REMOTE_FS_COPY = 'remote_fs_copy'
export const REMOTE_EXEC = 'remote_exec'

type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

interface ApprovalParams {
  reason: string
  displayReason: { 'zh-CN': string; en: string }
}

interface SessionEventLike {
  type?: string
  data?: unknown
}

interface SessionLike {
  seq?: number
  eventAt?(seq: number): SessionEventLike | undefined
}

interface AgentLike {
  id?: string
  session?: unknown
}

interface PermissionPresetServiceLike {
  current?(session: unknown): string
}

interface ToolRunLike {
  agent?: AgentLike
  callId?: string
  signal?: AbortSignal
}

interface AttachmentStoreLike {
  saveImages(inputs: Array<{ data: Uint8Array; mediaType: string; name?: string }>): Promise<Array<{
    attachmentId: string; mediaType: string; bytes: number; width: number; height: number
    name?: string
  }>>
}

interface ApprovalServiceLike {
  request(request: {
    agent: unknown
    toolName: string
    callId?: string
    reason?: string
    displayReason?: { 'zh-CN': string; en: string }
    signal?: AbortSignal
  }): Promise<ApprovalOutcome>
}

const purposeSchema = {
  type: 'string', required: true,
  description: 'Why this call is being made (1–160 chars). Shown in the confirmation card and both audit logs, e.g. 「查找手机昨日截图以识别订单号」.',
} as const

const deviceSchema = {
  type: 'string', required: true,
  description: 'Target device name or nodeId (or "local" for the current device). Prefer remote_fs_roots first when the path is unknown.',
} as const

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function normalizePurpose(args: Record<string, unknown>): string {
  const purpose = text(args.purpose).trim().slice(0, 160)
  if (purpose === '') throw new Error('purpose must be a non-empty string (1–160 chars)')
  return purpose
}

function dataHeader(deviceName: string): string {
  return `${DATA_BOUNDARY_PREFIX(deviceName)}\n`
}

export function apply(ctx: Context): void {
  const mesh = ctx.get('mesh', false) as MeshService | undefined
  const approval = ctx.get('approval', false) as ApprovalServiceLike | undefined
  const permissionPresets = ctx.get('permissionPresets', false) as PermissionPresetServiceLike | undefined
  const attachments = ctx.get('attachments', false) as AttachmentStoreLike | undefined

  const nodeFor = (device: string): { node: MeshNode; local: boolean } => {
    const normalized = device.trim()
    if (normalized === 'local' || normalized === '') {
      return { node: mesh!.nodes().find(n => n.self === true)!, local: true }
    }
    const nodes = mesh!.nodes()
    const node = nodes.find(n => n.name === normalized || n.nodeId === normalized)
    if (node === undefined) throw new Error(`device_not_found: ${normalized}`)
    return { node, local: node.self === true }
  }

  /** Map an unknown device string to a friendly error. */
  const resolveTarget = (device: string): MeshNode => {
    if (mesh === undefined) throw new Error('mesh_unavailable')
    return nodeFor(device).node
  }

  /** Translate an RPC error code into a stable tool-level reason. */
  const toolError = (error: unknown): string => {
    const code = error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string'
      ? (error as { code: string }).code
      : (error instanceof Error ? error.message : 'unknown_error')
    if (code === 'METHOD_NOT_FOUND' || code === 'FEATURE_NOT_SUPPORTED') return 'CAPABILITY_NOT_SUPPORTED'
    if (code === 'ANDROID_STORAGE_PERMISSION_DENIED') return 'ANDROID_STORAGE_PERMISSION_DENIED'
    if (code === 'ANDROID_STORAGE_RESTART_REQUIRED') return 'ANDROID_STORAGE_RESTART_REQUIRED'
    if (code === 'SENSITIVE_PATH_DENIED') return 'SENSITIVE_PATH_DENIED'
    if (code === 'USER_REJECTED') return 'USER_REJECTED'
    if (code === 'APPROVAL_UNAVAILABLE') return 'APPROVAL_UNAVAILABLE'
    return code
  }

  const auditOut = (input: Omit<MeshAuditInput, 'direction' | 'localDeviceName' | 'peerNodeId' | 'peerDeviceName' | 'actor'> & {
    node: MeshNode
  }): MeshAuditEntry => {
    const { node, ...rest } = input
    return mesh!.recordOutboundAudit({
      ...rest,
      localDeviceName: mesh!.nodes().find(n => n.self === true)?.name ?? 'local',
      peerNodeId: node.nodeId,
      peerDeviceName: node.name,
      actor: 'orb-agent',
    })
  }

  /** Wrap a call with outbound audit + error translation. */
  const withAudit = async <T>(
    node: MeshNode, purpose: string, kind: MeshAuditInput['kind'], action: string,
    targetSummary: string, approvalValue: MeshAuditInput['approval'],
    run: () => Promise<T>, bytes?: number,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: string }> => {
    const startedAt = Date.now()
    try {
      const value = await run()
      auditOut({
        node, purpose, kind, action, targetSummary, approval: approvalValue, outcome: 'ok',
        ...(bytes === undefined ? {} : { bytes }), durationMs: Date.now() - startedAt,
      })
      return { ok: true, value }
    } catch (error) {
      const reason = toolError(error)
      auditOut({
        node, purpose, kind, action, targetSummary, approval: approvalValue,
        outcome: reason === 'ANDROID_STORAGE_PERMISSION_DENIED' || reason === 'ANDROID_STORAGE_RESTART_REQUIRED'
          ? 'permission_denied' : 'error',
        errorCode: reason, durationMs: Date.now() - startedAt,
      })
      return { ok: false, reason }
    }
  }

  /**
   * Whether the calling session runs under `danger-full-access`.
   *
   * DSH's `danger-full-access` preset sets `approval/policy: "never"`, which
   * makes `dsh-user-approval` reject every prompt in 0 ms rather than allowing
   * it. Prefer `permissionPresets.current(session)` when mounted; otherwise
   * inspect `sandbox/mode` (and `permission/preset` as tie-breaker) directly
   * and NEVER trust `approval/policy: "never"` alone (so read-only unattended
   * sessions stay fail-closed).
   */
  const isDangerFullAccess = (exec: ToolRunLike): boolean => {
    const session = exec.agent?.session as SessionLike | undefined
    if (session === undefined || session === null) return false
    if (typeof permissionPresets?.current === 'function') {
      try {
        return permissionPresets.current(session) === 'danger-full-access'
      } catch {
        // Fall through to durable session event scan if projection lookup fails.
      }
    }
    if (typeof session.seq === 'number' && typeof session.eventAt === 'function') {
      let latestSandbox: string | undefined
      let latestPreset: string | undefined
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt(seq)
        const data = event?.data as Record<string, unknown> | undefined
        if (latestSandbox === undefined && event?.type === 'sandbox/mode' && typeof data?.mode === 'string') {
          latestSandbox = data.mode
        } else if (latestPreset === undefined && event?.type === 'permission/preset' && typeof data?.preset === 'string') {
          latestPreset = data.preset
        }
        if (latestSandbox !== undefined && latestPreset !== undefined) break
      }
      return latestSandbox !== undefined ? latestSandbox === 'danger-full-access' : latestPreset === 'danger-full-access'
    }
    return false
  }

  /**
   * Auto-allow in `danger-full-access` (keeping audit logs and sensitive-path
   * checks intact); otherwise ask the user and allow only `'allowed-once'`
   * (TD-2 fail-closed).
   */
  const askApproval = async (
    toolName: string, params: ApprovalParams, exec: ToolRunLike,
  ): Promise<{ allowed: boolean; outcome: ApprovalOutcome }> => {
    if (isDangerFullAccess(exec)) {
      return { allowed: true, outcome: 'allowed-once' }
    }
    if (approval === undefined || exec.agent === undefined) {
      return { allowed: false, outcome: 'unavailable' }
    }
    try {
      const outcome = await approval.request({
        agent: exec.agent,
        toolName,
        ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        reason: params.reason,
        displayReason: params.displayReason,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
      return { allowed: outcome === 'allowed-once', outcome }
    } catch {
      return { allowed: false, outcome: 'unavailable' }
    }
  }

  const approvalCard = (fields: {
    title: string
    purpose: string
    device: string
    operation: string
    target: string
    extra?: string
  }): ApprovalParams => {
    const zh = [
      `任务：${fields.purpose}`,
      `目标设备：${fields.device}`,
      `操作：${fields.operation}`,
      `对象：${fields.target}`,
      ...(fields.extra === undefined ? [] : [fields.extra]),
    ].join('\n')
    const en = [
      `Task: ${fields.purpose}`,
      `Target device: ${fields.device}`,
      `Operation: ${fields.operation}`,
      `Target: ${fields.target}`,
      ...(fields.extra === undefined ? [] : [fields.extra]),
    ].join('\n')
    return {
      reason: `${fields.title}: ${fields.target}`,
      displayReason: { 'zh-CN': zh, en },
    }
  }

  const callFs = (
    node: MeshNode, method: FsMethod, params: unknown, signal?: AbortSignal, binaryPayload?: Uint8Array,
  ): Promise<unknown> =>
    node.self === true
      ? localFs(method, params, binaryPayload)
      : (binaryPayload !== undefined
          ? mesh!.fsCall(node.nodeId, method, params, signal, binaryPayload)
          : mesh!.fsCall(node.nodeId, method, params, signal))

  const localFs = async (method: FsMethod, params: unknown, binaryPayload?: Uint8Array): Promise<unknown> => {
    // Local calls go through the same Host bridges via a dedicated local RPC
    // helper exposed by MeshService; on a single-device setup the tool still
    // answers with the same structured result.
    return binaryPayload !== undefined
      ? await mesh!.localFsCall(method, params, binaryPayload)
      : await mesh!.localFsCall(method, params)
  }

  const callExec = (node: MeshNode, params: unknown, signal?: AbortSignal): Promise<unknown> =>
    node.self === true ? mesh!.localExecCall(params) : mesh!.execCall(node.nodeId, params, signal)

  const isFastPeer = async (node: MeshNode): Promise<boolean> => {
    if (node.self === true) return true
    if (typeof (mesh as { peerHasCapability?: unknown }).peerHasCapability !== 'function') return false
    return await (mesh as { peerHasCapability: (id: string, cap: string) => Promise<boolean> })
      .peerHasCapability(node.nodeId, DIRECT_FS_FAST_CAPABILITY)
  }

  /** Run async tasks with a bounded sliding window (leaving headroom for live RPCs). */
  const runWindow = async <T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> => {
    let next = 0
    let firstError: unknown
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        if (firstError !== undefined) return
        const idx = next
        next += 1
        if (idx >= items.length) return
        try {
          await worker(items[idx]!)
        } catch (error) {
          firstError ??= error
          return
        }
      }
    })
    await Promise.all(workers)
    if (firstError !== undefined) throw firstError
  }

  /** Read one file from a device in 128 KiB chunks into a Buffer. */
  const readAllBytes = async (
    node: MeshNode, path: string, purpose: string, signal?: AbortSignal, maxBytes = DIRECT_FILE_MAX_BYTES,
  ): Promise<Buffer> => {
    const first = await callFs(node, 'mesh.fs.stat', { path, audit: { purpose } }, signal) as {
      exists: boolean; size: number; isImage: boolean
    }
    if (!first.exists) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
    if (first.size > maxBytes) throw Object.assign(new Error('FILE_TOO_LARGE'), { code: 'FILE_TOO_LARGE' })
    const chunks: Buffer[] = []
    let offset = 0
    let version: string | undefined
    while (offset < first.size) {
      const chunk = await callFs(node, 'mesh.fs.readChunk', {
        path, offset, length: FS_CHUNK_BYTES,
        ...(version === undefined ? {} : { expectedVersion: version }),
        audit: { purpose },
      }, signal) as { version: string; dataBase64: string; eof: boolean }
      version = chunk.version
      const data = Buffer.from(chunk.dataBase64, 'base64')
      if (data.length === 0) break
      chunks.push(data)
      offset += data.length
      if (chunk.eof) break
    }
    return Buffer.concat(chunks)
  }

  /**
   * Run a pre-flight probe. A failure is a real failed operation (device
   * offline, sensitive path, missing Android storage, old peer) and must be
   * audited and translated; a success is not logged here because the operation
   * that follows writes the single row for this task.
   */
  const withProbeAudit = async <T>(
    node: MeshNode, purpose: string, kind: MeshAuditInput['kind'], action: string,
    targetSummary: string, run: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: string }> => {
    try {
      return { ok: true, value: await run() }
    } catch (error) {
      const reason = toolError(error)
      auditOut({
        node, purpose, kind, action, targetSummary, approval: 'auto_readonly',
        outcome: reason === 'ANDROID_STORAGE_PERMISSION_DENIED' || reason === 'ANDROID_STORAGE_RESTART_REQUIRED'
          ? 'permission_denied' : 'error',
        errorCode: reason,
      })
      return { ok: false, reason }
    }
  }

  /** Stat a file, translating transport failures into the same stable reasons
   * the RPC path produces. Used for pre-flight checks that must not escape as
   * raw exceptions. */
  const statOrThrow = async (
    node: MeshNode, path: string, purpose: string, signal?: AbortSignal,
  ): Promise<{ exists: boolean; size: number; mtimeMs: number; isImage: boolean; type?: 'file' | 'directory' | 'other' }> => {
    try {
      return await callFs(node, 'mesh.fs.stat', { path, audit: { purpose } }, signal) as {
        exists: boolean; size: number; mtimeMs: number; isImage: boolean; type?: 'file' | 'directory' | 'other'
      }
    } catch (error) {
      throw Object.assign(new Error(toolError(error)), { code: toolError(error) })
    }
  }

  /**
   * Stream B → C without buffering the whole file on the initiator (TD-4).
   *
   * `limit` is resolved by the caller from every leg's transport mode: a
   * relayed hop caps at 100 MiB (matching backup), a verified direct hop at
   * 500 MiB. When the destination supports `mesh.fs.fast.v1`, uses a bounded
   * sliding window of 4 parallel binary (`"DSHB"`) + smart-gzip chunks with
   * SHA-256 instant dedup & commit verification; otherwise falls back to the
   * legacy sequential 128 KiB Base64 loop.
   */
  const pump = async (
    from: MeshNode, fromPath: string, to: MeshNode, toPath: string,
    purpose: string, overwrite: boolean, limit: number, direct: boolean, signal?: AbortSignal,
  ): Promise<number> => {
    const stat = await statOrThrow(from, fromPath, purpose, signal)
    if (!stat.exists) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
    if (stat.size > limit) throw Object.assign(new Error('FILE_TOO_LARGE'), { code: 'FILE_TOO_LARGE' })

    const [fromFast, toFast] = await Promise.all([isFastPeer(from), isFastPeer(to)])
    if (!toFast) {
      const opened = await callFs(to, 'mesh.fs.writeOpen', {
        path: toPath, totalBytes: stat.size, overwrite, createParents: true, audit: { purpose },
      }, signal) as { uploadId: string }
      try {
        let offset = 0
        let version: string | undefined
        while (offset < stat.size) {
          const chunk = await callFs(from, 'mesh.fs.readChunk', {
            path: fromPath, offset, length: FS_CHUNK_BYTES,
            ...(version === undefined ? {} : { expectedVersion: version }),
            audit: { purpose },
          }, signal) as { version: string; dataBase64: string; eof: boolean }
          version = chunk.version
          if (chunk.dataBase64 !== '') {
            await callFs(to, 'mesh.fs.writeChunk', {
              uploadId: opened.uploadId, offset, dataBase64: chunk.dataBase64,
            }, signal)
          }
          const bytes = Buffer.from(chunk.dataBase64, 'base64').length
          if (bytes === 0) break
          offset += bytes
          if (chunk.eof) break
        }
        await callFs(to, 'mesh.fs.writeCommit', { uploadId: opened.uploadId }, signal)
        return offset
      } catch (error) {
        await callFs(to, 'mesh.fs.writeAbort', { uploadId: opened.uploadId }, signal).catch(() => undefined)
        throw error
      }
    }

    const useLocalFile = from.self === true && existsSync(fromPath)
    const sourceSha256 = useLocalFile ? sha256File(fromPath).sha256 : undefined
    const opened = await callFs(to, 'mesh.fs.writeOpen', {
      path: toPath, totalBytes: stat.size, overwrite, createParents: true,
      ...(sourceSha256 === undefined ? {} : { sha256: sourceSha256 }),
      audit: { purpose },
    }, signal) as { uploadId: string; alreadySynced?: boolean }
    if (opened.alreadySynced === true) return stat.size

    const chunkSize = fromFast
      ? (direct ? FS_FAST_CHUNK_MAX_BYTES : FS_RELAY_FAST_CHUNK_BYTES)
      : FS_CHUNK_BYTES
    const MAX_WINDOW = 4
    try {
      if (stat.size === 0) {
        await callFs(to, 'mesh.fs.writeCommit', {
          uploadId: opened.uploadId,
          ...(sourceSha256 === undefined ? {} : { expectedSha256: sourceSha256 }),
        }, signal)
        return 0
      }

      if (useLocalFile) {
        const tasks: Array<{ offset: number; length: number }> = []
        for (let offset = 0; offset < stat.size; offset += chunkSize) {
          tasks.push({ offset, length: Math.min(chunkSize, stat.size - offset) })
        }
        const fileName = basename(fromPath)
        await runWindow(tasks, MAX_WINDOW, async task => {
          signal?.throwIfAborted()
          const raw = readFileSlice(fromPath, task.offset, task.length)
          const comp = smartCompress(raw, fileName)
          await callFs(
            to,
            'mesh.fs.writeChunk',
            {
              uploadId: opened.uploadId,
              offset: task.offset,
              compressed: comp.compressed ? 'gzip' : 'none',
              uncompressedBytes: raw.length,
            },
            signal,
            new Uint8Array(comp.payload),
          )
        })
      } else {
        const readAndWrite = async (offset: number, length: number, expectedVersion?: string) => {
          signal?.throwIfAborted()
          const chunk = await callFs(from, 'mesh.fs.readChunk', {
            path: fromPath, offset, length,
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            ...(fromFast ? { compress: true, binary: true } : {}),
            audit: { purpose },
          }, signal) as {
            version: string
            dataBase64?: string
            binaryPayload?: Uint8Array
            compressed?: 'none' | 'gzip'
            uncompressedBytes?: number
          }
          const wire = chunk.binaryPayload instanceof Uint8Array
            ? chunk.binaryPayload
            : new Uint8Array(Buffer.from(chunk.dataBase64 ?? '', 'base64'))
          await callFs(
            to,
            'mesh.fs.writeChunk',
            {
              uploadId: opened.uploadId,
              offset,
              ...(chunk.compressed ? { compressed: chunk.compressed } : {}),
              ...(chunk.uncompressedBytes !== undefined ? { uncompressedBytes: chunk.uncompressedBytes } : {}),
            },
            signal,
            wire,
          )
          return chunk.version
        }
        // Fetch chunk 0 first to lock expectedVersion for concurrent range reads.
        const firstLen = Math.min(chunkSize, stat.size)
        const version = await readAndWrite(0, firstLen)
        const rest: Array<{ offset: number; length: number }> = []
        for (let offset = firstLen; offset < stat.size; offset += chunkSize) {
          rest.push({ offset, length: Math.min(chunkSize, stat.size - offset) })
        }
        if (rest.length > 0) {
          await runWindow(rest, MAX_WINDOW, async task => {
            await readAndWrite(task.offset, task.length, version)
          })
        }
      }

      await callFs(to, 'mesh.fs.writeCommit', {
        uploadId: opened.uploadId,
        ...(sourceSha256 === undefined ? {} : { expectedSha256: sourceSha256 }),
      }, signal)
      return stat.size
    } catch (error) {
      await callFs(to, 'mesh.fs.writeAbort', { uploadId: opened.uploadId }, signal).catch(() => undefined)
      throw error
    }
  }

  // ---------------------------------------------------------------- roots
  ctx.tools.register(defineTool({
    name: REMOTE_FS_ROOTS,
    description: 'Discover the target device’s common directories (including its configured default file-transfer `receiveDir`, Desktop/Downloads/Documents/drives, or phone /sdcard/DCIM/Screenshots) and Android storage permission status. Read-only, no confirmation. Call this first when unsure of a path.',
    parameters: { device: deviceSchema, purpose: purposeSchema },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, roots: { type: 'array' } } },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${dataHeader(text(value.device))}${JSON.stringify(value.roots)}`
          : `remote_fs_roots failed: ${text(value.reason)}`,
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: 'Remote FS roots', kind: 'read', rawInput: { device: text(args.device), purpose: text(args.purpose) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      const result = await withAudit(node, purpose, 'fs_read', 'roots', `roots(${node.name})`, 'auto_readonly', async () =>
        await callFs(node, 'mesh.fs.roots', { audit: { purpose } }, exec.signal) as Record<string, unknown>)
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, device: node.name, ...(result.value as object) }
    },
  }))

  // ---------------------------------------------------------------- list
  ctx.tools.register(defineTool({
    name: REMOTE_FS_LIST,
    description: 'List a directory on another online device (name/type/size/mtime, sortable). Read-only, no confirmation.',
    parameters: {
      device: deviceSchema,
      path: { type: 'string', required: true, description: 'Absolute path on the target device.' },
      purpose: purposeSchema,
      sort: { type: 'string', description: "Sort by 'name' | 'mtime' | 'size'." },
      order: { type: 'string', description: "'asc' | 'desc'." },
      limit: { type: 'number', description: 'Max entries (default 500).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, entries: { type: 'array' } } },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${dataHeader(text(value.device))}${JSON.stringify(value.entries)}`
          : `remote_fs_list failed: ${text(value.reason)}`,
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: 'Remote FS list', kind: 'read', rawInput: { device: text(args.device), path: text(args.path) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const path = text(args.path)
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      const result = await withAudit(node, purpose, 'fs_read', 'list', path, 'auto_readonly', async () =>
        await callFs(node, 'mesh.fs.list', {
          path,
          ...(text(args.sort) === '' ? {} : { sort: text(args.sort) as 'name' | 'mtime' | 'size' }),
          ...(text(args.order) === '' ? {} : { order: text(args.order) as 'asc' | 'desc' }),
          ...(typeof args.limit === 'number' ? { limit: Math.min(args.limit, 2000) } : {}),
          audit: { purpose },
        }, exec.signal) as Record<string, unknown>)
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, device: node.name, ...(result.value as object) }
    },
  }))

  // ---------------------------------------------------------------- search
  ctx.tools.register(defineTool({
    name: REMOTE_FS_SEARCH,
    description: 'Search files on another device by filename glob and/or content keyword. Only matches are returned. Read-only, no confirmation.',
    parameters: {
      device: deviceSchema,
      root: { type: 'string', required: true, description: 'Directory to search under.' },
      purpose: purposeSchema,
      glob: { type: 'string', description: 'Filename glob, e.g. "*.png".' },
      query: { type: 'string', description: 'Content keyword (grep-like).' },
      maxResults: { type: 'number', description: 'Max matches (default 100).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, matches: { type: 'array' } } },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${dataHeader(text(value.device))}${JSON.stringify(value.matches)}`
          : `remote_fs_search failed: ${text(value.reason)}`,
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: 'Remote FS search', kind: 'search', rawInput: { device: text(args.device), root: text(args.root) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const root = text(args.root)
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      const result = await withAudit(node, purpose, 'fs_read', 'search', root, 'auto_readonly', async () =>
        await callFs(node, 'mesh.fs.search', {
          root,
          ...(text(args.glob) === '' ? {} : { glob: text(args.glob) }),
          ...(text(args.query) === '' ? {} : { query: text(args.query) }),
          ...(typeof args.maxResults === 'number' ? { maxResults: Math.min(args.maxResults, 500) } : {}),
          audit: { purpose },
        }, exec.signal) as Record<string, unknown>)
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, device: node.name, ...(result.value as object) }
    },
  }))

  // ---------------------------------------------------------------- read
  ctx.tools.register(defineTool({
    name: REMOTE_FS_READ,
    description: 'Read a text fragment from a remote file (line range) or pull an image for the current multimodal orb to view. Read-only, no confirmation.',
    parameters: {
      device: deviceSchema,
      path: { type: 'string', required: true, description: 'Absolute path on the target device.' },
      purpose: purposeSchema,
      startLine: { type: 'number', description: 'First line (1-based).' },
      lineCount: { type: 'number', description: 'Number of lines (default 200).' },
      mode: { type: 'string', description: "'auto' | 'text' | 'image'." },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, text: { type: 'string' }, image: { type: 'boolean' } } },
      render: (args, value) => {
        if (!value.ok) return [{ type: 'text', text: `remote_fs_read failed: ${text(value.reason)}` }]
        if (value.image === true && value.attachment !== undefined) {
          return [
            { type: 'text', text: dataHeader(text(value.device)).trim() },
            { type: 'image', attachment: value.attachment },
          ] as never
        }
        return [{ type: 'text', text: `${dataHeader(text(value.device))}${text(value.text)}` }]
      },
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: 'Remote FS read', kind: 'read', rawInput: { device: text(args.device), path: text(args.path) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const path = text(args.path)
      const mode = text(args.mode) || 'auto'
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      // The probe is part of the read operation: a device-offline/sensitive-path/
      // storage-permission failure here is a failed read and gets audited as one.
      const probe = await withProbeAudit(node, purpose, 'fs_read', 'read', path, async () =>
        await statOrThrow(node, path, purpose, exec.signal))
      if (!probe.ok) return { ok: false, reason: probe.reason }
      const stat = probe.value
      if (!stat.exists) return { ok: false, reason: 'NOT_FOUND' }
      const asImage = mode === 'image' || (mode === 'auto' && stat.isImage)
      if (asImage) {
        if (attachments === undefined) return { ok: false, reason: 'attachments_unavailable' }
        if (stat.size > IMAGE_READ_MAX_BYTES) return { ok: false, reason: 'FILE_TOO_LARGE' }
        const result = await withAudit(node, purpose, 'fs_read', 'read', path, 'auto_readonly', async () => {
          const bytes = await readAllBytes(node, path, purpose, exec.signal, IMAGE_READ_MAX_BYTES)
          const mediaType = mimeOf(path)
          const saved = await attachments.saveImages([{ data: bytes, mediaType, name: basename(path) }])
          return { attachment: saved[0], bytes: bytes.length }
        })
        if (!result.ok) return { ok: false, reason: result.reason }
        const value = result.value as { attachment: unknown; bytes: number }
        return { ok: true, device: node.name, image: true, attachment: value.attachment, bytes: value.bytes }
      }
      const result = await withAudit(node, purpose, 'fs_read', 'read', path, 'auto_readonly', async () =>
        await callFs(node, 'mesh.fs.readText', {
          path,
          ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
          ...(typeof args.lineCount === 'number' ? { lineCount: args.lineCount } : {}),
          audit: { purpose },
        }, exec.signal) as Record<string, unknown>)
      if (!result.ok) return { ok: false, reason: result.reason }
      const read = result.value as { text: string; truncated: boolean }
      return { ok: true, device: node.name, text: read.text, truncated: read.truncated }
    },
  }))

  // ---------------------------------------------------------------- write
  ctx.tools.register(defineTool({
    name: REMOTE_FS_WRITE,
    description: 'Write or overwrite a simple text file on another device (requires confirmation). Use device_agent instead when creating code projects, games, multi-file apps, or rich documents on that device.',
    parameters: {
      device: deviceSchema,
      path: { type: 'string', required: true, description: 'Destination absolute path.' },
      content: { type: 'string', required: true, description: 'Text content to write.' },
      purpose: purposeSchema,
      overwrite: { type: 'boolean', description: 'Allow overwriting an existing file (default false).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, bytes: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Wrote ${text(value.path)} (${value.bytes ?? 0} bytes).` : `remote_fs_write failed: ${text(value.reason)}` }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'generic', title: 'Remote FS write', kind: 'edit', rawInput: { device: text(args.device), path: text(args.path) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const path = text(args.path)
      const overwrite = args.overwrite === true
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      const content = text(args.content)
      const bytes = Buffer.byteLength(content, 'utf8')
      // Pre-flight: an existing target without explicit consent is refused
      // before the user is shown a card promising "write new file" that would
      // then fail with ALREADY_EXISTS. The model must retry with overwrite: true
      // so the overwrite warning shows the original size and mtime.
      const probe = await withProbeAudit(node, purpose, 'fs_write', 'write', path, async () =>
        await statOrThrow(node, path, purpose, exec.signal))
      if (!probe.ok) return { ok: false, reason: probe.reason }
      const stat = probe.value
      if (stat.exists && !overwrite) return { ok: false, reason: 'ALREADY_EXISTS' }
      const verdict = await askApproval(REMOTE_FS_WRITE, approvalCard({
        title: '跨设备文件写入确认',
        purpose, device: node.name,
        operation: stat.exists ? '覆盖已存在文件' : '写入新文件',
        target: path,
        ...(stat.exists ? { extra: `原文件 ${stat.size} 字节，修改于 ${new Date(stat.mtimeMs).toISOString()}` } : {}),
      }), exec)
      if (!verdict.allowed) {
        auditOut({ node, purpose, kind: 'fs_write', action: 'write', targetSummary: path, approval: verdict.outcome === 'rejected' ? 'user_rejected' : 'not_applicable', outcome: verdict.outcome === 'rejected' ? 'rejected' : 'error', errorCode: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' })
        return { ok: false, reason: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' }
      }
      const result = await withAudit(node, purpose, 'fs_write', 'write', path, 'user_allowed', async () => {
        const opened = await callFs(node, 'mesh.fs.writeOpen', {
          path, totalBytes: bytes, overwrite, createParents: true, audit: { purpose },
        }, exec.signal) as { uploadId: string }
        try {
          for (let offset = 0; offset < bytes; offset += FS_CHUNK_BYTES) {
            const chunk = Buffer.from(content, 'utf8').subarray(offset, offset + FS_CHUNK_BYTES)
            await callFs(node, 'mesh.fs.writeChunk', {
              uploadId: opened.uploadId, offset, dataBase64: chunk.toString('base64'),
            }, exec.signal)
          }
          if (bytes === 0) {
            await callFs(node, 'mesh.fs.writeChunk', { uploadId: opened.uploadId, offset: 0, dataBase64: '' }, exec.signal)
          }
          await callFs(node, 'mesh.fs.writeCommit', { uploadId: opened.uploadId }, exec.signal)
        } catch (error) {
          await callFs(node, 'mesh.fs.writeAbort', { uploadId: opened.uploadId }, exec.signal).catch(() => undefined)
          throw error
        }
        return { bytes }
      }, bytes)
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, path, bytes }
    },
  }))

  // ---------------------------------------------------------------- manage
  ctx.tools.register(defineTool({
    name: REMOTE_FS_MANAGE,
    description: 'Create a directory, move/rename or delete a file/directory on another device. All actions require a confirmation card.',
    parameters: {
      device: deviceSchema,
      action: { type: 'string', required: true, description: "'mkdir' | 'move' | 'delete'." },
      path: { type: 'string', required: true, description: 'Target path.' },
      to_path: { type: 'string', description: 'Destination path for move.' },
      recursive: { type: 'boolean', description: 'Recursive mkdir/delete.' },
      overwrite: { type: 'boolean', description: 'Overwrite destination for move.' },
      purpose: purposeSchema,
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? `remote_fs_manage ${text(value.action)} succeeded on ${text(value.path)}.` : `remote_fs_manage failed: ${text(value.reason)}` }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'generic', title: 'Remote FS manage', kind: 'edit', rawInput: { device: text(args.device), action: text(args.action), path: text(args.path) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const action = text(args.action)
      const path = text(args.path)
      if (!['mkdir', 'move', 'delete'].includes(action)) return { ok: false, reason: 'INVALID_ACTION' }
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      const target = action === 'move' ? `${path} → ${text(args.to_path)}` : path
      // A move that would overwrite needs the same pre-flight + warning as a
      // write: refusing early beats a card that promises a move that then fails.
      let moveOverwriteWarning: string | undefined
      if (action === 'move') {
        const probe = await withProbeAudit(node, purpose, 'fs_manage', action, target, async () =>
          await statOrThrow(node, text(args.to_path), purpose, exec.signal))
        if (!probe.ok) return { ok: false, reason: probe.reason }
        if (probe.value.exists) {
          if (args.overwrite !== true) return { ok: false, reason: 'ALREADY_EXISTS' }
          moveOverwriteWarning = `目标原文件 ${probe.value.size} 字节，修改于 ${new Date(probe.value.mtimeMs).toISOString()}`
        }
      }
      const verdict = await askApproval(REMOTE_FS_MANAGE, approvalCard({
        title: '跨设备文件变更确认',
        purpose, device: node.name,
        operation: action === 'mkdir' ? '新建目录' : action === 'move' ? '移动/重命名' : '删除',
        target,
        ...(moveOverwriteWarning === undefined ? {} : { extra: moveOverwriteWarning }),
      }), exec)
      if (!verdict.allowed) {
        auditOut({ node, purpose, kind: 'fs_manage', action, targetSummary: target, approval: verdict.outcome === 'rejected' ? 'user_rejected' : 'not_applicable', outcome: verdict.outcome === 'rejected' ? 'rejected' : 'error', errorCode: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' })
        return { ok: false, reason: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' }
      }
      const result = await withAudit(node, purpose, 'fs_manage', action, target, 'user_allowed', async () => {
        if (action === 'mkdir') return await callFs(node, 'mesh.fs.mkdir', { path, recursive: args.recursive === true, audit: { purpose } }, exec.signal)
        if (action === 'move') return await callFs(node, 'mesh.fs.move', { fromPath: path, toPath: text(args.to_path), overwrite: args.overwrite === true, audit: { purpose } }, exec.signal)
        return await callFs(node, 'mesh.fs.delete', { path, recursive: args.recursive === true, audit: { purpose } }, exec.signal)
      })
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, action, path, ...(result.value as object) }
    },
  }))

  // ---------------------------------------------------------------- copy
  ctx.tools.register(defineTool({
    name: REMOTE_FS_COPY,
    description: 'Transfer an existing file between devices (A←B, A→B, or B→C streamed through the initiator; confirms before overwriting). If the user specifies a destination folder or path, pass `to_path`. If the user does NOT specify a destination folder, OMIT `to_path` to send directly into the target device’s configured default file-transfer folder (`receiveDir`) with automatic non-overwriting rename and receiver notification. If the target device also needs to open or process a local file, prefer device_agent with attachments.',
    parameters: {
      from_device: { type: 'string', required: true, description: 'Source device name/nodeId or "local".' },
      from_path: { type: 'string', required: true, description: 'Source absolute path.' },
      to_device: { type: 'string', required: true, description: 'Destination device name/nodeId or "local".' },
      to_path: { type: 'string', description: 'Optional destination absolute file or existing directory path. Omit when the user did not specify a destination folder so the file lands in the target device’s default `receiveDir`.' },
      purpose: purposeSchema,
      overwrite: { type: 'boolean', description: 'Allow overwriting an existing destination (default false).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          bytes: { type: 'number' },
          to_path: { type: 'string' },
          receiveDir: { type: 'string' },
          usedDefaultReceiveDir: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Copied ${value.bytes ?? 0} bytes to ${text(value.to_path)}.` : `remote_fs_copy failed: ${text(value.reason)}` }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'generic', title: 'Remote FS copy', kind: 'move', rawInput: { from: text(args.from_device), to: text(args.to_device) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const fromPath = text(args.from_path)
      let toPath = text(args.to_path).trim()
      const overwrite = args.overwrite === true
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const from = resolveTarget(text(args.from_device))
      const to = resolveTarget(text(args.to_device))
      const joinRemote = (dir: string, name: string) =>
        (to.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(dir)) ? win32.join(dir, name) : posix.join(dir, name)
      const sourceBase = (from.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(fromPath))
        ? win32.basename(fromPath)
        : posix.basename(fromPath)
      const suffixed = (name: string, idx: number) => {
        if (idx === 0) return name
        const dot = name.lastIndexOf('.')
        return dot > 0 ? `${name.slice(0, dot)} (${idx})${name.slice(dot)}` : `${name} (${idx})`
      }

      const usedDefaultReceiveDir = toPath === ''
      let targetReceiveDir = ''
      let stat: { exists: boolean; size: number; mtimeMs: number; type?: string }
      if (usedDefaultReceiveDir) {
        if (to.self === true) {
          targetReceiveDir = mesh.dropReceiveDir()
          try { mkdirSync(targetReceiveDir, { recursive: true }) } catch { /* writeOpen will surface errors */ }
        } else {
          const rootsProbe = await withProbeAudit(to, purpose, 'fs_read', 'roots', `roots(${to.name})`, async () =>
            await callFs(to, 'mesh.fs.roots', { audit: { purpose } }, exec.signal) as {
              receiveDir?: string
              roots?: Array<{ id?: string; path?: string; isDefaultReceiveDir?: boolean }>
            })
          if (!rootsProbe.ok) return { ok: false, reason: rootsProbe.reason }
          const advertised = typeof rootsProbe.value.receiveDir === 'string' && rootsProbe.value.receiveDir.trim() !== ''
            ? rootsProbe.value.receiveDir.trim()
            : rootsProbe.value.roots?.find(r => r.isDefaultReceiveDir || r.id === 'receive_dir')?.path?.trim()
          const fallbackDownload = rootsProbe.value.roots?.find(r => r.id === 'downloads' || r.id === 'download')?.path?.trim()
          targetReceiveDir = advertised && advertised !== ''
            ? advertised
            : (to.platform === 'android'
                ? '/sdcard/Download/DSH-Go/mesh'
                : fallbackDownload ? joinRemote(fallbackDownload, 'dsh-mesh') : '')
          if (targetReceiveDir === '') return { ok: false, reason: 'RECEIVE_DIR_NOT_CONFIGURED' }
          await callFs(to, 'mesh.fs.mkdir', { path: targetReceiveDir, recursive: true, audit: { purpose } }, exec.signal).catch(() => undefined)
        }
        // Allocate a non-overwriting file name inside the default receive folder.
        let pickedPath = ''
        let pickedStat: { exists: boolean; size: number; mtimeMs: number; type?: string } = { exists: false, size: 0, mtimeMs: 0 }
        for (let i = 0; i < 200; i += 1) {
          const candidate = joinRemote(targetReceiveDir, suffixed(sourceBase || 'file', i))
          const probe = await withProbeAudit(to, purpose, 'fs_transfer', 'copy', candidate, async () =>
            await statOrThrow(to, candidate, purpose, exec.signal))
          if (!probe.ok) return { ok: false, reason: probe.reason }
          if (!probe.value.exists) {
            pickedPath = candidate
            pickedStat = probe.value
            break
          }
        }
        if (pickedPath === '') return { ok: false, reason: 'IO_ERROR' }
        toPath = pickedPath
        stat = pickedStat
      } else {
        // Pre-flight the destination so a card never promises an overwrite that
        // the transfer would refuse, and so the warning carries the old size.
        const probe = await withProbeAudit(to, purpose, 'fs_transfer', 'copy', toPath, async () =>
          await statOrThrow(to, toPath, purpose, exec.signal))
        if (!probe.ok) return { ok: false, reason: probe.reason }
        stat = probe.value
        if (stat.exists && stat.type === 'directory') {
          toPath = joinRemote(toPath, sourceBase || 'file')
          const fileProbe = await withProbeAudit(to, purpose, 'fs_transfer', 'copy', toPath, async () =>
            await statOrThrow(to, toPath, purpose, exec.signal))
          if (!fileProbe.ok) return { ok: false, reason: fileProbe.reason }
          stat = fileProbe.value
        }
        if (stat.exists && !overwrite) return { ok: false, reason: 'ALREADY_EXISTS' }
      }
      // A relayed hop caps at 100 MiB (matching backup); only a verified direct
      // path may use the 500 MiB budget. Every non-local leg is checked, since
      // an A←B pull writes locally and never consults a remote writeOpen limit.
      const remoteLegs = [from, to].filter(node => node.self !== true)
      const direct = remoteLegs.length > 0
        && remoteLegs.every(node => {
          const mode = mesh.transportModeFor(node.nodeId)
          return mode === 'LAN' || mode === 'P2P'
        })
      const limit = direct ? DIRECT_FILE_MAX_BYTES : RELAY_FILE_MAX_BYTES
      const auditNode = from.self !== true ? from : to
      let approvalValue: MeshAuditInput['approval'] = 'auto_readonly'
      if (stat.exists) {
        const verdict = await askApproval(REMOTE_FS_COPY, approvalCard({
          title: '跨设备文件覆盖确认',
          purpose, device: to.name,
          operation: '覆盖已存在文件',
          target: `${from.name}:${fromPath} → ${to.name}:${toPath}`,
          extra: `目标原文件 ${stat.size} 字节，修改于 ${new Date(stat.mtimeMs).toISOString()}`,
        }), exec)
        if (!verdict.allowed) {
          auditOut({ node: auditNode, purpose, kind: 'fs_transfer', action: 'copy', targetSummary: `${from.name}:${fromPath} → ${to.name}:${toPath}`, approval: verdict.outcome === 'rejected' ? 'user_rejected' : 'not_applicable', outcome: verdict.outcome === 'rejected' ? 'rejected' : 'error', errorCode: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' })
          return { ok: false, reason: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' }
        }
        approvalValue = 'user_allowed'
      }
      // Attribute the outbound row to the remote leg the initiator actually
      // touched. For an A←B pull that is the source, not localhost.
      const result = await withAudit(auditNode, purpose, 'fs_transfer', 'copy', `${from.name}:${fromPath} → ${to.name}:${toPath}`, approvalValue, async () => {
        const bytes = await pump(from, fromPath, to, toPath, purpose, overwrite, limit, direct, exec.signal)
        return { bytes }
      })
      if (!result.ok) return { ok: false, reason: result.reason }
      const value = result.value as { bytes: number }
      if (usedDefaultReceiveDir) {
        const label = sourceBase || toPath
        if (to.self === true) {
          mesh.recordDropReceived({
            eventId: `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            batchId: `agent-${Date.now()}`,
            senderNodeId: from.nodeId,
            senderDeviceName: from.name,
            receiveDir: targetReceiveDir,
            savedPaths: [toPath],
            itemCount: 1,
            totalBytes: value.bytes,
            label,
            receivedAt: Date.now(),
          })
        } else {
          await mesh.notifyDropReceived(to.nodeId, {
            receiveDir: targetReceiveDir,
            savedPaths: [toPath],
            totalBytes: value.bytes,
            itemCount: 1,
            label,
          }, exec.signal)
        }
      }
      return {
        ok: true,
        to_path: toPath,
        ...(usedDefaultReceiveDir ? { receiveDir: targetReceiveDir, usedDefaultReceiveDir: true } : {}),
        bytes: value.bytes,
      }
    },
  }))

  // ---------------------------------------------------------------- exec
  ctx.tools.register(defineTool({
    name: REMOTE_EXEC,
    description: 'Run one short, non-interactive command on another device (info queries, packaging, git status). Read-only whitelist runs silently; other commands confirm. For multi-step builds, scripts, or launching/controlling GUI apps, use device_agent.',
    parameters: {
      device: deviceSchema,
      command: { type: 'string', required: true, description: 'Single-step command. No TTY, no long-running tasks.' },
      purpose: purposeSchema,
      cwd: { type: 'string', description: 'Working directory.' },
      timeout_ms: { type: 'number', description: 'Timeout in ms (default 30000, max 120000).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, exitCode: { type: 'number' }, stdout: { type: 'string' }, stderr: { type: 'string' }, timedOut: { type: 'boolean' } } },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${dataHeader(text(value.device))}exit=${value.exitCode ?? 0}\n${text(value.stdout)}${text(value.stderr) === '' ? '' : `\n[stderr]\n${text(value.stderr)}`}`
          : `remote_exec failed: ${text(value.reason)}`,
      }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'generic', title: 'Remote exec', kind: 'execute', rawInput: { device: text(args.device), command: text(args.command) } }),
    async execute(args, exec): Promise<any> {
      const purpose = normalizePurpose(args)
      const command = text(args.command)
      if (mesh === undefined) return { ok: false, reason: 'mesh_unavailable' }
      const node = resolveTarget(text(args.device))
      // FR-3.3: a whitelisted read-only command must not leak credentials.
      try {
        assertNotSensitiveCommand(command)
      } catch {
        return { ok: false, reason: 'SENSITIVE_PATH_DENIED' }
      }
      const policy = classifyCommand(command)
      let approvalValue: MeshAuditInput['approval'] = 'auto_readonly'
      if (policy.class === 'requires_approval') {
        const verdict = await askApproval(REMOTE_EXEC, approvalCard({
          title: '跨设备命令执行确认',
          purpose, device: node.name,
          operation: '执行远程命令',
          target: redactCommand(command),
          ...(text(args.cwd) === '' ? {} : { extra: `目录：${text(args.cwd)}` }),
        }), exec)
        if (!verdict.allowed) {
          auditOut({ node, purpose, kind: 'exec', action: 'exec', targetSummary: redactCommand(command), approval: verdict.outcome === 'rejected' ? 'user_rejected' : 'not_applicable', outcome: verdict.outcome === 'rejected' ? 'rejected' : 'error', errorCode: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' })
          return { ok: false, reason: verdict.outcome === 'rejected' ? 'USER_REJECTED' : 'APPROVAL_UNAVAILABLE' }
        }
        approvalValue = 'user_allowed'
      }
      const result = await withAudit(node, purpose, 'exec', 'exec', redactCommand(command), approvalValue, async () =>
        await callExec(node, {
          command,
          ...(text(args.cwd) === '' ? {} : { cwd: text(args.cwd) }),
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: Math.min(args.timeout_ms, 120_000) } : {}),
          audit: { purpose },
        }, exec.signal) as Record<string, unknown>)
      if (!result.ok) return { ok: false, reason: result.reason }
      return { ok: true, device: node.name, ...(result.value as object) }
    },
  }))
}

function mimeOf(path: string): string {
  const ext = path.toLowerCase().split('.').pop()
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  }
  return map[ext ?? ''] ?? 'application/octet-stream'
}
