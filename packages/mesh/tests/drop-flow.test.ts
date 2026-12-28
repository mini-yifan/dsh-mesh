import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DropHostBridge } from '../../plugin/src/drop-host-bridge.js'
import { RemoteFsBridge } from '../../plugin/src/remote-fs-bridge.js'
import { DropClient, inspectDropPaths } from '../src/drop-client.js'
import { registerMeshRoutes } from '../src/routes.js'
import { validateReceiveDir, type MeshService } from '../src/service.js'

async function waitUntil(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

describe('drop-client & inspectDropPaths', () => {
  let root: string
  let srcDir: string
  let stateDir: string
  let receiveDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dsh-drop-flow-'))
    srcDir = join(root, 'src')
    stateDir = join(root, 'state')
    receiveDir = join(root, 'receive')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(receiveDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('filters lock/junk files, deduplicates paths, blocks sensitive paths, and avoids symlink cycles', () => {
    const folder = join(srcDir, 'docs')
    const sub = join(folder, 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(folder, 'report.md'), '# hello')
    writeFileSync(join(folder, '.DS_Store'), 'junk')
    writeFileSync(join(folder, '~$temp.docx'), 'lock')
    writeFileSync(join(sub, 'data.csv'), 'a,b\n1,2')
    try {
      symlinkSync(folder, join(sub, 'loop'))
    } catch { /* ignore on restricted FS */ }

    const secret = join(stateDir, 'identity.json')
    writeFileSync(secret, '{"priv":"secret"}')

    const info = inspectDropPaths([folder, folder, secret], stateDir)
    expect(info.items).toHaveLength(1)
    expect(info.items[0]?.kind).toBe('dir')
    expect(info.items[0]?.fileCount).toBe(2)
    expect(info.duplicates).toHaveLength(1)
    expect(info.blocked).toEqual([expect.objectContaining({ reason: 'SENSITIVE_PATH_DENIED' })])
    expect(info.needsConfirmDrop).toBe(false)
    expect(info.needsConfirmBackup).toBe(false)
  })

  it('sends folder structure end-to-end via binary chunks and records one outbound audit row', async () => {
    const folder = join(srcDir, 'project')
    mkdirSync(join(folder, 'nested'), { recursive: true })
    writeFileSync(join(folder, 'a.txt'), 'alpha-content')
    writeFileSync(join(folder, 'nested', 'b.txt'), 'beta-content')
    writeFileSync(join(folder, '~$skip.docx'), 'ignored')
    writeFileSync(join(folder, '.DS_Store'), 'ignored')

    const receivedEvents: unknown[] = []
    const host = new DropHostBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
      transportMode: () => 'P2P',
      onBatchReceived: e => receivedEvents.push(e),
    })

    const audits: Array<Record<string, unknown>> = []
    const client = new DropClient(
      stateDir,
      () => 'mac-local',
      () => '书房Mac',
      entry => audits.push(entry as unknown as Record<string, unknown>),
    )

    const target = {
      nodeId: 'win-cloud',
      deviceName: 'Win11云电脑',
      capabilities: ['mesh.drop.receive.v1', 'mesh.drop.binary.v1'],
      client: {
        getStats: () => ({ mode: 'P2P' as const, rttMs: 5, bytesSent: 0, bytesReceived: 0 }),
        rpc: async <T>(method: string, params: unknown, _signal?: AbortSignal, opts?: { binaryPayload?: Uint8Array }) => {
          return await host.call(method as never, params, opts?.binaryPayload) as T
        },
      },
    }

    const started = client.startSend(target, [folder])
    expect(started.job).toBeDefined()
    await waitUntil(() => client.getJob(started.job!.jobId)?.status === 'done')

    expect(readFileSync(join(receiveDir, 'project', 'a.txt'), 'utf8')).toBe('alpha-content')
    expect(readFileSync(join(receiveDir, 'project', 'nested', 'b.txt'), 'utf8')).toBe('beta-content')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.outcome).toBe('ok')
    expect(receivedEvents).toHaveLength(1)
    host.closeAll()
  })

  it('wires /drop/* routes cleanly', async () => {
    const registered: Array<{ handler(req: IncomingMessage, res: ServerResponse): void | Promise<void> }> = []
    const webServer = { register: (route: never) => { registered.push(route); return () => undefined } }
    const service = {
      dropInspect: vi.fn(() => ({ items: [], blocked: [], duplicates: [], totalFiles: 0, totalBytes: 0, emptyDirCount: 0, needsConfirmDrop: false, needsConfirmBackup: false })),
      dropSend: vi.fn(() => ({ job: { jobId: 'j1', status: 'preparing' } })),
      dropJobs: vi.fn(() => [{ jobId: 'j1', status: 'done' }]),
      dropCancel: vi.fn(async () => ({ ok: true })),
      listDropEvents: vi.fn(() => ({ items: [], cursor: 3 })),
    } as unknown as MeshService
    registerMeshRoutes(webServer, { requestRejection: () => undefined }, service)

    const call = async (method: string, url: string, body?: unknown) => {
      const chunks: string[] = []
      let status = 0
      const res = {
        writeHead(code: number) { status = code },
        end(chunk?: string) { if (chunk !== undefined) chunks.push(chunk) },
      } as unknown as ServerResponse
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(payload)]), {
        method, url, headers: { host: '127.0.0.1:3080', ...(payload ? { 'content-type': 'application/json' } : {}) },
      }) as unknown as IncomingMessage
      await registered[0]!.handler(req, res)
      return { status, body: JSON.parse(chunks.join('') || '{}') }
    }

    expect((await call('POST', '/.dsh-mesh/v1/drop/inspect', { paths: ['/tmp/a'] })).status).toBe(200)
    expect((await call('POST', '/.dsh-mesh/v1/drop/send', { targetNodeId: 'win-1', paths: ['/tmp/a'] })).status).toBe(200)
    expect((await call('GET', '/.dsh-mesh/v1/drop/jobs')).body.items).toHaveLength(1)
    expect((await call('POST', '/.dsh-mesh/v1/drop/jobs/j1/cancel')).body.ok).toBe(true)
    expect((await call('GET', '/.dsh-mesh/v1/drop/events?since=1')).body.cursor).toBe(3)
  })

  it('validates receiveDir across platforms without confining to home', () => {
    // Reset to default
    expect(validateReceiveDir('', 'darwin', stateDir)).toEqual({ ok: true, path: '' })
    // Windows non-home drive allowed, bare drive and system dirs blocked
    expect(validateReceiveDir('D:\\MyDrop\\Files', 'win32', stateDir, 'C:\\Users\\ASUS')).toEqual({ ok: true, path: 'D:\\MyDrop\\Files' })
    expect(validateReceiveDir('C:\\', 'win32', stateDir, 'C:\\Users\\ASUS').ok).toBe(false)
    expect(validateReceiveDir('C:\\Windows\\Temp', 'win32', stateDir, 'C:\\Users\\ASUS').ok).toBe(false)
    expect(validateReceiveDir('C:\\Users\\ASUS\\.ssh', 'win32', stateDir, 'C:\\Users\\ASUS').ok).toBe(false)
    // Android /sdcard allowed, /etc and /root/.dsh blocked
    expect(validateReceiveDir('/sdcard/Download/MyDrop', 'android', stateDir, '/root')).toEqual({ ok: true, path: '/sdcard/Download/MyDrop' })
    expect(validateReceiveDir('/etc/dsh-app', 'android', stateDir, '/root').ok).toBe(false)
    expect(validateReceiveDir('/root/.dsh/profiles', 'android', stateDir, '/root').ok).toBe(false)
    // macOS /tmp and external volume allowed, /System and ~/.ssh blocked
    expect(validateReceiveDir('/tmp/mesh-drop', 'darwin', stateDir, '/Users/tester').ok).toBe(true)
    expect(validateReceiveDir('/System/Library', 'darwin', stateDir, '/Users/tester').ok).toBe(false)
    expect(validateReceiveDir('/Users/tester/.ssh', 'darwin', stateDir, '/Users/tester').ok).toBe(false)
    // Relative path blocked
    expect(validateReceiveDir('Downloads/dsh-mesh', 'darwin', stateDir, '/Users/tester').ok).toBe(false)
  })

  it('advertises receiveDir in RemoteFsBridge roots', async () => {
    const fsBridge = new RemoteFsBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
    })
    const res = await fsBridge.call('mesh.fs.roots', { audit: { purpose: 'test' } }) as {
      receiveDir?: string
      roots: Array<{ id: string; path: string; isDefaultReceiveDir?: boolean }>
    }
    expect(res.receiveDir).toBe(receiveDir)
    expect(res.roots[0]).toMatchObject({ id: 'receive_dir', path: receiveDir, isDefaultReceiveDir: true })
    fsBridge.closeAll()
  })
})
