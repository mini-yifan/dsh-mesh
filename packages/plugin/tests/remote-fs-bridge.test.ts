import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RpcError } from '../src/safe-error.js'
import { RemoteFsBridge } from '../src/remote-fs-bridge.js'
import { RemoteFsGuard, androidStorageStatus, assertAndroidStorage, assertNotSensitiveCommand } from '../src/remote-fs-guard.js'

const dirs: string[] = []
function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-fs-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  delete process.env.DSH_PHONE_STORAGE_GRANTED
  delete process.env.DSH_PHONE_STORAGE_MOUNTED
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const audit = { purpose: '测试用途' }
function bridge(root: string): RemoteFsBridge {
  return new RemoteFsBridge({ stateDir: join(root, 'state'), platform: process.platform })
}

function code(error: unknown): string {
  return error instanceof RpcError ? error.code : 'OTHER'
}

describe('RemoteFsGuard (TD-8.1)', () => {
  it('denies sensitive credential paths', () => {
    const root = fresh()
    const guard = new RemoteFsGuard({ stateDir: join(root, 'state') })
    const home = process.env.HOME ?? '/root'
    for (const path of [join(home, '.ssh', 'id_rsa'), join(home, '.aws', 'credentials'), join(root, 'state', 'identity.json')]) {
      expect(() => guard.resolve(path)).toThrow(/protected credential/i)
    }
  })

  it('resolves paths under a nonexistent parent without escaping', () => {
    const root = fresh()
    const guard = new RemoteFsGuard({ stateDir: join(root, 'state') })
    const target = join(root, 'a', 'b', 'new.txt')
    expect(guard.resolve(target)).toMatch(/a\/b\/new\.txt$/)
  })

  it('blocks symlink escapes into a denied directory', () => {
    const root = fresh()
    const secret = join(root, 'secret')
    mkdirSync(secret)
    const link = join(root, 'link')
    symlinkSync(secret, link, 'dir')
    const guard = new RemoteFsGuard({ stateDir: join(root, 'state'), extraDenied: [secret] })
    expect(() => guard.resolve(join(link, 'file.txt'))).toThrow(/protected credential/i)
  })
})

describe('Android storage status (TD-6)', () => {
  it('reports three states from env vars', () => {
    process.env.DSH_PHONE_STORAGE_GRANTED = '0'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    expect(androidStorageStatus('android')).toBe('permission_denied')
    process.env.DSH_PHONE_STORAGE_GRANTED = '1'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    expect(androidStorageStatus('android')).toBe('restart_required')
    process.env.DSH_PHONE_STORAGE_MOUNTED = '1'
    expect(androidStorageStatus('android')).toBe('granted_mounted')
    expect(androidStorageStatus('darwin')).toBe('granted_mounted')
  })

  it('rejects /sdcard access with an explicit permission error', () => {
    process.env.DSH_PHONE_STORAGE_GRANTED = '0'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    try {
      assertAndroidStorage('/sdcard/DCIM/a.jpg', 'android')
      throw new Error('should have thrown')
    } catch (error) {
      expect(code(error)).toBe('ANDROID_STORAGE_PERMISSION_DENIED')
    }
    process.env.DSH_PHONE_STORAGE_GRANTED = '1'
    try {
      assertAndroidStorage('/sdcard/DCIM/a.jpg', 'android')
      throw new Error('should have thrown')
    } catch (error) {
      expect(code(error)).toBe('ANDROID_STORAGE_RESTART_REQUIRED')
    }
    expect(() => assertAndroidStorage('/root/workspace/a.txt', 'android')).not.toThrow()
  })
})

