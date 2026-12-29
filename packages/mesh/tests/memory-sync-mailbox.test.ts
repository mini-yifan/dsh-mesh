import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SuperMemoryManager, type MailboxTransport } from '../src/super-memory-manager.js'
import { encryptEnvelope, loadOrCreateSyncKey } from '../src/memory-crypto.js'
import { defaultBackupPrefs, defaultMemoryPrefs, type MemoryPrefs } from '../src/memory-types.js'
import type { MemoryRpcMethod } from 'ds-harness-remote/internal'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mem-sync-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function createInMemoryMailbox() {
  const rows: Array<{ envelopeId: string; senderNodeId: string; recipients: Set<string>; ciphertextBase64: string; nonceBase64: string; keyId: string }> = []
  let putCount = 0
  let pullCount = 0
  let nextId = 1
  const makeFor = (nodeId: string): MailboxTransport => ({
    put: async input => {
      putCount += 1
      const id = `env-${nextId++}`
      rows.push({
        envelopeId: id,
        senderNodeId: input.senderNodeId,
        recipients: new Set(input.recipientNodeIds),
        ciphertextBase64: input.ciphertextBase64,
        nonceBase64: input.nonceBase64,
        keyId: input.keyId,
      })
      return { envelopeId: id, expiresAt: Date.now() + 86_400_000 }
    },
    pull: async () => {
      pullCount += 1
      return rows
        .filter(r => r.recipients.has(nodeId))
        .map(({ envelopeId, senderNodeId, ciphertextBase64, nonceBase64, keyId }) => ({
          envelopeId, senderNodeId, ciphertextBase64, nonceBase64, keyId,
        }))
    },
    ack: async ids => {
      for (const id of ids) {
        const idx = rows.findIndex(r => r.envelopeId === id)
        if (idx >= 0) {
          rows[idx]!.recipients.delete(nodeId)
          if (rows[idx]!.recipients.size === 0) rows.splice(idx, 1)
        }
      }
      return { ok: true }
    },
  })
  return { rows, makeFor, stats: () => ({ putCount, pullCount }) }
}

function makeFakeClient(peer: SuperMemoryManager) {
  return {
    rpc: async <T>(method: string, params: unknown): Promise<T> => {
      return await peer.handlePeerRpc(method as MemoryRpcMethod, params) as T
    },
  }
}

