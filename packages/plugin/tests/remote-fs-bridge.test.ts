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
    ]) {
      expect(() => assertNotSensitiveCommand(command)).toThrow(/protected credential/i)
    }
  })

  it('allows ordinary read-only commands', () => {
    for (const command of ['git status', 'ls -la', 'cat README.md', 'ps aux | grep node', 'cat /tmp/state.json.bak']) {
      expect(() => assertNotSensitiveCommand(command)).not.toThrow()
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
})
