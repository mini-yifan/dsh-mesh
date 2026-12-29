import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MailboxStore,
  MAILBOX_MAX_BYTES_PER_OWNER,
  MAILBOX_MAX_CIPHERTEXT_BYTES,
  MAILBOX_MAX_PER_OWNER,
  MAILBOX_MAX_TOTAL_BYTES,
  MAILBOX_MAX_TOTAL_ENVELOPES,
} from '../src/mailbox-store.js'
import { createRemoteServer } from '../src/server.js'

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

  it('bounds per-owner bytes and global count/bytes without evicting other tenants', () => {
    const store = new MailboxStore()
    const globalStore = new MailboxStore()
    const byteStore = new MailboxStore()
    try {
      const bigCt = Buffer.alloc(MAILBOX_MAX_CIPHERTEXT_BYTES, 7).toString('base64')
      const nonce = Buffer.alloc(12, 1).toString('base64')
      const baseInput = { senderNodeId: 'sender', recipientNodeIds: ['node-x'], nonceBase64: nonce, keyId: 'k1' }

      const base = Date.now()
      const first = store.put({ ...baseInput, owner: 'owner-a', ciphertextBase64: bigCt }, base)
      const putPerOwner = MAILBOX_MAX_BYTES_PER_OWNER / MAILBOX_MAX_CIPHERTEXT_BYTES
      let newestId = ''
      for (let i = 0; i < putPerOwner + 2; i += 1) {
        newestId = store.put({ ...baseInput, owner: 'owner-a', ciphertextBase64: bigCt }, base + 1_000 + i).envelopeId
      }
      const ownerA = store.pull('owner-a', 'node-x')
      expect(ownerA).toHaveLength(putPerOwner)
      expect(ownerA.some(item => item.envelopeId === first.envelopeId)).toBe(false)
      expect(ownerA.at(-1)!.envelopeId).toBe(newestId)
      expect(ownerA.reduce((sum, item) => sum + Buffer.from(item.ciphertextBase64, 'base64').byteLength, 0))
        .toBeLessThanOrEqual(MAILBOX_MAX_BYTES_PER_OWNER)

      store.put({ ...baseInput, owner: 'owner-b', ciphertextBase64: bigCt }, base + 5_000)
      expect(store.countForOwner('owner-b')).toBe(1)
      expect(store.countForOwner('owner-a')).toBe(putPerOwner)

      // Per-owner eviction never touches another tenant; global caps reject before mutating.
      const tinyCt = Buffer.from('x').toString('base64')
      const owners = Math.ceil(MAILBOX_MAX_TOTAL_ENVELOPES / MAILBOX_MAX_PER_OWNER)
      for (let o = 0; o < owners; o += 1) {
        for (let i = 0; i < MAILBOX_MAX_PER_OWNER; i += 1) {
          if (o * MAILBOX_MAX_PER_OWNER + i >= MAILBOX_MAX_TOTAL_ENVELOPES) break
          globalStore.put({
            owner: `owner-${o}`,
            senderNodeId: 'sender',
            recipientNodeIds: ['node-x'],
            ciphertextBase64: tinyCt,
            nonceBase64: nonce,
            keyId: 'k1',
          }, base + o * 1_000 + i)
        }
      }
      expect(() => globalStore.put({
        owner: 'brand-new-owner',
        senderNodeId: 'sender',
        recipientNodeIds: ['node-x'],
        ciphertextBase64: tinyCt,
        nonceBase64: nonce,
        keyId: 'k1',
      }, base + 1_000_000)).toThrow('MAILBOX_CAPACITY_EXCEEDED')
      expect(globalStore.countForOwner('brand-new-owner')).toBe(0)
      expect(globalStore.countForOwner('owner-0')).toBe(MAILBOX_MAX_PER_OWNER)

      // Global byte budget check with 4 owners filled to 4 MiB each (= 16 MiB total).
      const envelopeBytes = MAILBOX_MAX_BYTES_PER_OWNER / 16
      const envCt = Buffer.alloc(envelopeBytes, 3).toString('base64')
      for (let o = 0; o < 4; o += 1) {
        for (let i = 0; i < 16; i += 1) {
          byteStore.put({ owner: `b-owner-${o}`, senderNodeId: 'sender', recipientNodeIds: ['node-x'], ciphertextBase64: envCt, nonceBase64: nonce, keyId: 'k1' }, base + o * 100 + i)
        }
      }
      expect(MAILBOX_MAX_TOTAL_BYTES).toBe(4 * MAILBOX_MAX_BYTES_PER_OWNER)
      expect(() => byteStore.put({
        owner: 'b-owner-4',
        senderNodeId: 'sender',
        recipientNodeIds: ['node-x'],
        ciphertextBase64: tinyCt,
        nonceBase64: nonce,
        keyId: 'k1',
      }, base + 1_000_000)).toThrow('MAILBOX_CAPACITY_EXCEEDED')
      expect(byteStore.countForOwner('b-owner-0')).toBe(16)

      // Zero-byte decoded ciphertext gets a distinct error, not PAYLOAD_TOO_LARGE.
      expect(() => byteStore.put({
        owner: 'owner-c',
        senderNodeId: 'sender',
        recipientNodeIds: ['node-x'],
        ciphertextBase64: '====',
        nonceBase64: nonce,
        keyId: 'k1',
      }, base + 1_000_000)).toThrow('MAILBOX_CIPHERTEXT_INVALID')
    } finally {
      store.close()
      globalStore.close()
      byteStore.close()
    }
  })
})

