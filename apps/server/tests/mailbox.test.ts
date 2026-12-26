import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MailboxStore, MAILBOX_MAX_CIPHERTEXT_BYTES } from '../src/mailbox-store.js'

const dirs: string[] = []
function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mailbox-test-'))
  dirs.push(dir)
  return join(dir, 'state.json.mailbox.json')
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('MailboxStore (zero-knowledge offline encrypted mailbox)', () => {
  it('stays strictly zero-write until a client explicitly stores an envelope', () => {
    const file = tempFile()
    const store = new MailboxStore(file)
    try {
      expect(store.pull('owner-a', 'node-phone')).toEqual([])
      expect(store.countForOwner('owner-a')).toBe(0)
      expect(existsSync(file)).toBe(false)
    } finally {
      store.close()
    }
  })

  it('isolates accounts, persists ciphertext opaquely, and physically deletes after all recipients ACK', () => {
    const file = tempFile()
    const store = new MailboxStore(file)
    try {
      const ct = Buffer.from('opaque-encrypted-bytes').toString('base64')
      const put = store.put({
        owner: 'owner-a',
        senderNodeId: 'mac',
        recipientNodeIds: ['win11', 'phone'],
        ciphertextBase64: ct,
        nonceBase64: Buffer.alloc(12, 1).toString('base64'),
        keyId: 'k1',
      })
      expect(existsSync(file)).toBe(true)
      expect(store.pull('owner-b', 'phone')).toEqual([])
      expect(store.pull('owner-a', 'phone')).toHaveLength(1)
      expect(store.pull('owner-a', 'win11')).toHaveLength(1)

      // First recipient ACKs: envelope still kept for second recipient.
      const ack1 = store.ack('owner-a', 'phone', [put.envelopeId])
      expect(ack1.deleted).toBe(0)
      expect(store.pull('owner-a', 'phone')).toHaveLength(0)
      expect(store.pull('owner-a', 'win11')).toHaveLength(1)

      // Final recipient ACKs: physically deleted from memory and disk.
      const ack2 = store.ack('owner-a', 'win11', [put.envelopeId])
      expect(ack2.deleted).toBe(1)
      expect(store.countForOwner('owner-a')).toBe(0)
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as { envelopes: unknown[] }
      expect(persisted.envelopes).toEqual([])
    } finally {
      store.close()
    }
  })

  it('rejects oversized payloads (> 256 KiB), sweeps expired envelopes, and cleans revoked nodes', () => {
    const file = tempFile()
    const store = new MailboxStore(file)
    try {
      const tooBig = Buffer.alloc(MAILBOX_MAX_CIPHERTEXT_BYTES + 1, 7).toString('base64')
      expect(() => store.put({
        owner: 'owner-a',
        senderNodeId: 'mac',
        recipientNodeIds: ['phone'],
        ciphertextBase64: tooBig,
        nonceBase64: Buffer.alloc(12, 2).toString('base64'),
        keyId: 'k1',
      })).toThrow('MAILBOX_PAYLOAD_TOO_LARGE')

      const base = 1_000_000
      store.put({
        owner: 'owner-a',
        senderNodeId: 'mac',
        recipientNodeIds: ['lost-phone'],
        ciphertextBase64: Buffer.from('abc').toString('base64'),
        nonceBase64: Buffer.alloc(12, 3).toString('base64'),
        keyId: 'k1',
        ttlMs: 120_000,
      }, base)
      expect(store.pull('owner-a', 'lost-phone', base + 120_001)).toEqual([])

      store.put({
        owner: 'owner-a',
        senderNodeId: 'mac',
        recipientNodeIds: ['revoked-node'],
        ciphertextBase64: Buffer.from('def').toString('base64'),
        nonceBase64: Buffer.alloc(12, 4).toString('base64'),
        keyId: 'k1',
      }, base)
      store.removeNode('owner-a', 'revoked-node')
      expect(store.countForOwner('owner-a')).toBe(0)
    } finally {
      store.close()
    }
  })
})
