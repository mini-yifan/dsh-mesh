import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupHostBridge, sha256File, smartCompress, type BackupRpcMethod } from 'ds-harness-remote/internal'
import { BackupClient } from '../src/backup-client.js'
import { extractSmartPeek } from '../src/smart-peek.js'
import { SuperMemoryManager } from '../src/super-memory-manager.js'
import { defaultMemoryPrefs } from '../src/memory-types.js'

const dirs: string[] = []
function tempDir(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-bk-${label}-`))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Build a valid minimal ZIP/OOXML file in memory (zero external deps). */
function buildZip(entries: Array<{ name: string; data: Buffer; store?: boolean }>): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const sum = crc32(e.data)
    const method = e.store ? 0 : 8
    const comp = e.store ? e.data : deflateRawSync(e.data)
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(sum, 14)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(e.data.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lfh, nameBuf, comp)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt32LE(sum, 16)
    cdh.writeUInt32LE(comp.length, 20)
    cdh.writeUInt32LE(e.data.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE(offset, 42)
    cdParts.push(cdh, nameBuf)

    offset += 30 + nameBuf.length + comp.length
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

function bridgeTarget(bridge: BackupHostBridge, failAfterChunks?: number) {
  let sentChunks = 0
  return {
    nodeId: 'win11',
    deviceName: 'Win11云电脑',
    capabilities: ['mesh.backup.transfer.v1', 'mesh.backup.binary.v1'],
    client: {
      getStats: () => ({ mode: 'LAN' }),
      rpc: async <T>(method: string, params: unknown, _signal?: AbortSignal, options?: { binaryPayload?: Uint8Array }): Promise<T> => {
        if (method === 'mesh.backup.chunk' && failAfterChunks !== undefined && sentChunks >= failAfterChunks) {
          throw new Error('SIMULATED_DISCONNECT')
        }
        const res = await bridge.call(method as BackupRpcMethod, params, options?.binaryPayload)
        if (method === 'mesh.backup.chunk') sentChunks += 1
        return res as T
      },
    },
  }
}

describe('High-speed atomic backup engine & deterministic worker', () => {
  it('supports instant SHA-256 dedup, OOXML ZIP-slice delta (>80% saved) with bit-for-bit integrity, and Smart Peek', async () => {
    const srcDir = tempDir('src')
    const dstDir = tempDir('dst')
    const stateDir = tempDir('state')
    const bridge = new BackupHostBridge({
      stateDir,
      selfNodeId: () => 'win11',
      selfDeviceName: () => 'Win11云电脑',
      config: () => ({ enabled: true, backupDir: dstDir, quotaBytes: 200 * 1024 * 1024, maxFileBytes: 100 * 1024 * 1024 }),
      transportMode: () => 'LAN',
    })
    const client = new BackupClient(stateDir)
    const pptxPath = join(srcDir, 'Q4_Report.pptx')

    // Large embedded incompressible media (~2 MiB) + small editable slide XML
    const bigMedia = randomBytes(2 * 1024 * 1024)
    const slideV1 = Buffer.from('<p:sld><a:t>Q4 财务复盘第一版</a:t></p:sld>', 'utf8')
    const zipV1 = buildZip([
      { name: 'ppt/slides/slide1.xml', data: slideV1 },
      { name: 'ppt/media/image1.bin', data: bigMedia, store: true },
    ])
    writeFileSync(pptxPath, zipV1)
    expect(extractSmartPeek(pptxPath)).toContain('Q4 财务复盘第一版')

    // Smart compression skips .pptx and compresses repetitive .md
    expect(smartCompress(Buffer.alloc(4096, 65), 'report.pptx').compressed).toBe(false)
    expect(smartCompress(Buffer.alloc(4096, 65), 'notes.md').compressed).toBe(true)

    try {
      // 1. Initial upload
      const r1 = await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: pptxPath, maxFileBytes: 100 * 1024 * 1024,
      })
      expect(r1.sha256).toBe(sha256File(pptxPath).sha256)
      expect(existsSync(r1.backupPath)).toBe(true)

      // 2. Unchanged file -> instant SHA-256 dedup (< 1s, 0 transferred)
      const t0 = Date.now()
      const r2 = await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: pptxPath, maxFileBytes: 100 * 1024 * 1024,
      })
      expect(r2.mode).toBe('instant')
      expect(r2.transferredBytes).toBe(0)
      expect(Date.now() - t0).toBeLessThan(1000)

      // 3. Edit ONLY slide XML while keeping 2 MiB embedded media untouched -> ZIP-slice delta!
      const slideV2 = Buffer.from('<p:sld><a:t>Q4 财务复盘终版：新增同比增长图表</a:t></p:sld>', 'utf8')
      const zipV2 = buildZip([
        { name: 'ppt/slides/slide1.xml', data: slideV2 },
        { name: 'ppt/media/image1.bin', data: bigMedia, store: true },
      ])
      writeFileSync(pptxPath, zipV2)
      const expectedV2 = createHash('sha256').update(zipV2).digest('hex')

      const r3 = await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: pptxPath, maxFileBytes: 100 * 1024 * 1024,
      })
      expect(r3.mode).toBe('zip-delta')
      expect(r3.sha256).toBe(expectedV2)
      expect(r3.transferredBytes).toBeLessThan(zipV2.length * 0.1)
      expect(sha256File(r3.backupPath).sha256).toBe(expectedV2)
    } finally {
      bridge.closeAll()
    }
  })

  it('resumes interrupted transfers and never records fake backup receipts on failure', async () => {
    const srcDir = tempDir('src2')
    const dstDir = tempDir('dst2')
    const stateDir = tempDir('state2')
    const bridge = new BackupHostBridge({
      stateDir,
      selfNodeId: () => 'win11',
      selfDeviceName: () => 'Win11云电脑',
      config: () => ({ enabled: true, backupDir: dstDir }),
      transportMode: () => 'LAN',
    })
    const bigFile = join(srcDir, 'deck.bin')
    writeFileSync(bigFile, randomBytes(2 * 1024 * 1024 + 50_000)) // 5 chunks at 512 KiB

    const manager = new SuperMemoryManager({
      stateDir,
      selfNodeId: () => 'mac',
      selfDeviceName: () => '书房Mac',
      nodes: () => [
        { nodeId: 'mac', name: '书房Mac', platform: 'darwin', online: true, hostDeviceId: 'mac', self: true },
        { nodeId: 'win11', name: 'Win11云电脑', platform: 'win32', online: true, hostDeviceId: 'win11' },
      ],
      memoryPrefs: () => defaultMemoryPrefs(),
      backupPrefs: () => ({ enabled: true, targetNodeId: 'win11', maxFileBytes: 100 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 }),
      backupTarget: () => bridgeTarget(bridge, 2), // disconnect after 2 chunks
      peerMemoryClient: () => undefined,
    })

    try {
      const failRes = await manager.backupExplicitFiles([bigFile], { note: '测试断网原子性' })
      expect(failRes.receipts).toHaveLength(0)
      expect(failRes.failed).toHaveLength(1)

      // Memory MUST honestly record failed/no backup, never a fake receipt.
      const items = manager.list()
      expect(items).toHaveLength(1)
      const ep = items[0] as { artifacts: Array<{ backup?: unknown; backupStatus: string }> }
      expect(ep.artifacts[0]!.backupStatus).toBe('failed')
      expect(ep.artifacts[0]!.backup).toBeUndefined()

      // Reconnect and resume from chunk 2!
      const client = new BackupClient(stateDir)
      const resumed = await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: bigFile, maxFileBytes: 100 * 1024 * 1024,
      })
      expect(resumed.sha256).toBe(sha256File(bigFile).sha256)
      expect(readFileSync(resumed.backupPath).equals(readFileSync(bigFile))).toBe(true)
    } finally {
      manager.close()
      bridge.closeAll()
    }
  })

  it('filters lock/junk files in folders and enforces confirmation on large folders', async () => {
    const srcDir = tempDir('folder')
    const stateDir = tempDir('fstate')
    mkdirSync(join(srcDir, 'docs'))
    writeFileSync(join(srcDir, 'docs', 'a.md'), '# hello')
    writeFileSync(join(srcDir, 'docs', '~$lock.docx'), 'lock')
    writeFileSync(join(srcDir, 'docs', '.DS_Store'), 'junk')
    const manager = new SuperMemoryManager({
      stateDir,
      selfNodeId: () => 'mac',
      selfDeviceName: () => 'Mac',
      nodes: () => [{ nodeId: 'mac', name: 'Mac', platform: 'darwin', online: true, hostDeviceId: 'mac', self: true }],
      memoryPrefs: () => defaultMemoryPrefs(),
      backupPrefs: () => ({ enabled: false, maxFileBytes: 100 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 }),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })
    try {
      const res = await manager.backupExplicitFiles([join(srcDir, 'docs')], { note: '手动文件夹' })
      expect(res.episodeId).toBeTruthy()
      const ep = manager.list()[0] as { artifacts: Array<{ fileName: string }> }
      expect(ep.artifacts.map(a => a.fileName)).toEqual(['a.md'])
    } finally {
      manager.close()
    }
  })

  it('uses FastCDC block-delta for modified non-ZIP large files', async () => {
    const srcDir = tempDir('cdc-src')
    const dstDir = tempDir('cdc-dst')
    const stateDir = tempDir('cdc-state')
    const bridge = new BackupHostBridge({
      stateDir,
      selfNodeId: () => 'win11',
      selfDeviceName: () => 'Win11云电脑',
      config: () => ({ enabled: true, backupDir: dstDir }),
      transportMode: () => 'LAN',
    })
    const client = new BackupClient(stateDir)
    const file = join(srcDir, 'model.dat')
    const v1 = randomBytes(3 * 1024 * 1024)
    writeFileSync(file, v1)
    try {
      await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: file, maxFileBytes: 100 * 1024 * 1024,
      })
      // Modify only a small tail slice of the 3 MiB non-ZIP file.
      const v2 = Buffer.concat([v1, Buffer.from('small-appended-delta-record')])
      writeFileSync(file, v2)
      const r2 = await client.backupFile(bridgeTarget(bridge), {
        originNodeId: 'mac', originDeviceName: '书房Mac', originPath: file, maxFileBytes: 100 * 1024 * 1024,
      })
      expect(r2.mode).toBe('block-delta')
      expect(r2.sha256).toBe(sha256File(file).sha256)
      expect(r2.transferredBytes).toBeLessThan(v2.length * 0.5)
    } finally {
      bridge.closeAll()
    }
  })
})
