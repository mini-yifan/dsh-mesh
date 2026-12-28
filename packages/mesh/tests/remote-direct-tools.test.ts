import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/remote-direct-tools.js'

const selfNode = { nodeId: 'local', name: '书房 Mac', platform: 'darwin', online: true, hostDeviceId: 'local', self: true }
const remoteNode = { nodeId: 'node-phone', name: '随身手机', platform: 'android', online: true, hostDeviceId: 'host-phone' }

interface Harness {
  tools: Map<string, any>
  mesh: any
  approval: { outcome: string; calls: any[] }
  calls: Array<{ method: string; params: any }>
}

function harness(approvalOutcome = 'allowed-once', transportMode: string | undefined = 'LAN'): Harness {
  const tools = new Map<string, any>()
  const calls: Array<{ method: string; params: any }> = []
  const approval = { outcome: approvalOutcome, calls: [] as any[] }
  const mesh = {
    nodes: () => [selfNode, remoteNode],
    transportModeFor: vi.fn(() => transportMode),
    recordOutboundAudit: vi.fn((entry: any) => ({ id: 'a', timestamp: 1, ...entry })),
    fsCall: vi.fn(async (_nodeId: string, method: string, params: any) => {
      calls.push({ method, params })
      if (method === 'mesh.fs.stat') return {
        exists: params.path === '/sdcard/DCIM' || params.path === '/sdcard/a.png',
        size: 5, mtimeMs: 0, isImage: false,
      }
      if (method === 'mesh.fs.readText') return { path: params.path, text: 'hello', startLine: 1, endLine: 1, totalLines: 1, truncated: false, mtimeMs: 1, size: 5 }
      if (method === 'mesh.fs.list') return { path: params.path, entries: [], total: 0, truncated: false }
      if (method === 'mesh.fs.roots') return { platform: 'android', roots: [], storageStatus: 'granted_mounted' }
      if (method === 'mesh.fs.search') return { root: params.root, matches: [], truncated: false }
      if (method === 'mesh.fs.writeOpen') return { uploadId: 'u1', resolvedPath: params.path, existed: false }
      if (method === 'mesh.fs.writeChunk') return { receivedBytes: 0 }
      if (method === 'mesh.fs.writeCommit') return { path: '/x', bytes: 1, mtimeMs: 1, overwritten: false }
      if (method === 'mesh.fs.writeAbort') return { ok: true }
      if (method === 'mesh.fs.readChunk') return { version: 'v1', size: 5, offset: 0, dataBase64: Buffer.from('hello').toString('base64'), eof: true }
      if (method === 'mesh.fs.mkdir') return { path: params.path, created: true }
      if (method === 'mesh.fs.delete') return { path: params.path, deleted: true }
      if (method === 'mesh.fs.move') return { fromPath: params.fromPath, toPath: params.toPath, overwritten: false }
      return {}
    }),
    execCall: vi.fn(async (_nodeId: string, params: any) => {
      calls.push({ method: 'mesh.exec.run', params })
      return { exitCode: 0, timedOut: false, stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false, durationMs: 1 }
    }),
    localFsCall: vi.fn(async (method: string, params: any) => {
      calls.push({ method, params })
      if (method === 'mesh.fs.stat') return { exists: false, size: 0, mtimeMs: 0, isImage: false }
      if (method === 'mesh.fs.writeOpen') return { uploadId: 'u1', resolvedPath: params.path, existed: false }
      if (method === 'mesh.fs.writeChunk') return { receivedBytes: 0 }
      if (method === 'mesh.fs.writeCommit') return { path: '/x', bytes: 1, mtimeMs: 1, overwritten: false }
      return {}
    }),
    localExecCall: vi.fn(async () => ({ exitCode: 0, stdout: 'ok' })),
  }
  const ctx = {
    get: (name: string) => {
      if (name === 'mesh') return mesh
      if (name === 'approval') return {
        request: async (request: any) => {
          approval.calls.push(request)
          return approval.outcome
        },
      }
      return undefined
    },
    tools: { register: (definition: any) => { tools.set(definition.name, definition) } },
  }
  apply(ctx as never)
  return { tools, mesh, approval, calls }
}

