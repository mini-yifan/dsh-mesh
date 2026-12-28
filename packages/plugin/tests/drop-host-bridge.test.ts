import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpcRequest } from '@dsh-remote/protocol'
import { DropHostBridge } from '../src/drop-host-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import { smartCompress } from '../src/backup-delta.js'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

describe('DropHostBridge', () => {
  let root: string
  let stateDir: string
  let receiveDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dsh-drop-host-'))
    stateDir = join(root, 'state')
    receiveDir = join(root, 'receive')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(receiveDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    delete process.env.DSH_PHONE_STORAGE_GRANTED
    delete process.env.DSH_PHONE_STORAGE_MOUNTED
  })

  it('receives single, multiple, empty-dir, and 0-byte files atomically with rename-on-conflict', async () => {
    const audits: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const bridge = new DropHostBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
      transportMode: () => 'P2P',
      audit: entry => audits.push(entry as unknown as Record<string, unknown>),
      onBatchReceived: event => events.push(event as unknown as Record<string, unknown>),
    })

    // Pre-create a conflicting file to verify non-destructive (1) renaming.
    writeFileSync(join(receiveDir, 'note.txt'), 'existing')

    const open = await bridge.call('mesh.drop.batchOpen', {
      batchId: 'b1',
      senderNodeId: 'mac-1',
      senderDeviceName: '书房Mac',
      items: [
        { kind: 'file', topName: 'note.txt', relativePath: 'note.txt', size: 12 },
        { kind: 'file', topName: 'empty.bin', relativePath: 'empty.bin', size: 0 },
        { kind: 'dir', topName: 'empty-folder' },
      ],
      emptyDirs: ['empty-folder'],
    }) as { topNameMap: Record<string, string>; createdDirs: string[] }

    expect(open.topNameMap['note.txt']).toBe('note (1).txt')
    expect(existsSync(join(receiveDir, 'empty-folder'))).toBe(true)

    const content = Buffer.from('hello world!')
    const f1 = await bridge.call('mesh.drop.fileOpen', {
      batchId: 'b1',
      fileId: 'f1',
      relativePath: 'note.txt',
      fileName: 'note.txt',
      totalBytes: content.byteLength,
      sha256: sha256(content),
      chunkSize: 64 * 1024,
    }) as { transferId: string }

    const comp = smartCompress(content, 'note.txt')
    await bridge.call('mesh.drop.chunk', {
      transferId: f1.transferId,
      index: 0,
      offset: 0,
      compressed: comp.compressed,
      rawLength: content.byteLength,
      sha256: sha256(content),
    }, new Uint8Array(comp.payload))

    const c1 = await bridge.call('mesh.drop.fileCommit', {
      transferId: f1.transferId,
      expectedSha256: sha256(content),
      totalBytes: content.byteLength,
    }) as { savedPath: string; bytes: number }
    expect(readFileSync(join(receiveDir, 'note.txt'), 'utf8')).toBe('existing')
    expect(readFileSync(c1.savedPath, 'utf8')).toBe('hello world!')
    expect(c1.bytes).toBe(content.byteLength)

    // 0-byte file
    const f2 = await bridge.call('mesh.drop.fileOpen', {
      batchId: 'b1',
      fileId: 'f2',
      relativePath: 'empty.bin',
      fileName: 'empty.bin',
      totalBytes: 0,
      sha256: sha256(''),
      chunkSize: 64 * 1024,
    }) as { transferId: string }
    const c2 = await bridge.call('mesh.drop.fileCommit', {
      transferId: f2.transferId,
      expectedSha256: sha256(''),
      totalBytes: 0,
    }) as { savedPath: string; bytes: number }
    expect(existsSync(c2.savedPath)).toBe(true)
    expect(c2.bytes).toBe(0)

    await bridge.call('mesh.drop.batchCommit', {
      batchId: 'b1',
      savedPaths: [c1.savedPath, c2.savedPath],
      totalBytes: content.byteLength,
      itemCount: 3,
      label: '3 个项目',
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.outcome).toBe('ok')
    expect(events).toHaveLength(1)
    expect(events[0]?.senderDeviceName).toBe('书房Mac')
    bridge.closeAll()
  })

  it('cleans up .part files on checksum mismatch or abort', async () => {
    const bridge = new DropHostBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
      transportMode: () => 'LAN',
    })
    await bridge.call('mesh.drop.batchOpen', {
      batchId: 'b2',
      senderNodeId: 'win-1',
      senderDeviceName: 'WinPC',
      items: [{ kind: 'file', topName: 'bad.bin', relativePath: 'bad.bin', size: 10 }],
    })
    const opened = await bridge.call('mesh.drop.fileOpen', {
      batchId: 'b2',
      fileId: 'f1',
      relativePath: 'bad.bin',
      fileName: 'bad.bin',
      totalBytes: 10,
      sha256: sha256('0123456789'),
      chunkSize: 64 * 1024,
    }) as { transferId: string }

    await expect(bridge.call('mesh.drop.chunk', {
      transferId: opened.transferId,
      index: 0,
      offset: 0,
      rawLength: 10,
      sha256: sha256('xxxxxxxxxx'),
    }, new Uint8Array(Buffer.from('0123456789')))).rejects.toThrow(/SHA-256/)

    await bridge.call('mesh.drop.abort', { batchId: 'b2' })
    expect(readdirSync(receiveDir)).toEqual([])
    bridge.closeAll()
  })

  it('returns clear Android storage permission errors before writing', async () => {
    process.env.DSH_PHONE_STORAGE_GRANTED = '0'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    const bridge = new DropHostBridge({
      stateDir,
      platform: 'android',
      receiveDir: () => '/sdcard/Download/DSH-Go/mesh',
    })
    await expect(bridge.call('mesh.drop.batchOpen', {
      batchId: 'b-and',
      senderNodeId: 'mac-1',
      senderDeviceName: 'Mac',
      items: [{ kind: 'file', topName: 'a.txt', relativePath: 'a.txt', size: 1 }],
    })).rejects.toMatchObject({ code: 'ANDROID_STORAGE_PERMISSION_DENIED' })

    process.env.DSH_PHONE_STORAGE_GRANTED = '1'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    await expect(bridge.call('mesh.drop.batchOpen', {
      batchId: 'b-and2',
      senderNodeId: 'mac-1',
      senderDeviceName: 'Mac',
      items: [{ kind: 'file', topName: 'a.txt', relativePath: 'a.txt', size: 1 }],
    })).rejects.toMatchObject({ code: 'ANDROID_STORAGE_RESTART_REQUIRED' })
    bridge.closeAll()
  })

  it('routes mesh.drop.* with binaryPayload through RpcRouter', async () => {
    const bridge = new DropHostBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
      transportMode: () => 'P2P',
    })
    const router = new RpcRouter(
      undefined,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      bridge,
    )
    const resp = await router.handle(createRpcRequest('mesh.drop.batchOpen', {
      batchId: 'r1',
      senderNodeId: 's1',
      senderDeviceName: 'Sender',
      items: [{ kind: 'file', topName: 'x.txt', relativePath: 'x.txt', size: 3 }],
    }))
    expect(resp.type).toBe('rpc.response')
    await router.closePeerStreams()
  })

  it('rejects batchOpen with DROP_DISABLED when drop switch is off, while still allowing notifyReceived', async () => {
    const audits: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const bridge = new DropHostBridge({
      stateDir,
      platform: 'darwin',
      receiveDir: () => receiveDir,
      enabled: () => false,
      audit: entry => audits.push(entry as unknown as Record<string, unknown>),
      onBatchReceived: event => events.push(event as unknown as Record<string, unknown>),
    })

    await expect(bridge.call('mesh.drop.batchOpen', {
      batchId: 'b-disabled',
      senderNodeId: 'win-1',
      senderDeviceName: 'WinPC',
      items: [{ kind: 'file', topName: 'doc.pdf', relativePath: 'doc.pdf', size: 10 }],
    })).rejects.toMatchObject({ code: 'DROP_DISABLED' })
    expect(audits.at(-1)?.errorCode).toBe('DROP_DISABLED')

    const notified = await bridge.call('mesh.drop.notifyReceived', {
      senderNodeId: 'win-1',
      senderDeviceName: 'WinPC',
      receiveDir,
      savedPaths: [join(receiveDir, 'doc.pdf')],
      totalBytes: 10,
      itemCount: 1,
      label: 'doc.pdf',
    }) as { ok: boolean; eventId: string }
    expect(notified.ok).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]?.label).toBe('doc.pdf')
    bridge.closeAll()
  })
})
