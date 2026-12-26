import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { redactSensitiveText } from '../src/memory-crypto.js'
import { SuperMemoryStore } from '../src/memory-store.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-super-mem-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('SuperMemoryStore', () => {
  it('merges same-session episodes, redacts secrets, and recalls via FTS5', () => {
    const store = new SuperMemoryStore(tempDir(), () => 'mac-node')
    try {
      const first = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-1',
        title: '修改 Q4 汇报 PPT',
        summary: '更新了第三页财务数据，password=SuperSecret123 sk-1234567890abcdefghijklmnop 验证码 654321',
        artifacts: [{
          originNodeId: 'mac-node',
          originDeviceName: '书房Mac',
          originPath: '/Users/me/Desktop/Q4汇报.pptx',
          fileName: 'Q4汇报.pptx',
          sha256: 'a'.repeat(64),
          bytes: 1024,
          smartPeek: 'Q4 季度业务复盘与明年规划',
          backupStatus: 'backed_up',
          backup: {
            deviceNodeId: 'win-node',
            deviceName: 'Win11云电脑',
            backupPath: 'D:/Backups/Q4汇报.pptx',
            sha256: 'a'.repeat(64),
            bytes: 1024,
            backedUpAt: Date.now(),
            mode: 'full',
            transferredBytes: 1024,
            savedBytes: 0,
          },
        }],
      })
      const second = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-1',
        title: '修改 Q4 汇报 PPT 并导出图表',
        summary: '补充了同比增长图表',
      })
      expect(second.episode.id).toBe(first.episode.id)
      expect(second.episode.artifacts).toHaveLength(1)
      expect(store.counts().episodes).toBe(1)

      expect(first.episode.summary).not.toContain('SuperSecret123')
      expect(first.episode.summary).not.toContain('sk-1234567890')
      expect(first.episode.summary).not.toContain('654321')
      expect(redactSensitiveText('卡号 6222 0202 0011 2233')).not.toContain('6222 0202')

      const recalled = store.recall('业务复盘', [
        '书房Mac (darwin, OFFLINE, peer)',
        'Win11云电脑 (win32, ONLINE, configured backup device)',
      ])
      expect(recalled.promptBlock).toContain('VERIFIED_BACKUP: Win11云电脑')
      expect(recalled.promptBlock).toContain('Q4汇报.pptx')
    } finally {
      store.close()
    }
  })

  it('uses tombstones to permanently prevent resurrection from stale offline devices', () => {
    const mac = new SuperMemoryStore(tempDir(), () => 'mac')
    const phone = new SuperMemoryStore(tempDir(), () => 'phone')
    const stalePc = new SuperMemoryStore(tempDir(), () => 'stale-pc')
    try {
      const created = mac.upsertFact({ originDeviceName: 'Mac', category: 'preference', content: '汇报喜欢用三点式结论' })
      // All devices receive the original op.
      phone.applyRemoteOps([created.op])
      stalePc.applyRemoteOps([created.op])
      expect(phone.counts().facts).toBe(1)

      // Phone forgets it -> tombstone propagates to Mac.
      const forgotten = phone.forgetItem('fact', created.fact.id)
      expect(forgotten.deleted).toBe(true)
      mac.applyRemoteOps([forgotten.op!])
      expect(mac.counts().facts).toBe(0)
      expect(phone.counts().facts).toBe(0)

      // Stale PC later reconnects and replays the old upsert op -> MUST stay deleted.
      mac.applyRemoteOps([created.op])
      phone.applyRemoteOps([created.op])
      expect(mac.counts().facts).toBe(0)
      expect(phone.counts().facts).toBe(0)

      // Stale PC receives tombstone and removes its copy too.
      stalePc.applyRemoteOps([forgotten.op!])
      expect(stalePc.counts().facts).toBe(0)
    } finally {
      mac.close()
      phone.close()
      stalePc.close()
    }
  })
})
