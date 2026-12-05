import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MeshAuditLog } from '../src/audit-log.js'

describe('audit log bounded append (P0-1)', () => {
  it('appends 5000 rows without rewriting the file per row and stays bounded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-perf-'))
    try {
      const log = new MeshAuditLog(dir, 'Mac1')
      const base = {
        direction: 'inbound' as const, localDeviceName: 'Mac1', peerNodeId: 'n', peerDeviceName: '手机',
        actor: 'orb-agent' as const, purpose: '压测', kind: 'fs_read' as const, action: 'list',
        targetSummary: '/x', approval: 'not_applicable' as const, outcome: 'ok' as const,
      }
      const started = Date.now()
      for (let i = 0; i < 5000; i += 1) log.append({ ...base, purpose: `row-${i}` })
      const elapsed = Date.now() - started
      const file = join(dir, 'audit-log.jsonl')
      const rows = readFileSync(file, 'utf8').trim().split('\n').length
      const listed = log.list({ limit: 500 })
      // Bounded: the file never exceeds the rotation ceiling.
      expect(rows).toBeLessThanOrEqual(600)
      // Newest retained: a burst must not evict what just happened.
      expect(listed.items[0]?.purpose).toBe('row-4999')
      expect(listed.total).toBeGreaterThanOrEqual(500)
      // Append-only: 5000 rows must not cost 5000 full-file rewrites. The old
      // implementation took orders of magnitude longer; 5 s is a loose ceiling.
      expect(elapsed).toBeLessThan(5000)
      expect(statSync(file).size).toBeLessThan(2 * 1024 * 1024)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