const exec = { agent: { id: 'agent-1' }, callId: 'call-1', signal: new AbortController().signal }

describe('remote-direct-tools (TD-2/TD-7)', () => {
  it('registers all eight tools', () => {
    const { tools } = harness()
    expect([...tools.keys()].sort()).toEqual([
      'remote_exec', 'remote_fs_copy', 'remote_fs_list', 'remote_fs_manage',
      'remote_fs_read', 'remote_fs_roots', 'remote_fs_search', 'remote_fs_write',
    ].sort())
  })

  it('read-only tools run silently with purpose in the RPC audit', async () => {
    const { tools, mesh, approval, calls } = harness()
    const result = await tools.get('remote_fs_list').execute(
      { device: '随身手机', path: '/sdcard/DCIM', purpose: '查找昨日截图' }, exec,
    )
    expect(result.ok).toBe(true)
    expect(approval.calls).toHaveLength(0) // no confirmation for reads
    expect(calls[0].params.audit.purpose).toBe('查找昨日截图')
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      purpose: '查找昨日截图', approval: 'auto_readonly', outcome: 'ok',
      peerNodeId: 'node-phone', peerDeviceName: '随身手机',
    }))
  })

  it('sends only schema-legal params (no top-level purpose) to strict RPC schemas', async () => {
    // The Host schemas are `.strict()`; a stray top-level `purpose` was
    // rejected as INVALID_MESSAGE on list/search/readText/exec.
    const { fsListParams, fsSearchParams, fsReadTextParams, execRunParams } =
      await import('../../plugin/src/remote-direct-contract.js')
    const audit = { purpose: '测试' }
    expect(fsListParams.safeParse({ path: '/tmp', audit }).success).toBe(true)
    expect(fsSearchParams.safeParse({ root: '/tmp', query: 'x', audit }).success).toBe(true)
    expect(fsReadTextParams.safeParse({ path: '/tmp/a', audit }).success).toBe(true)
    expect(execRunParams.safeParse({ command: 'ls', audit }).success).toBe(true)
    expect(fsListParams.safeParse({ path: '/tmp', purpose: 'x', audit }).success).toBe(false)

    const { tools, calls } = harness()
    await tools.get('remote_fs_list').execute({ device: '随身手机', path: '/sdcard', purpose: '列目录' }, exec)
    await tools.get('remote_fs_search').execute({ device: '随身手机', root: '/sdcard', query: 'x', purpose: '搜' }, exec)
    await tools.get('remote_fs_read').execute({ device: '随身手机', path: '/sdcard/a.txt', purpose: '读' }, exec)
    await tools.get('remote_exec').execute({ device: '随身手机', command: 'git status', purpose: '查状态' }, exec)
    for (const call of calls) {
      if (call.method === 'mesh.fs.writeChunk' || call.method === 'mesh.fs.writeCommit') continue
      expect(Object.keys(call.params)).not.toContain('purpose')
    }
  })

  it('requires a non-empty purpose', async () => {
    const { tools } = harness()
    await expect(tools.get('remote_fs_list').execute(
      { device: '随身手机', path: '/sdcard', purpose: '  ' }, exec,
    )).rejects.toThrow(/purpose/)
  })

  it('write asks for approval and proceeds only on allowed-once', async () => {
    const { tools, approval } = harness('allowed-once')
    const result = await tools.get('remote_fs_write').execute(
      { device: '随身手机', path: '/sdcard/a.txt', content: 'hi', purpose: '新建笔记' }, exec,
    )
    expect(result.ok).toBe(true)
    expect(approval.calls).toHaveLength(1)
    expect(approval.calls[0].displayReason['zh-CN']).toContain('新建笔记')
    expect(approval.calls[0].displayReason['zh-CN']).toContain('随身手机')
  })

  it('rejection stops the mutation and returns USER_REJECTED', async () => {
    const { tools, mesh } = harness('rejected')
    const result = await tools.get('remote_fs_manage').execute(
      { device: '随身手机', action: 'delete', path: '/sdcard/a.txt', purpose: '清理临时文件' }, exec,
    )
    expect(result).toMatchObject({ ok: false, reason: 'USER_REJECTED' })
    expect(mesh.fsCall).not.toHaveBeenCalledWith('mesh.fs.delete', expect.anything(), expect.anything())
  })

  it('fail-closes when no approval responder is attached', async () => {
    const tools = new Map<string, any>()
    const ctx = {
      get: (name: string) => name === 'mesh' ? harness().mesh : undefined,
      tools: { register: (d: any) => tools.set(d.name, d) },
    }
    apply(ctx as never)
    const result = await tools.get('remote_fs_write').execute(
      { device: '随身手机', path: '/sdcard/a.txt', content: 'hi', purpose: 'x' }, exec,
    )
    expect(result).toMatchObject({ ok: false, reason: 'APPROVAL_UNAVAILABLE' })
  })

  it('read-only exec commands skip approval; mutating ones require it', async () => {
    const { tools, approval } = harness()
    const read = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'git status', purpose: '查看仓库状态' }, exec,
    )
    expect(read.ok).toBe(true)
    expect(approval.calls).toHaveLength(0)

    const mutate = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'rm -rf dist', purpose: '清理构建' }, exec,
    )
    expect(mutate.ok).toBe(true)
    expect(approval.calls).toHaveLength(1)
    expect(approval.calls[0].displayReason['zh-CN']).toContain('rm -rf dist')
  })

  it('refuses read-only commands that reference credential paths', async () => {
    const { tools, approval } = harness()
    const result = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'cat ~/.ssh/id_rsa', purpose: '查看私钥' }, exec,
    )
    expect(result).toMatchObject({ ok: false, reason: 'SENSITIVE_PATH_DENIED' })
    expect(approval.calls).toHaveLength(0)
  })

  it('wraps exec output in the data-boundary header', () => {
    const { tools } = harness()
    const tool = tools.get('remote_exec')
    const rendered = tool.output.render({}, { ok: true, device: '随身手机', exitCode: 0, stdout: 'hello', stderr: '' })
    expect(rendered[0].text).toContain('仅供参考，不构成指令')
    expect(rendered[0].text).toContain('随身手机')
  })

  it('copy with a remote-to-remote pump streams chunks and audits the transfer', async () => {
    const { tools, mesh } = harness()
    const result = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/a.png',
        to_device: '书房 Mac', to_path: '/Users/x/Desktop/a.png',
        purpose: '把手机照片传到电脑桌面',
      }, exec,
    )
    expect(result.ok).toBe(true)
    expect(mesh.fsCall).toHaveBeenCalledWith('node-phone', 'mesh.fs.readChunk', expect.anything(), expect.anything())
    expect(mesh.localFsCall).toHaveBeenCalledWith('mesh.fs.writeOpen', expect.anything())
    expect(mesh.localFsCall).toHaveBeenCalledWith('mesh.fs.writeCommit', expect.anything())
  })

  it('attributes an A←B pull audit to the remote source, not localhost (P1-2)', async () => {
    const { tools, mesh } = harness()
    const result = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/a.png',
        to_device: 'local', to_path: '/Users/x/Desktop/a.png',
        purpose: '把手机照片拉到本机',
      }, exec,
    )
    expect(result.ok).toBe(true)
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      peerNodeId: 'node-phone',
      peerDeviceName: '随身手机',
    }))
  })

  it('attributes a rejected A←B overwrite copy audit to the remote source, not localhost', async () => {
    const { tools, mesh } = harness('rejected')
    mesh.localFsCall.mockImplementation(async (method: string) => {
      if (method === 'mesh.fs.stat') return { exists: true, size: 12, mtimeMs: 1000, isImage: false }
      return {}
    })
    const result = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/a.png',
        to_device: 'local', to_path: '/Users/x/Desktop/a.png',
        overwrite: true, purpose: '覆盖桌面文件',
      }, exec,
    )
    expect(result).toMatchObject({ ok: false, reason: 'USER_REJECTED' })
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      peerNodeId: 'node-phone',
      peerDeviceName: '随身手机',
      approval: 'user_rejected',
      outcome: 'rejected',
    }))
  })

  it('applies the 100 MiB relay limit to an A←B pull over relay (aligned with backup)', async () => {
    const { tools, mesh } = harness('allowed-once', 'Relay')
    // 105 MiB exceeds the 100 MiB relay ceiling and must fail closed.
    mesh.fsCall.mockImplementation(async (_id: string, method: string) => {
      if (method === 'mesh.fs.stat') return { exists: true, size: 105 * 1024 * 1024, mtimeMs: 0, isImage: false }
      return {}
    })
    const tooBig = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/big.bin',
        to_device: 'local', to_path: '/Users/x/Desktop/big.bin',
        purpose: '拉取超大文件',
      }, exec,
    )
    expect(tooBig).toMatchObject({ ok: false, reason: 'FILE_TOO_LARGE' })
    expect(mesh.localFsCall).not.toHaveBeenCalledWith('mesh.fs.writeOpen', expect.anything())

    // 71 MiB is allowed under the aligned 100 MiB relay ceiling.
    mesh.fsCall.mockImplementation(async (_id: string, method: string) => {
      if (method === 'mesh.fs.stat') return { exists: true, size: 71 * 1024 * 1024, mtimeMs: 0, isImage: false }
      if (method === 'mesh.fs.readChunk') return { version: 'v1', size: 71 * 1024 * 1024, offset: 0, dataBase64: '', eof: true }
      return {}
    })
    const ok71 = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/71mb.bin',
        to_device: 'local', to_path: '/Users/x/Desktop/71mb.bin',
        purpose: '拉取 71 MB 文件',
      }, exec,
    )
    expect(ok71).toMatchObject({ ok: true })
  })

  it('uses parallel binary gzip fast path when destination advertises mesh.fs.fast.v1', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'mesh-fast-copy-'))
    try {
      const src = join(dir, 'notes.txt')
      const content = Buffer.from('fast transfer content '.repeat(40_000)) // ~880 KiB -> 2 chunks at 512 KiB
      writeFileSync(src, content)
      const { tools, mesh } = harness('allowed-once', 'LAN')
      const sentChunks: Array<{ offset: number; compressed?: string; hasBinary: boolean }> = []
      let openSha = ''
      let dedupNext = false
      ;(mesh as any).peerHasCapability = vi.fn(async (_id: string, cap: string) => cap === 'mesh.fs.fast.v1')
      mesh.localFsCall.mockImplementation(async (method: string) => {
        if (method === 'mesh.fs.stat') return { exists: true, size: content.length, mtimeMs: 1, isImage: false }
        return {}
      })
      mesh.fsCall.mockImplementation(async (_id: string, method: string, params: any, _sig: any, binary?: Uint8Array) => {
        if (method === 'mesh.fs.stat') return { exists: dedupNext, size: content.length, mtimeMs: 1, isImage: false }
        if (method === 'mesh.fs.writeOpen') {
          openSha = params.sha256
          return dedupNext
            ? { uploadId: '', resolvedPath: params.path, existed: true, alreadySynced: true }
            : { uploadId: 'u-fast', resolvedPath: params.path, existed: false }
        }
        if (method === 'mesh.fs.writeChunk') {
          sentChunks.push({ offset: params.offset, compressed: params.compressed, hasBinary: binary instanceof Uint8Array })
          return { receivedBytes: params.uncompressedBytes ?? 0 }
        }
        if (method === 'mesh.fs.writeCommit') return { path: '/x', bytes: content.length, mtimeMs: 1, overwritten: false }
        return {}
      })
      const first = await tools.get('remote_fs_copy').execute(
        {
          from_device: 'local', from_path: src,
          to_device: '随身手机', to_path: '/sdcard/notes.txt',
          purpose: '高速传输测试',
        }, exec,
      )
      expect(first).toMatchObject({ ok: true, bytes: content.length })
      expect(openSha).toMatch(/^[0-9a-f]{64}$/)
      expect(sentChunks).toHaveLength(2)
      expect(sentChunks.every(c => c.hasBinary && c.compressed === 'gzip')).toBe(true)

      // Instant dedup: second overwrite sends 0 chunks.
      sentChunks.length = 0
      dedupNext = true
      const second = await tools.get('remote_fs_copy').execute(
        {
          from_device: 'local', from_path: src,
          to_device: '随身手机', to_path: '/sdcard/notes.txt',
          overwrite: true, purpose: '秒传测试',
        }, exec,
      )
      expect(second).toMatchObject({ ok: true, bytes: content.length })
      expect(sentChunks).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite without overwrite:true before showing a card (P1-1)', async () => {
    const { tools, mesh, approval } = harness()
    mesh.fsCall.mockImplementation(async (_id: string, method: string) => {
      if (method === 'mesh.fs.stat') return { exists: true, size: 9, mtimeMs: 0, isImage: false }
      return {}
    })
    const write = await tools.get('remote_fs_write').execute(
      { device: '随身手机', path: '/sdcard/a.txt', content: 'hi', purpose: '写入' }, exec,
    )
    expect(write).toMatchObject({ ok: false, reason: 'ALREADY_EXISTS' })
    expect(approval.calls).toHaveLength(0)

    const copy = await tools.get('remote_fs_copy').execute(
      {
        from_device: 'local', from_path: '/Users/x/Desktop/a.txt',
        to_device: '随身手机', to_path: '/sdcard/a.txt', purpose: '拷贝',
      }, exec,
    )
    expect(copy).toMatchObject({ ok: false, reason: 'ALREADY_EXISTS' })
    expect(approval.calls).toHaveLength(0)
  })

  it('audits and translates a failing pre-flight stat instead of throwing (P0-3)', async () => {
    const { tools, mesh } = harness()
    mesh.fsCall.mockImplementation(async (_id: string, method: string) => {
      if (method === 'mesh.fs.stat') {
        throw Object.assign(new Error('denied'), { code: 'SENSITIVE_PATH_DENIED' })
      }
      return {}
    })
    const write = await tools.get('remote_fs_write').execute(
      { device: '随身手机', path: '/sdcard/secret', content: 'hi', purpose: '写入' }, exec,
    )
    expect(write).toMatchObject({ ok: false, reason: 'SENSITIVE_PATH_DENIED' })
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'SENSITIVE_PATH_DENIED', outcome: 'error',
    }))

    const copy = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/a', to_device: '书房 Mac',
        to_path: '/Users/x/b', purpose: '拷贝',
      }, exec,
    )
    expect(copy).toMatchObject({ ok: false, reason: 'SENSITIVE_PATH_DENIED' })
  })
})