describe('Equal-peer watermark sync, multi-hop gossip & optional offline mailbox', () => {
  it('supports zero-server-storage multi-hop relay: PC-A -> Phone -> PC-B', async () => {
    const mailbox = createInMemoryMailbox()
    const memPrefs: MemoryPrefs = { ...defaultMemoryPrefs(), offlineMailboxEnabled: false }
    let phoneOnlineToA = true
    let phoneOnlineToB = false

    const managers: Record<string, SuperMemoryManager> = {}
    const makePeerNode = (self: string, id: string, name: string, online: boolean) => ({
      nodeId: id, name, platform: 'darwin', online, hostDeviceId: id, self: id === self,
    })

    managers.a = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'a',
      selfDeviceName: () => '公司PC',
      nodes: () => [makePeerNode('a', 'a', '公司PC', true), makePeerNode('a', 'phone', '随身手机', phoneOnlineToA), makePeerNode('a', 'b', '家里PC', false)],
      memoryPrefs: () => memPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: id => (id === 'phone' && phoneOnlineToA ? makeFakeClient(managers.phone!) : undefined),
      mailbox: () => mailbox.makeFor('a'),
    })
    managers.phone = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone',
      selfDeviceName: () => '随身手机',
      nodes: () => [makePeerNode('phone', 'phone', '随身手机', true), makePeerNode('phone', 'a', '公司PC', phoneOnlineToA), makePeerNode('phone', 'b', '家里PC', phoneOnlineToB)],
      memoryPrefs: () => memPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: id => {
        if (id === 'a' && phoneOnlineToA) return makeFakeClient(managers.a!)
        if (id === 'b' && phoneOnlineToB) return makeFakeClient(managers.b!)
        return undefined
      },
      mailbox: () => mailbox.makeFor('phone'),
    })
    managers.b = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'b',
      selfDeviceName: () => '家里PC',
      nodes: () => [makePeerNode('b', 'b', '家里PC', true), makePeerNode('b', 'phone', '随身手机', phoneOnlineToB), makePeerNode('b', 'a', '公司PC', false)],
      memoryPrefs: () => memPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: id => (id === 'phone' && phoneOnlineToB ? makeFakeClient(managers.phone!) : undefined),
      mailbox: () => mailbox.makeFor('b'),
    })

    try {
      // PC-A saves a memory while Phone is online; PC-B is offline.
      managers.a.addManualFact('项目 A 的发布分支是 release/2.0', 'project')
      await new Promise(r => setTimeout(r, 20))
      expect(managers.phone.list()).toHaveLength(1)
      expect(managers.b.list()).toHaveLength(0)

      // Strictly ZERO mailbox calls while switch is off.
      expect(mailbox.stats().putCount).toBe(0)
      expect(mailbox.stats().pullCount).toBe(0)

      // User goes home: Phone disconnects from A and connects to B.
      phoneOnlineToA = false
      phoneOnlineToB = true
      await managers.phone.syncAll()
      expect(managers.b.list()).toHaveLength(1)
      expect(managers.b.list()[0]!.kind).toBe('fact')
      expect((managers.b.list()[0] as { content: string }).content).toContain('release/2.0')
      expect(mailbox.stats().putCount).toBe(0)
    } finally {
      Object.values(managers).forEach(m => m.close())
    }
  })

  it('encrypts, delivers, and burns offline mailbox envelopes when user opts in', async () => {
    const mailbox = createInMemoryMailbox()
    const onPrefs: MemoryPrefs = { ...defaultMemoryPrefs(), offlineMailboxEnabled: true }
    let phoneOnline = true

    const mac = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'mac',
      selfDeviceName: () => '书房Mac',
      nodes: () => [
        { nodeId: 'mac', name: '书房Mac', platform: 'darwin', online: true, hostDeviceId: 'mac', self: true },
        { nodeId: 'phone', name: '随身手机', platform: 'android', online: phoneOnline, hostDeviceId: 'phone' },
      ],
      memoryPrefs: () => onPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: id => (id === 'phone' && phoneOnline ? makeFakeClient(phone) : undefined),
      mailbox: () => mailbox.makeFor('mac'),
    })
    const phone = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone',
      selfDeviceName: () => '随身手机',
      nodes: () => [
        { nodeId: 'phone', name: '随身手机', platform: 'android', online: true, hostDeviceId: 'phone', self: true },
        { nodeId: 'mac', name: '书房Mac', platform: 'darwin', online: false, hostDeviceId: 'mac' },
      ],
      memoryPrefs: () => onPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
      mailbox: () => mailbox.makeFor('phone'),
    })

    try {
      // Initial handshake shares the Sync Key over Noise E2EE.
      await mac.syncWithPeer('phone')

      // Phone goes offline before Mac writes a secret memory.
      phoneOnline = false
      const secretText = '明天的客户报价底价是 18.5 万'
      mac.addManualFact(secretText, 'project')
      await new Promise(r => setTimeout(r, 30))

      // Mailbox holds only opaque ciphertext (server cannot see plaintext).
      expect(mailbox.rows).toHaveLength(1)
      expect(Buffer.from(mailbox.rows[0]!.ciphertextBase64, 'base64').toString('utf8')).not.toContain('18.5')

      // Phone comes online, pulls from mailbox, decrypts locally, and burns server copy.
      await phone.syncAll()
      expect(phone.list()).toHaveLength(1)
      expect((phone.list()[0] as { content: string }).content).toBe(secretText)
      expect(mailbox.rows).toHaveLength(0)
    } finally {
      mac.close()
      phone.close()
    }
  })

  it('records mailbox pull/ack errors in status while preserving syncAll summary contract', async () => {
    const stateDir = tempDir()
    const key = loadOrCreateSyncKey(stateDir)
    const onPrefs: MemoryPrefs = { ...defaultMemoryPrefs(), offlineMailboxEnabled: true }
    let mode: 'pull-fail' | 'ack-fail' | 'ok' = 'pull-fail'
    let ackCalls = 0
    const envelope = { envelopeId: 'e-1', senderNodeId: 'mac', ...encryptEnvelope(key, { ops: [] }) }
    const failingMailbox: MailboxTransport = {
      put: async () => ({ envelopeId: 'unused', expiresAt: Date.now() + 1000 }),
      pull: async () => {
        if (mode === 'pull-fail') throw new Error('MAILBOX_PULL_401')
        return [envelope]
      },
      ack: async () => {
        ackCalls += 1
        if (mode === 'ack-fail') throw new Error('MAILBOX_ACK_500')
        return { deleted: 1 }
      },
    }

    const manager = new SuperMemoryManager({
      stateDir,
      selfNodeId: () => 'phone',
      selfDeviceName: () => 'Phone',
      nodes: () => [],
      memoryPrefs: () => onPrefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
      mailbox: () => failingMailbox,
    })
    try {
      const summary1 = await manager.syncAll()
      expect(summary1).toEqual({ peersSynced: 0, pulled: 0, pushed: 0, mailboxPulled: 0 })
      expect(manager.status().error).toBe('MAILBOX_PULL_401')
      expect(ackCalls).toBe(0)

      mode = 'ack-fail'
      const summary2 = await manager.syncAll()
      expect(summary2).toEqual({ peersSynced: 0, pulled: 0, pushed: 0, mailboxPulled: 0 })
      expect(manager.status().error).toBe('MAILBOX_ACK_500')
      expect(manager.status().pendingMailboxCount).toBe(0)

      mode = 'ok'
      await manager.syncAll()
      expect(manager.status().error).toBeUndefined()
      expect(ackCalls).toBe(2)
    } finally {
      manager.close()
    }
  })
})
