import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const MAILBOX_MAX_CIPHERTEXT_BYTES = 256 * 1024
export const MAILBOX_MAX_PER_OWNER = 200
export const MAILBOX_MAX_BYTES_PER_OWNER = 4 * 1024 * 1024
export const MAILBOX_MAX_TOTAL_ENVELOPES = 2_000
export const MAILBOX_MAX_TOTAL_BYTES = 16 * 1024 * 1024
export const MAILBOX_DEFAULT_TTL_MS = 7 * 24 * 60 * 60_000
export const MAILBOX_MAX_TTL_MS = 14 * 24 * 60 * 60_000

function base64ByteLength(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.floor((value.length * 3) / 4) - padding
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
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify({ v: 1, envelopes: this.envelopes }), { mode: 0o600 })
    renameSync(tmp, this.file)
    this.persisted = true
  }

  private sweepExpired(now = Date.now(), persist = true): boolean {
    if (!this.loaded && this.envelopes.length === 0) return false
    const before = this.envelopes.length
    this.envelopes = this.envelopes.filter(item => item.expiresAt > now && item.pendingNodeIds.length > 0)
    const changed = this.envelopes.length !== before
    if (changed && persist) this.flush()
    return changed
  }

  put(input: MailboxPutInput, now = Date.now()): { envelopeId: string; expiresAt: number } {
    this.ensureLoaded()
    this.sweepExpired(now, false)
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
    const newBytes = ciphertextBytes.byteLength
    const ownerOthers = this.envelopes
      .filter(item => item.owner === input.owner)
      .sort((a, b) => b.createdAt - a.createdAt)
    const ownerKeepIds = new Set<string>()
    let ownerBytes = newBytes
    for (const item of ownerOthers) {
      const size = base64ByteLength(item.ciphertextBase64)
      if (ownerKeepIds.size + 1 >= MAILBOX_MAX_PER_OWNER || ownerBytes + size > MAILBOX_MAX_BYTES_PER_OWNER) continue
      ownerKeepIds.add(item.envelopeId)
      ownerBytes += size
    }
    const kept = this.envelopes.filter(item => item.owner !== input.owner || ownerKeepIds.has(item.envelopeId))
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
    this.envelopes = [...kept, envelope]
    this.flush()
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
    this.envelopes = kept
    if (changed) this.flush()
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
    this.envelopes = kept
    if (changed) this.flush()
  }

  clearOwner(owner: string): { deleted: number } {
    this.ensureLoaded()
    const before = this.envelopes.length
    this.envelopes = this.envelopes.filter(item => item.owner !== owner)
    const deleted = before - this.envelopes.length
    if (deleted > 0) this.flush()
    return { deleted }
  }

  /** Diagnostic helper for tests; never exposes plaintext or ciphertext. */
  countForOwner(owner: string): number {
    this.ensureLoaded()
    this.sweepExpired()
    return this.envelopes.filter(item => item.owner === owner).length
  }
}
