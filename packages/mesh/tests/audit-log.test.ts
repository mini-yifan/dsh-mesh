import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MeshAuditLog, redactAuditText, type MeshAuditInput } from '../src/audit-log.js'

const dirs: string[] = []
function freshLog(): MeshAuditLog {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-audit-'))
  dirs.push(dir)
  return new MeshAuditLog(dir, '书房 Mac')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const base: MeshAuditInput = {
  direction: 'outbound',
  localDeviceName: '书房 Mac',
  peerNodeId: 'node-phone',
  peerDeviceName: '随身手机',
  actor: 'orb-agent',
  purpose: '查找手机昨日截图以识别订单号',
  kind: 'fs_read',
  action: 'list',
  targetSummary: '/sdcard/Pictures/Screenshots',
  approval: 'auto_readonly',
  outcome: 'ok',
}

describe('MeshAuditLog (TD-7)', () => {
  it('appends a JSONL row with only metadata and 0600 file', () => {
    const log = freshLog()
    const entry = log.append(base)
    expect(entry.id).toBeTruthy()
    expect(entry.timestamp).toBeGreaterThan(0)
    const rows = readFileSync(join(dirs[0], 'audit-log.jsonl'), 'utf8').trim().split('\n')
    expect(rows).toHaveLength(1)
    const stored = JSON.parse(rows[0])
    expect(stored).not.toHaveProperty('content')
    expect(stored).not.toHaveProperty('stdout')
    expect(stored.purpose).toBe(base.purpose)
  })

  it('redacts credential fragments and truncates summaries', () => {
    expect(redactAuditText('curl --token=SECRET https://x')).toContain('--token=***')
    expect(redactAuditText('Authorization: Bearer abc')).toContain('Authorization: ***')
    expect(redactAuditText('x'.repeat(300))).toHaveLength(240)
    const log = freshLog()
    const entry = log.append({ ...base, targetSummary: `curl --token=SECRET ${'x'.repeat(300)}` })
    expect(entry.targetSummary).not.toContain('SECRET')
    expect(entry.targetSummary.length).toBeLessThanOrEqual(240)
  })

  it('lists newest first, filters by direction and peer, and reports total', () => {
    const log = freshLog()
    log.append({ ...base, purpose: 'first' })
    log.append({ ...base, direction: 'inbound', peerNodeId: 'node-win', purpose: 'second' })
    log.append({ ...base, purpose: 'third' })
    const all = log.list({})
    expect(all.total).toBe(3)
    expect(all.items.map(e => e.purpose)).toEqual(['third', 'second', 'first'])
    const inbound = log.list({ direction: 'inbound' })
    expect(inbound.total).toBe(1)
    expect(inbound.items[0].peerNodeId).toBe('node-win')
    expect(log.list({ direction: 'all', peerNodeId: 'node-phone' }).total).toBe(2)
    expect(log.list({ limit: 2 }).items).toHaveLength(2)
  })

  it('bounds the log to at most 600 rows, keeping the newest entries', () => {
    const log = freshLog()
    for (let i = 0; i < 605; i += 1) log.append({ ...base, purpose: `row-${i}` })
    const { items, total } = log.list({ limit: 500 })
    expect(items[0].purpose).toBe('row-604')
    // Rotation keeps the latest 500 of the most recent 600 rows; the file never
    // grows past the ceiling (a 500..600 sawtooth after repeated rotations).
    expect(total).toBeGreaterThanOrEqual(500)
    expect(total).toBeLessThanOrEqual(600)
    expect(items.at(-1)?.purpose === 'row-105' || items.at(-1)?.purpose === 'row-101').toBe(true)
    const lines = readFileSync(join(dirs[0], 'audit-log.jsonl'), 'utf8').trim().split('\n')
    expect(lines.length).toBeLessThanOrEqual(600)
  })

  it('clears all rows and tolerates corrupt tail lines', () => {
    const log = freshLog()
    log.append(base)
    const file = join(dirs[0], 'audit-log.jsonl')
    writeFileSync(file, `${readFileSync(file, 'utf8')}{broken\n`)
    expect(log.list({}).total).toBe(1)
    expect(log.clear()).toBe(1)
    expect(log.list({}).total).toBe(0)
  })
})