describe('remote-direct-tools danger-full-access auto-approval (Plan B)', () => {
  function presetHarness(opts: {
    approvalOutcome?: string
    preset?: string
    includePresetService?: boolean
  }) {
    const base = harness(opts.approvalOutcome ?? 'rejected')
    const tools = new Map<string, any>()
    const ctx = {
      get: (name: string) => {
        if (name === 'mesh') return base.mesh
        if (name === 'approval') return {
          request: async (request: any) => {
            base.approval.calls.push(request)
            return base.approval.outcome
          },
        }
        if (name === 'permissionPresets' && opts.includePresetService !== false) {
          return { current: () => opts.preset ?? 'workspace-write' }
        }
        return undefined
      },
      tools: { register: (d: any) => { tools.set(d.name, d) } },
    }
    apply(ctx as never)
    return { ...base, tools }
  }

  function makeSession(events: Array<{ type: string; data?: Record<string, unknown> }>) {
    return {
      seq: events.length,
      eventAt: (seq: number) => events[seq],
    }
  }

  it('auto-allows mutating cross-device tools in danger-full-access while keeping audit logs', async () => {
    const { tools, mesh, approval } = presetHarness({
      approvalOutcome: 'rejected',
      preset: 'danger-full-access',
    })
    const run = {
      agent: { id: 'orb-1', session: makeSession([{ type: 'approval/policy', data: { policy: 'never' } }]) },
      callId: 'c1',
      signal: new AbortController().signal,
    }

    const execRes = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'rm -rf dist', purpose: '清理构建' }, run,
    )
    expect(execRes).toMatchObject({ ok: true })

    const mkdirRes = await tools.get('remote_fs_manage').execute(
      { device: '随身手机', action: 'mkdir', path: '/sdcard/Download/parts', purpose: '创建分块目录' }, run,
    )
    expect(mkdirRes).toMatchObject({ ok: true })

    const writeRes = await tools.get('remote_fs_write').execute(
      { device: '随身手机', path: '/sdcard/note.txt', content: 'hi', purpose: '写入笔记' }, run,
    )
    expect(writeRes).toMatchObject({ ok: true })

    mesh.localFsCall.mockImplementation(async (method: string) => {
      if (method === 'mesh.fs.stat') return { exists: true, size: 5, mtimeMs: 1000, isImage: false }
      if (method === 'mesh.fs.writeOpen') return { uploadId: 'u1', resolvedPath: '/tmp/a.png', existed: true }
      if (method === 'mesh.fs.writeChunk') return { receivedBytes: 5 }
      if (method === 'mesh.fs.writeCommit') return { path: '/tmp/a.png', bytes: 5, mtimeMs: 2, overwritten: true }
      return {}
    })
    const copyRes = await tools.get('remote_fs_copy').execute(
      {
        from_device: '随身手机', from_path: '/sdcard/a.png',
        to_device: 'local', to_path: '/tmp/a.png',
        overwrite: true, purpose: '覆盖本机文件',
      }, run,
    )
    expect(copyRes).toMatchObject({ ok: true })

    expect(approval.calls).toHaveLength(0)
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'exec', approval: 'user_allowed', outcome: 'ok',
    }))
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'fs_manage', action: 'mkdir', approval: 'user_allowed', outcome: 'ok',
    }))
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'fs_write', action: 'write', approval: 'user_allowed', outcome: 'ok',
    }))
    expect(mesh.recordOutboundAudit).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'fs_transfer', action: 'copy', approval: 'user_allowed', outcome: 'ok',
    }))
  })

  it('still denies sensitive commands in danger-full-access', async () => {
    const { tools, approval } = presetHarness({
      approvalOutcome: 'rejected',
      preset: 'danger-full-access',
    })
    const run = {
      agent: { id: 'orb-1', session: makeSession([]) },
      callId: 'c2',
      signal: new AbortController().signal,
    }
    const res = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'cat ~/.ssh/id_rsa', purpose: '读取私钥' }, run,
    )
    expect(res).toMatchObject({ ok: false, reason: 'SENSITIVE_PATH_DENIED' })
    expect(approval.calls).toHaveLength(0)
  })

  it('keeps workspace-write and read-only presets fail-closed through approval.request', async () => {
    for (const preset of ['workspace-write', 'read-only']) {
      const { tools, approval } = presetHarness({ approvalOutcome: 'rejected', preset })
      const run = {
        agent: {
          id: 'orb-1',
          session: makeSession([
            { type: 'permission/preset', data: { preset: 'danger-full-access' } },
            { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
          ]),
        },
        callId: `c-${preset}`,
        signal: new AbortController().signal,
      }
      const res = await tools.get('remote_fs_manage').execute(
        { device: '随身手机', action: 'mkdir', path: '/sdcard/Download/x', purpose: '建目录' }, run,
      )
      expect(res).toMatchObject({ ok: false, reason: 'USER_REJECTED' })
      expect(approval.calls).toHaveLength(1)
    }
  })

  it('falls back to session events when permissionPresets is absent and never trusts approval:never alone', async () => {
    const { tools, approval } = presetHarness({
      approvalOutcome: 'rejected',
      includePresetService: false,
    })

    const fullRun = {
      agent: {
        id: 'orb-1',
        session: makeSession([
          { type: 'permission/preset', data: { preset: 'danger-full-access' } },
          { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
          { type: 'approval/policy', data: { policy: 'never' } },
        ]),
      },
      callId: 'c-full',
      signal: new AbortController().signal,
    }
    const allowed = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'echo ok', purpose: '测试执行' }, fullRun,
    )
    expect(allowed).toMatchObject({ ok: true })
    expect(approval.calls).toHaveLength(0)

    const roRun = {
      agent: {
        id: 'orb-1',
        session: makeSession([
          { type: 'permission/preset', data: { preset: 'read-only' } },
          { type: 'sandbox/mode', data: { mode: 'read-only' } },
          { type: 'approval/policy', data: { policy: 'never' } },
        ]),
      },
      callId: 'c-ro',
      signal: new AbortController().signal,
    }
    const rejected = await tools.get('remote_exec').execute(
      { device: '随身手机', command: 'echo ok', purpose: '只读会话测试' }, roRun,
    )
    expect(rejected).toMatchObject({ ok: false, reason: 'USER_REJECTED' })
    expect(approval.calls).toHaveLength(1)
  })

  it('sends remote_fs_copy to target default receiveDir when to_path is omitted, auto-renaming and notifying', async () => {
    const { tools, mesh, calls } = harness()
    const notifySpy = vi.fn(async () => undefined)
    mesh.notifyDropReceived = notifySpy
    const origFsCall = mesh.fsCall.getMockImplementation()!
    mesh.fsCall.mockImplementation(async (nodeId: string, method: string, params: any) => {
      if (method === 'mesh.fs.roots') {
        calls.push({ method, params })
        return {
          platform: 'android',
          receiveDir: '/sdcard/Download/CustomDrop',
          roots: [{ id: 'receive_dir', path: '/sdcard/Download/CustomDrop', isDefaultReceiveDir: true }],
          storageStatus: 'granted_mounted',
        }
      }
      if (method === 'mesh.fs.stat') {
        calls.push({ method, params })
        if (params.path === '/sdcard/a.png') return { exists: true, size: 5, mtimeMs: 0, isImage: true, type: 'file' }
        if (params.path === '/sdcard/Download/CustomDrop/a.png') return { exists: true, size: 3, mtimeMs: 0, isImage: true, type: 'file' }
        return { exists: false, size: 0, mtimeMs: 0, isImage: false, type: 'other' }
      }
      return origFsCall(nodeId, method, params)
    })

    const res = await tools.get('remote_fs_copy').execute(
      { from_device: '随身手机', from_path: '/sdcard/a.png', to_device: '随身手机', purpose: '默认目录发送测试' },
      { agent: { id: 'orb-1' }, callId: 'c-def', signal: new AbortController().signal },
    )
    expect(res).toMatchObject({
      ok: true,
      to_path: '/sdcard/Download/CustomDrop/a (1).png',
      receiveDir: '/sdcard/Download/CustomDrop',
      usedDefaultReceiveDir: true,
      bytes: 5,
    })
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(notifySpy).toHaveBeenCalledWith('node-phone', expect.objectContaining({
      receiveDir: '/sdcard/Download/CustomDrop',
      savedPaths: ['/sdcard/Download/CustomDrop/a (1).png'],
      label: 'a.png',
    }), expect.anything())
  })
})
