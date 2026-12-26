import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/memory-tools.js'
import { SuperMemoryManager } from '../src/super-memory-manager.js'
import { defaultBackupPrefs, defaultMemoryPrefs } from '../src/memory-types.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mem-tools-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('memory-tools preset plugin', () => {
  it('injects VERIFIED_BACKUP & routing rule normally, skips both when incognito', async () => {
    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone',
      selfDeviceName: () => '随身手机',
      nodes: () => [
        { nodeId: 'phone', name: '随身手机', platform: 'android', online: true, hostDeviceId: 'phone', self: true },
        { nodeId: 'mac', name: '书房Mac', platform: 'darwin', online: false, hostDeviceId: 'mac' },
        { nodeId: 'win11', name: 'Win11云电脑', platform: 'win32', online: true, hostDeviceId: 'win11' },
      ],
      memoryPrefs: () => prefs,
      backupPrefs: () => ({ ...defaultBackupPrefs(), enabled: true, targetNodeId: 'win11' }),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    manager.store.upsertEpisode({
      originNodeId: 'mac',
      originDeviceName: '书房Mac',
      title: '编辑汇报文档',
      summary: '修改了市场分析部分',
      artifacts: [{
        originNodeId: 'mac',
        originDeviceName: '书房Mac',
        originPath: '/Users/me/report.docx',
        fileName: 'report.docx',
        sha256: 'b'.repeat(64),
        bytes: 4096,
        backupStatus: 'backed_up',
        backup: {
          deviceNodeId: 'win11',
          deviceName: 'Win11云电脑',
          backupPath: 'D:/Backups/report.docx',
          sha256: 'b'.repeat(64),
          bytes: 4096,
          backedUpAt: Date.now(),
          mode: 'full',
          transferredBytes: 4096,
          savedBytes: 0,
        },
      }],
    })

    const sections: Array<{ name: string; text: (ctx: unknown) => string }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const tools: Array<{ name: string }> = []

    const fakeMesh = {
      superMemory: manager,
      memoryPrefs: () => prefs,
    }
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return fakeMesh
        if (name === 'systemPrompt') return { section: (s: { name: string; text: (ctx: unknown) => string }) => sections.push(s) }
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: {
        register: (tool: { name: string }) => tools.push(tool),
      },
    }

    try {
      apply(fakeCtx as never)
      expect(tools.map(t => t.name)).toEqual(['backup_files', 'memory_note', 'memory_search'])
      expect(sections).toHaveLength(1)

      const prompt = sections[0]!.text({ agent: { id: 'sess-a' } })
      expect(prompt).toContain('VERIFIED_BACKUP: Win11云电脑')
      expect(prompt).toContain('NEVER blindly search the backup device')

      // Turn on incognito -> prompt injection empty and turn/end does not record.
      manager.setSessionIncognito(true, 'sess-incog')
      expect(sections[0]!.text({ agent: { id: 'sess-incog' } })).toBe('')
      const beforeCount = manager.store.counts().episodes
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ id: 'sess-incog' }, { type: 'user/message', data: { text: '秘密测试' } })
        fn({ id: 'sess-incog' }, { type: 'turn/end', data: {} })
      }
      await new Promise(r => setTimeout(r, 30))
      expect(manager.store.counts().episodes).toBe(beforeCount)
    } finally {
      manager.close()
    }
  })
})