describe('sensitive command guard (FR-3.3)', () => {
  it('rejects read-only commands that reference credential paths', () => {
    for (const command of [
      'cat ~/.ssh/id_rsa', 'cat ~/.aws/credentials', 'type C:\\Users\\me\\.ssh\\id_rsa',
      'cat /etc/shadow', 'cat ~/.npmrc', 'cat /root/.dsh/auth.json',
      'cat /root/.dsh/dsh-mesh/state.json', 'cat ~/.dsh/dsh-mesh/device-profile.json',
      'cat C:\\Users\\A\\.dsh\\dsh-mesh\\state.json',
      // P0-5: a trailing argument or pipeline must not slip past the pattern.
      'cat ~/.dsh/auth.json | head',
      'head -n 50 /path/to/state.json',
      'cat ~/.dsh/auth-tokens/today.json',
      'cat /proc/self/environ',
      'cat /proc/1234/environ',
      'grep -i token /proc/self/environ | head',
      'cat ~/.ssh/id_rsa; ls',
      'cat ~/.ssh/id_rsa && ls',
    ]) {
      expect(() => assertNotSensitiveCommand(command)).toThrow(/protected credential/i)
    }
  })

  it('allows ordinary read-only commands', () => {
    for (const command of ['git status', 'ls -la', 'cat README.md', 'ps aux | grep node', 'cat /tmp/state.json.bak']) {
      expect(() => assertNotSensitiveCommand(command)).not.toThrow()
    }
  })

  it('does not read /proc/self/environ through the filesystem bridge either', async () => {
    const root = fresh()
    const fs = bridge(root)
    try {
      await expect(fs.call('mesh.fs.readText', {
        path: '/proc/self/environ', audit,
      })).rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
    } finally {
      fs.closeAll()
    }
  })
})

