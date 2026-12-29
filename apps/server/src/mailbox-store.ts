import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const MAILBOX_MAX_CIPHERTEXT_BYTES = 256 * 1024
export const MAILBOX_MAX_PER_OWNER = 200
export const MAILBOX_MAX_BYTES_PER_OWNER = 2 * 1024 * 1024
export const MAILBOX_MAX_TOTAL_ENVELOPES = 4_000
export const MAILBOX_MAX_TOTAL_BYTES = 16 * 1024 * 1024
export const MAILBOX_DEFAULT_TTL_MS = 7 * 24 * 60 * 60_000
export const MAILBOX_MAX_TTL_MS = 14 * 24 * 60 * 60_000

function base64ByteLength(value: string): number {
  return Math.max(0, Buffer.byteLength(value, 'base64'))
}

export interface MailboxEnvelope {
  envelopeId: string
  owner: string
  senderNodeId: string
  pendingNodeIds: string[]
  ciphertextBase64: string
  nonceBase64: string
  keyId: string
  createdAt: number
  expiresAt: number
}

export interface MailboxPutInput {
  owner: string
  senderNodeId: string
  recipientNodeIds: string[]
  ciphertextBase64: string
  nonceBase64: string
  keyId: string
  ttlMs?: number
}

export interface MailboxPublicEnvelope {
  envelopeId: string
  senderNodeId: string
  ciphertextBase64: string
  nonceBase64: string
  keyId: string
  createdAt: number
  expiresAt: number
}

/**
 * Zero-knowledge offline encrypted mailbox store.
 *
 * Lazy persistence guarantee: if no client ever enables the offline mailbox
 * switch and calls `put()`, zero bytes and no file are ever written to disk.
 * Envelopes are physically removed as soon as all target nodes ACK receipt or
 * when TTL expires. Ciphertext is never logged.
 */
export class MailboxStore {
  private envelopes: MailboxEnvelope[] = []
  private loaded = false
  private persisted = false
  private readonly sweepTimer: ReturnType<typeof setInterval>

  constructor(private readonly file?: string) {
    this.sweepTimer = setInterval(() => {
      try { this.sweepExpired() } catch { /* best-effort background cleanup */ }
    }, 60_000)
    this.sweepTimer.unref?.()
  }

  close(): void {
    clearInterval(this.sweepTimer)
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    if (this.file === undefined || !existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { envelopes?: unknown }
      if (Array.isArray(raw.envelopes)) {
        this.envelopes = raw.envelopes.filter((item): item is MailboxEnvelope =>
          item !== null && typeof item === 'object'
          && typeof (item as MailboxEnvelope).envelopeId === 'string'
          && typeof (item as MailboxEnvelope).owner === 'string'
          && typeof (item as MailboxEnvelope).ciphertextBase64 === 'string'
          && Array.isArray((item as MailboxEnvelope).pendingNodeIds),
        )
        this.persisted = true
      }
    } catch {
      this.envelopes = []
    }
  }

