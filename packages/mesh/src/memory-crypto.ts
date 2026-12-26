/**
 * Zero-knowledge Sync Key management, AES-256-GCM envelope encryption for the
 * optional offline encrypted mailbox, and sensitive credential redaction.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface MemorySyncKey {
  keyId: string
  keyBase64: string
  createdAt: number
}

export interface EncryptedMemoryEnvelope {
  keyId: string
  nonceBase64: string
  ciphertextBase64: string
}

function syncKeyFile(stateDir: string): string {
  return join(stateDir, 'memory-sync-key.json')
}

export function loadSyncKey(stateDir: string): MemorySyncKey | undefined {
  const file = syncKeyFile(stateDir)
  if (!existsSync(file)) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<MemorySyncKey>
    if (typeof raw.keyId !== 'string' || typeof raw.keyBase64 !== 'string') return undefined
    const buf = Buffer.from(raw.keyBase64, 'base64')
    if (buf.byteLength !== 32) return undefined
    return {
      keyId: raw.keyId,
      keyBase64: raw.keyBase64,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    }
  } catch {
    return undefined
  }
}

export function saveSyncKey(stateDir: string, key: MemorySyncKey): void {
  const file = syncKeyFile(stateDir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(key, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
}

export function loadOrCreateSyncKey(stateDir: string): MemorySyncKey {
  const existing = loadSyncKey(stateDir)
  if (existing) return existing
  const raw = randomBytes(32)
  const key: MemorySyncKey = {
    keyId: createHash('sha256').update(raw).digest('hex').slice(0, 16),
    keyBase64: raw.toString('base64'),
    createdAt: Date.now(),
  }
  saveSyncKey(stateDir, key)
  return key
}

/** Deterministic merge when two peers independently created keys before pairing. */
export function chooseCanonicalSyncKey(a: MemorySyncKey, b: MemorySyncKey): MemorySyncKey {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? a : b
  return a.keyId <= b.keyId ? a : b
}

export function encryptEnvelope(key: MemorySyncKey, payload: unknown): EncryptedMemoryEnvelope {
  const keyBuf = Buffer.from(key.keyBase64, 'base64')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyBuf, nonce)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    keyId: key.keyId,
    nonceBase64: nonce.toString('base64'),
    ciphertextBase64: Buffer.concat([ct, tag]).toString('base64'),
  }
}

export function decryptEnvelope<T = unknown>(key: MemorySyncKey, envelope: EncryptedMemoryEnvelope): T {
  if (envelope.keyId !== key.keyId) {
    throw new Error('SYNC_KEY_MISMATCH')
  }
  const keyBuf = Buffer.from(key.keyBase64, 'base64')
  const nonce = Buffer.from(envelope.nonceBase64, 'base64')
  const combined = Buffer.from(envelope.ciphertextBase64, 'base64')
  if (combined.byteLength < 17) throw new Error('ENVELOPE_CORRUPT')
  const ct = combined.subarray(0, combined.byteLength - 16)
  const tag = combined.subarray(combined.byteLength - 16)
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, nonce)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(plaintext.toString('utf8')) as T
}

const REDACT_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // API keys / tokens
  { pattern: /\b(sk-[A-Za-z0-9_-]{16,})\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\b(AKIA[0-9A-Z]{16})\b/g, replacement: '[REDACTED_ACCESS_KEY]' },
  { pattern: /\b(AIza[0-9A-Za-z_-]{30,})\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /(Bearer\s+)[A-Za-z0-9._\-+/=]{16,}/gi, replacement: '$1[REDACTED_TOKEN]' },
  // Passwords and secrets in prose or key-value assignments
  { pattern: /((?:password|passwd|pwd|密码|口令|secret|api[_ -]?key|access[_ -]?token)\s*[:=：是为]\s*["']?)[^\s"'，,。;；]{4,}/gi, replacement: '$1[REDACTED]' },
  // Verification codes in context
  { pattern: /((?:验证码|校验码|verification\s+code|otp|sms\s+code)\s*[:=：是为]?\s*)\d{4,8}\b/gi, replacement: '$1[REDACTED_CODE]' },
  // Bank card numbers (13-19 digits, optionally grouped by spaces/hyphens)
  { pattern: /(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g, replacement: '[REDACTED_CARD]' },
]

export function redactSensitiveText(text: string): string {
  let out = text
  for (const rule of REDACT_RULES) {
    out = out.replace(rule.pattern, rule.replacement)
  }
  return out
}