describe('RemoteFsBridge (TD-4)', () => {
  it('lists, stats, reads text and reads chunks with a stable version', async () => {
    const root = fresh()
    const file = join(root, 'hello.txt')
    writeFileSync(file, 'line1\nline2\nline3\n')
    const fs = bridge(root)
    try {
      const list = await fs.call('mesh.fs.list', { path: root, audit }) as { entries: Array<{ name: string }> }
      expect(list.entries.some(e => e.name === 'hello.txt')).toBe(true)
      const stat = await fs.call('mesh.fs.stat', { path: file, audit }) as { exists: boolean; size: number }
      expect(stat.exists).toBe(true)
      expect(stat.size).toBe(18)
      const text = await fs.call('mesh.fs.readText', { path: file, startLine: 2, lineCount: 1, audit }) as { text: string }
      expect(text.text).toBe('line2')
      const chunk = await fs.call('mesh.fs.readChunk', { path: file, offset: 0, length: 128 * 1024, audit }) as { version: string; dataBase64: string; eof: boolean }
      expect(Buffer.from(chunk.dataBase64, 'base64').toString('utf8').startsWith('line1')).toBe(true)
      expect(chunk.eof).toBe(true)
      const again = await fs.call('mesh.fs.readChunk', { path: file, offset: 0, length: 10, expectedVersion: chunk.version, audit }) as { eof: boolean }
      expect(again.eof).toBe(false)
    } finally {
      fs.closeAll()
    }
  })

  it('searches by glob and by content keyword', async () => {
    const root = fresh()
    writeFileSync(join(root, 'report.txt'), 'alpha\nbeta order-42\ngamma\n')
    writeFileSync(join(root, 'notes.md'), 'nothing here\n')
    const fs = bridge(root)
    try {
      const byName = await fs.call('mesh.fs.search', { root, glob: '*.txt', audit }) as { matches: Array<{ path: string }> }
      expect(byName.matches.map(m => basename(m.path))).toEqual(['report.txt'])
      const byContent = await fs.call('mesh.fs.search', { root, query: 'order-42', audit }) as { matches: Array<{ line: number; preview: string }> }
      expect(byContent.matches[0].line).toBe(2)
      expect(byContent.matches[0].preview).toContain('order-42')
    } finally {
      fs.closeAll()
    }
  })

  it('writes atomically via open/chunk/commit and refuses overwrite when disallowed', async () => {
    const root = fresh()
    const target = join(root, 'out.bin')
    const payload = Buffer.from('hello world')
    const fs = bridge(root)
    try {
      const opened = await fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: payload.length, overwrite: false, audit,
      }) as { uploadId: string; existed: boolean }
      expect(opened.existed).toBe(false)
      expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined() // staged in temp only
      await fs.call('mesh.fs.writeChunk', {
        uploadId: opened.uploadId, offset: 0, dataBase64: payload.toString('base64'),
      })
      const committed = await fs.call('mesh.fs.writeCommit', { uploadId: opened.uploadId }) as { bytes: number }
      expect(committed.bytes).toBe(payload.length)
      expect(readFileSync(target, 'utf8')).toBe('hello world')
      // A second non-overwrite open fails with ALREADY_EXISTS.
      await expect(fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: 1, overwrite: false, audit,
      })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' })
      // Overwrite=true commits on top.
      const second = await fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: 2, overwrite: true, audit,
      }) as { uploadId: string; existed: boolean }
      expect(second.existed).toBe(true)
      await fs.call('mesh.fs.writeChunk', { uploadId: second.uploadId, offset: 0, dataBase64: Buffer.from('ok').toString('base64') })
      await fs.call('mesh.fs.writeCommit', { uploadId: second.uploadId })
      expect(readFileSync(target, 'utf8')).toBe('ok')
    } finally {
      fs.closeAll()
    }
  })

  it('aborts an upload and cleans up the temp file', async () => {
    const root = fresh()
    const target = join(root, 'out.bin')
    const fs = bridge(root)
    try {
      const opened = await fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: 100, overwrite: false, audit,
      }) as { uploadId: string }
      await fs.call('mesh.fs.writeChunk', {
        uploadId: opened.uploadId, offset: 0, dataBase64: Buffer.from('x').toString('base64'),
      })
      await fs.call('mesh.fs.writeAbort', { uploadId: opened.uploadId })
      expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
    } finally {
      fs.closeAll()
    }
  })

  it('mkdir / move / delete round-trip', async () => {
    const root = fresh()
    const fs = bridge(root)
    try {
      const dir = join(root, 'sub')
      await fs.call('mesh.fs.mkdir', { path: dir, recursive: true, audit })
      const file = join(dir, 'a.txt')
      writeFileSync(file, 'x')
      await fs.call('mesh.fs.move', { fromPath: file, toPath: join(dir, 'b.txt'), overwrite: false, audit })
      expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('x')
      await fs.call('mesh.fs.delete', { path: join(dir, 'b.txt'), audit })
      expect(statSync(join(dir, 'b.txt'), { throwIfNoEntry: false })).toBeUndefined()
    } finally {
      fs.closeAll()
    }
  })

  it('reports roots with Android permission hint', async () => {
    process.env.DSH_PHONE_STORAGE_GRANTED = '0'
    process.env.DSH_PHONE_STORAGE_MOUNTED = '0'
    const root = fresh()
    const fs = new RemoteFsBridge({ stateDir: join(root, 'state'), platform: 'android' })
    try {
      const result = await fs.call('mesh.fs.roots', { audit }) as { storageStatus: string; storageHint: string; roots: unknown[] }
      expect(result.storageStatus).toBe('permission_denied')
      expect(result.storageHint).toContain('访问所有文件')
      expect(result.roots.length).toBeGreaterThan(0)
    } finally {
      fs.closeAll()
    }
  })

  it('reads a line window past the old 512 KiB cut without breaking UTF-8 (P1-4)', async () => {
    const root = fresh()
    const file = join(root, 'big.log')
    // 1 000 lines of ~1 KiB: the last line sits well past 512 KiB.
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${i}-${'x'.repeat(1000)}`)
    writeFileSync(file, `${lines.join('\n')}\n`)
    const fs = bridge(root)
    try {
      const late = await fs.call('mesh.fs.readText', {
        path: file, startLine: 999, lineCount: 2, audit,
      }) as { text: string; startLine: number; endLine: number; totalLines: number; truncated: boolean }
      expect(late.totalLines).toBe(1000)
      expect(late.text.startsWith('line-998-')).toBe(true)
      expect(late.text).toContain('line-999-')
      // A multi-byte character straddling a block boundary stays intact.
      const cjk = join(root, 'cjk.log')
      writeFileSync(cjk, `${'中'.repeat(40_000)}\n第二行\n第三行\n`)
      const window = await fs.call('mesh.fs.readText', {
        path: cjk, startLine: 2, lineCount: 2, audit,
      }) as { text: string }
      expect(window.text).toBe('第二行\n第三行')
    } finally {
      fs.closeAll()
    }
  })

  it('refuses to delete a filesystem or home root (P1-4)', async () => {
    const root = fresh()
    const fs = bridge(root)
    try {
      await expect(fs.call('mesh.fs.delete', {
        path: '/', recursive: true, audit,
      })).rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
      const home = process.env.HOME ?? ''
      if (home !== '') {
        await expect(fs.call('mesh.fs.delete', {
          path: home, recursive: true, audit,
        })).rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
      }
    } finally {
      fs.closeAll()
    }
  })

  it('logs one row per completed pull, not one per chunk (FR-5 / P0-1)', async () => {
    const root = fresh()
    const rows: Array<{ action: string; bytes?: number }> = []
    const fs = new RemoteFsBridge({
      stateDir: join(root, 'state'),
      platform: process.platform,
      audit: entry => rows.push({ action: entry.action, bytes: entry.bytes }),
    })
    try {
      const payload = Buffer.alloc(300 * 1024, 0x62)
      const file = join(root, 'pull.bin')
      writeFileSync(file, payload)
      rows.length = 0
      let offset = 0
      let chunks = 0
      for (;;) {
        const chunk = await fs.call('mesh.fs.readChunk', { path: file, offset, length: 128 * 1024, audit }) as
          { eof: boolean; dataBase64: string }
        chunks += 1
        offset += Buffer.from(chunk.dataBase64, 'base64').length
        if (chunk.eof) break
      }
      // The intermediate chunks are silent; the final one carries the only row.
      expect(chunks).toBeGreaterThan(1)
      expect(rows).toEqual([{ action: 'readChunk', bytes: payload.length }])
    } finally {
      fs.closeAll()
    }
  })

  it('does not write audit rows for chunk plumbing (P0-1)', async () => {
    const root = fresh()
    const rows: Array<{ action: string; targetSummary: string; durationMs: number }> = []
    const fs = new RemoteFsBridge({
      stateDir: join(root, 'state'),
      platform: process.platform,
      audit: entry => rows.push({ action: entry.action, targetSummary: entry.targetSummary, durationMs: entry.durationMs }),
    })
    try {
      const payload = Buffer.alloc(300 * 1024, 0x61)
      const bigPath = join(root, 'big.bin')
      const opened = await fs.call('mesh.fs.writeOpen', {
        path: bigPath, totalBytes: payload.length, overwrite: false, audit,
      }) as { uploadId: string }
      for (let offset = 0; offset < payload.length; offset += 128 * 1024) {
        await fs.call('mesh.fs.writeChunk', {
          uploadId: opened.uploadId, offset,
          dataBase64: payload.subarray(offset, offset + 128 * 1024).toString('base64'),
        })
      }
      await fs.call('mesh.fs.writeCommit', { uploadId: opened.uploadId })
      // Three chunks + a staging open produced exactly one row: the commit,
      // carrying the real target path and a non-negative durationMs.
      expect(rows.map(row => row.action)).toEqual(['writeCommit'])
      expect(rows[0].targetSummary).toContain('big.bin')
      expect(rows[0].durationMs).toBeGreaterThanOrEqual(0)
      expect(rows[0].durationMs).toBeLessThan(60_000)
      const text = await fs.call('mesh.fs.readText', { path: bigPath, audit }).catch(() => undefined)
      expect(text).toBeDefined()
      const afterRead = rows.map(row => row.action)
      expect(afterRead).toContain('readText')
      expect(afterRead).not.toContain('stat')
      expect(afterRead).not.toContain('writeChunk')
    } finally {
      fs.closeAll()
    }
  })

  it('blocks /proc/<pid>/environ and bounds oversized single lines in readText', async () => {
    const root = fresh()
    const fs = bridge(root)
    try {
      await expect(fs.call('mesh.fs.readText', { path: '/proc/1234/environ', audit }))
        .rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
      const hugeLine = join(root, 'huge-line.bin')
      writeFileSync(hugeLine, Buffer.alloc(2 * 1024 * 1024 + 64, 0x41))
      await expect(fs.call('mesh.fs.readText', { path: hugeLine, audit }))
        .rejects.toMatchObject({ code: 'IO_ERROR' })
    } finally {
      fs.closeAll()
    }
  })

  it('skips protected descendants during a content search (P0-4)', async () => {
    const root = fresh()
    const allowed = join(root, 'projects')
    const denied = join(root, 'Library', 'Keychains')
    mkdirSync(allowed, { recursive: true })
    mkdirSync(denied, { recursive: true })
    writeFileSync(join(allowed, 'note.txt'), 'needle here\n')
    writeFileSync(join(denied, 'login.keychain'), 'needle here too\n')
    const fs = new RemoteFsBridge({
      stateDir: join(root, 'state'),
      platform: process.platform,
      // The search root is outside the denied tree; only the walk can see it.
      extraDenied: [join(root, 'Library', 'Keychains')],
    })
    try {
      const result = await fs.call('mesh.fs.search', {
        root, query: 'needle', audit,
      }) as { matches: Array<{ path: string }> }
      expect(result.matches.map(m => basename(m.path))).toEqual(['note.txt'])
    } finally {
      fs.closeAll()
    }
  })

  it('supports out-of-order parallel binary gzip writeChunk with SHA-256 commit & instant dedup', async () => {
    const root = fresh()
    const target = join(root, 'fast.txt')
    const partA = Buffer.from('A'.repeat(4096))
    const partB = Buffer.from('B'.repeat(4096))
    const full = Buffer.concat([partA, partB])
    const sha256 = createHash('sha256').update(full).digest('hex')
    const fs = bridge(root)
    try {
      const opened = await fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: full.length, overwrite: true, sha256, audit,
      }) as { uploadId: string; alreadySynced?: boolean }
      expect(opened.alreadySynced).toBeUndefined()
      // Send chunk 2 BEFORE chunk 1 using raw binary payload + gzip.
      await fs.call('mesh.fs.writeChunk', {
        uploadId: opened.uploadId, offset: partA.length, compressed: 'gzip', uncompressedBytes: partB.length,
      }, new Uint8Array(gzipSync(partB)))
      await fs.call('mesh.fs.writeChunk', {
        uploadId: opened.uploadId, offset: 0, compressed: 'none', uncompressedBytes: partA.length,
      }, new Uint8Array(partA))
      const committed = await fs.call('mesh.fs.writeCommit', {
        uploadId: opened.uploadId, expectedSha256: sha256,
      }) as { bytes: number }
      expect(committed.bytes).toBe(full.length)
      expect(readFileSync(target).equals(full)).toBe(true)

      // Second overwrite with identical SHA-256 deduplicates instantly.
      const dedup = await fs.call('mesh.fs.writeOpen', {
        path: target, totalBytes: full.length, overwrite: true, sha256, audit,
      }) as { uploadId: string; alreadySynced?: boolean }
      expect(dedup.alreadySynced).toBe(true)
      expect(dedup.uploadId).toBe('')
    } finally {
      fs.closeAll()
    }
  })

  it('supports binary compressed readChunk up to 512 KiB and 100 MiB relay cap', async () => {
    const root = fresh()
    const file = join(root, 'big-text.txt')
    const content = Buffer.from('hello world '.repeat(40_000)) // 480 KiB
    writeFileSync(file, content)
    const relayFs = new RemoteFsBridge({
      stateDir: join(root, 'state'),
      platform: process.platform,
      transportMode: () => 'Relay',
    })
    try {
      const chunk = await relayFs.call('mesh.fs.readChunk', {
        path: file, offset: 0, length: 512 * 1024, compress: true, binary: true, audit,
      }) as { binaryPayload?: Uint8Array; compressed?: string; uncompressedBytes?: number; eof: boolean }
      expect(chunk.eof).toBe(true)
      expect(chunk.compressed).toBe('gzip')
      expect(chunk.uncompressedBytes).toBe(content.length)
      expect(chunk.binaryPayload).toBeInstanceOf(Uint8Array)
      expect(chunk.binaryPayload!.byteLength).toBeLessThan(content.length / 2)

      // 71 MiB allowed on Relay; 101 MiB rejected on Relay.
      const ok71 = await relayFs.call('mesh.fs.writeOpen', {
        path: join(root, '71mb.bin'), totalBytes: 71 * 1024 * 1024, overwrite: true, audit,
      }) as { uploadId: string }
      await relayFs.call('mesh.fs.writeAbort', { uploadId: ok71.uploadId })
      await expect(relayFs.call('mesh.fs.writeOpen', {
        path: join(root, '101mb.bin'), totalBytes: 101 * 1024 * 1024, overwrite: true, audit,
      })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    } finally {
      relayFs.closeAll()
    }
  })
})