  private flush(): void {
    if (this.file === undefined) return
    // Stay strictly zero-write until at least one envelope has actually been stored.
    if (!this.persisted && this.envelopes.length === 0) return
    const tmp = `${this.file}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(tmp, JSON.stringify({ v: 1, envelopes: this.envelopes }), { mode: 0o600 })
      renameSync(tmp, this.file)
      this.persisted = true
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* ignore cleanup failure (e.g. ENOENT or EISDIR) */ }
      throw error
    }
  }

  private commit(next: MailboxEnvelope[]): void {
    const previous = this.envelopes
    this.envelopes = next
    try {
      this.flush()
    } catch (error) {
      this.envelopes = previous
      throw error
    }
  }

  private sweepExpired(now = Date.now()): boolean {
    if (!this.loaded && this.envelopes.length === 0) return false
    const next = this.envelopes.filter(item => item.expiresAt > now && item.pendingNodeIds.length > 0)
    if (next.length === this.envelopes.length) return false
    this.commit(next)
    return true
  }

  put(input: MailboxPutInput, now = Date.now()): { envelopeId: string; expiresAt: number } {
    this.ensureLoaded()
    const ciphertextBytes = Buffer.from(input.ciphertextBase64, 'base64')
    if (ciphertextBytes.byteLength === 0) {
      throw new Error('MAILBOX_CIPHERTEXT_INVALID')
    }
    if (ciphertextBytes.byteLength > MAILBOX_MAX_CIPHERTEXT_BYTES) {
      throw new Error('MAILBOX_PAYLOAD_TOO_LARGE')
    }
    const recipients = [...new Set(input.recipientNodeIds.filter(id => typeof id === 'string' && id.trim() !== '' && id !== input.senderNodeId))]
    if (recipients.length === 0) {
      throw new Error('MAILBOX_NO_RECIPIENTS')
    }
    const active = this.envelopes.filter(item => item.expiresAt > now && item.pendingNodeIds.length > 0)
    const newBytes = ciphertextBytes.byteLength
    const ownerOthers = active
      .map((item, index) => ({ item, index }))
      .filter(entry => entry.item.owner === input.owner)
      .sort((a, b) => (b.item.createdAt - a.item.createdAt) || (b.index - a.index))
      .map(entry => entry.item)
    const ownerKeepIds = new Set<string>()
    let ownerBytes = newBytes
    for (const item of ownerOthers) {
      const size = base64ByteLength(item.ciphertextBase64)
      if (ownerKeepIds.size + 1 >= MAILBOX_MAX_PER_OWNER || ownerBytes + size > MAILBOX_MAX_BYTES_PER_OWNER) break
      ownerKeepIds.add(item.envelopeId)
      ownerBytes += size
    }
    const kept = active.filter(item => item.owner !== input.owner || ownerKeepIds.has(item.envelopeId))
    let totalBytes = newBytes
    for (const item of kept) totalBytes += base64ByteLength(item.ciphertextBase64)
    if (kept.length + 1 > MAILBOX_MAX_TOTAL_ENVELOPES || totalBytes > MAILBOX_MAX_TOTAL_BYTES) {
      throw new Error('MAILBOX_CAPACITY_EXCEEDED')
    }
    const ttlMs = Math.min(
      MAILBOX_MAX_TTL_MS,
      Math.max(60_000, typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) ? input.ttlMs : MAILBOX_DEFAULT_TTL_MS),
    )
    const envelope: MailboxEnvelope = {
      envelopeId: randomUUID(),
      owner: input.owner,
      senderNodeId: input.senderNodeId,
      pendingNodeIds: recipients,
      ciphertextBase64: input.ciphertextBase64,
      nonceBase64: input.nonceBase64,
      keyId: input.keyId,
      createdAt: now,
      expiresAt: now + ttlMs,
    }
    this.commit([...kept, envelope])
    return { envelopeId: envelope.envelopeId, expiresAt: envelope.expiresAt }
  }

  pull(owner: string, nodeId: string, now = Date.now()): MailboxPublicEnvelope[] {
    this.ensureLoaded()
    this.sweepExpired(now)
    return this.envelopes
      .filter(item => item.owner === owner && item.pendingNodeIds.includes(nodeId))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(item => ({
        envelopeId: item.envelopeId,
        senderNodeId: item.senderNodeId,
        ciphertextBase64: item.ciphertextBase64,
        nonceBase64: item.nonceBase64,
        keyId: item.keyId,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
      }))
  }

  ack(owner: string, nodeId: string, envelopeIds: readonly string[]): { deleted: number; remaining: number } {
    this.ensureLoaded()
    const targetIds = new Set(envelopeIds)
    let deleted = 0
    let changed = false
    const kept: MailboxEnvelope[] = []
    for (const item of this.envelopes) {
      if (item.owner === owner && targetIds.has(item.envelopeId) && item.pendingNodeIds.includes(nodeId)) {
        const nextPending = item.pendingNodeIds.filter(id => id !== nodeId)
        changed = true
        if (nextPending.length === 0) {
          deleted += 1
          continue
        }
        kept.push({ ...item, pendingNodeIds: nextPending })
      } else {
        kept.push(item)
      }
    }
    if (changed) this.commit(kept)
    return { deleted, remaining: kept.filter(item => item.owner === owner).length }
  }

  /** Called when a node is revoked so undelivered envelopes never linger forever. */
  removeNode(owner: string, nodeId: string): void {
    if (!this.loaded && (this.file === undefined || !existsSync(this.file))) return
    this.ensureLoaded()
    let changed = false
    const kept: MailboxEnvelope[] = []
    for (const item of this.envelopes) {
      if (item.owner === owner && item.pendingNodeIds.includes(nodeId)) {
        const nextPending = item.pendingNodeIds.filter(id => id !== nodeId)
        changed = true
        if (nextPending.length === 0) continue
        kept.push({ ...item, pendingNodeIds: nextPending })
      } else {
        kept.push(item)
      }
    }
    if (changed) this.commit(kept)
  }

  clearOwner(owner: string): { deleted: number } {
    this.ensureLoaded()
    const next = this.envelopes.filter(item => item.owner !== owner)
    const deleted = this.envelopes.length - next.length
    if (deleted > 0) this.commit(next)
    return { deleted }
  }

  /** Diagnostic helper for tests; never exposes plaintext or ciphertext. */
  countForOwner(owner: string): number {
    this.ensureLoaded()
    this.sweepExpired()
    return this.envelopes.filter(item => item.owner === owner).length
  }
}