describe('mailbox HTTP routes & legacy revoke compatibility', () => {
  const hostDesc = (name: string) => ({
    deviceId: randomUUID(),
    name,
    role: 'host' as const,
    platform: 'darwin',
    identityKey: Buffer.alloc(32, 0x40).toString('base64url'),
    clientVersion: '1.0.0',
  })
  const clientDesc = (name: string) => ({
    deviceId: randomUUID(),
    name,
    role: 'client' as const,
    platform: 'darwin',
    identityKey: Buffer.alloc(32, 0x41).toString('base64url'),
    clientVersion: '1.0.0',
  })
  const nonce = Buffer.alloc(12, 1).toString('base64')
  const ct = Buffer.from('opaque-ciphertext').toString('base64')

  async function startHttp() {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mb-http-'))
    dirs.push(dir)
    const app = createRemoteServer({
      account: 'owner@example.com',
      password: 'test-password-1234',
      dataFile: join(dir, 'state.json'),
      publicUrl: 'http://localhost:8080',
      trustedProxyIps: [],
    })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    const call = async (path: string, method = 'GET', body?: unknown, token?: string) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: res.status, data: await res.json() as Record<string, any> }
    }
    return { app, call }
  }

  it('does not wipe node mailbox when a single role device self-revokes, while node revoke still cleans it', async () => {
    const { app, call } = await startHttp()
    try {
      const rA = app.store.register(hostDesc('MacHost') as never)
      const devA = app.store.list().find(d => d.descriptor.name === 'MacHost')!.descriptor.deviceId
      const rAC = app.store.registerOwnedRole(clientDesc('MacClient') as never, devA)
      const rB = app.store.register(hostDesc('WinHost') as never)
      const tokAHost = (rA as { accessToken: string }).accessToken
      const tokAClient = (rAC as { accessToken: string }).accessToken
      const tokB = (rB as { accessToken: string }).accessToken
      const aNodeId = (await call('/api/v1/nodes/self', 'GET', undefined, tokAHost)).data.nodeId as string
      const bNodeId = (await call('/api/v1/nodes/self', 'GET', undefined, tokB)).data.nodeId as string
      const ownerScopeA = app.store.getNode(aNodeId).owner!

      expect((await call('/api/v1/memory/mailbox/put', 'POST', {
        senderNodeId: bNodeId, recipientNodeIds: [aNodeId], ciphertextBase64: ct, nonceBase64: nonce, keyId: 'k1',
      }, tokB)).status).toBe(201)

      const del = await call('/api/v1/devices/self', 'DELETE', undefined, tokAClient)
      expect(del.status).toBe(200)
      expect(del.data).toEqual({ status: 'revoked' })
      expect((await call('/api/v1/me', 'GET', undefined, tokAClient)).status).toBe(401)
      expect((await call('/api/v1/me', 'GET', undefined, tokAHost)).status).toBe(200)

      const afterSelfRevoke = await call('/api/v1/memory/mailbox/pull', 'GET', undefined, tokAHost)
      expect(afterSelfRevoke.data.items).toHaveLength(1)
      expect(app.mailbox.countForOwner(ownerScopeA)).toBe(1)

      // Whole-node self-revoke still cleans undeliverable node envelopes.
      expect((await call('/api/v1/nodes/self', 'DELETE', undefined, tokAHost)).status).toBe(200)
      expect(app.mailbox.countForOwner(ownerScopeA)).toBe(0)
    } finally {
      await app.close()
    }
  })

  it('validates base64/nonce shape with 400 and keeps 413 for oversized payloads', async () => {
    const { app, call } = await startHttp()
    try {
      const rA = app.store.register(hostDesc('SenderNode') as never)
      const rB = app.store.register(hostDesc('ReceiverNode') as never)
      const tokA = (rA as { accessToken: string }).accessToken
      const aNodeId = app.store.listNodes().find(n => n.name === 'SenderNode')!.id
      const bNodeId = app.store.listNodes().find(n => n.name === 'ReceiverNode')!.id
      void rB

      const baseBody = { senderNodeId: aNodeId, recipientNodeIds: [bNodeId], keyId: 'k1' }
      expect((await call('/api/v1/memory/mailbox/put', 'POST', {
        ...baseBody, ciphertextBase64: '!!!!invalid', nonceBase64: nonce,
      }, tokA)).status).toBe(400)
      expect((await call('/api/v1/memory/mailbox/put', 'POST', {
        ...baseBody, ciphertextBase64: ct, nonceBase64: Buffer.alloc(16).toString('base64'),
      }, tokA)).status).toBe(400)

      const overCt = Buffer.alloc(MAILBOX_MAX_CIPHERTEXT_BYTES + 1, 1).toString('base64')
      const over = await call('/api/v1/memory/mailbox/put', 'POST', {
        ...baseBody, ciphertextBase64: overCt, nonceBase64: nonce,
      }, tokA)
      expect(over.status).toBe(413)
      expect((over.data.error as { code: string }).code).toBe('MAILBOX_PAYLOAD_TOO_LARGE')

      // Valid tiny 1-byte ciphertext still accepted.
      expect((await call('/api/v1/memory/mailbox/put', 'POST', {
        ...baseBody, ciphertextBase64: Buffer.from('a').toString('base64'), nonceBase64: nonce,
      }, tokA)).status).toBe(201)
    } finally {
      await app.close()
    }
  })

  it('keeps node revocation working even if mailbox cleanup throws', async () => {
    const { app, call } = await startHttp()
    try {
      const rA = app.store.register(hostDesc('NodeA') as never)
      const tokA = (rA as { accessToken: string }).accessToken
      app.mailbox.removeNode = () => { throw new Error('simulated disk failure') }

      const res = await call('/api/v1/nodes/self', 'DELETE', undefined, tokA)
      expect(res.status).toBe(200)
      expect(res.data).toEqual({ status: 'revoked' })
      expect(app.store.listNodes()).toHaveLength(0)
      expect((await call('/api/v1/me', 'GET', undefined, tokA)).status).not.toBe(200)
    } finally {
      await app.close()
    }
  })
})
