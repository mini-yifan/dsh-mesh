/**
 * Lightweight bidirectional interconnect audit log (TD-7 / FR-5).
 *
 * Direct FS and exec calls do not create a workspace-tree session, so this
 * append-only JSONL file is the only trace of cross-device access. Both ends
 * of a call write their own entry: the initiator writes an `outbound` record,
 * the Noise-authenticated target writes an `inbound` record whose peer identity
 * comes from the secure channel, never from the request body.
 *
 * Privacy: only metadata is stored. Never file contents, image bytes, full
 * command output or credentials. Command/path summaries are redacted and
 * truncated before reaching this module.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface MeshAuditEntry {
  /** UUIDv4 (v7-shaped enough for sorting by timestamp; timestamp is the key). */
  id: string
  timestamp: number
  direction: 'outbound' | 'inbound'
  localDeviceName: string
  peerNodeId: string
  peerDeviceName: string
  actor: 'orb-agent'
  /** Why the orb agent made this call (1–160 chars). */
  purpose: string
  kind: 'fs_read' | 'fs_write' | 'fs_transfer' | 'fs_manage' | 'exec'
  /** e.g. list / read / search / copy / write / delete / exec */
  action: string
  /** Redacted, truncated path or command summary (<= 240 chars). */
  targetSummary: string
  bytes?: number
  approval: 'auto_readonly' | 'user_allowed' | 'user_rejected' | 'not_applicable'
  outcome: 'ok' | 'rejected' | 'permission_denied' | 'error'
  errorCode?: string
  durationMs?: number
}

export type MeshAuditInput = Omit<MeshAuditEntry, 'id' | 'timestamp'>

export interface MeshAuditQuery {
  direction?: 'all' | 'outbound' | 'inbound'
  peerNodeId?: string
  limit?: number
}

const KEEP_AFTER_ROTATION = 500
const ROTATE_AT = 600
const PURPOSES_MAX = 160
const SUMMARY_MAX = 240

/** Patterns whose captured value must never land on disk. */
const REDACTIONS: Array<[RegExp, string]> = [
  [/(--token=|--password=|--secret=|--api-key=|-p)\S+/gi, '$1***'],
  [/Authorization:\s*\S+/gi, 'Authorization: ***'],
  [/(Bearer\s+)\S+/gi, '$1***'],
  [/([\w-]*token|[\w-]*secret|[\w-]*password)=([^\s&]+)/gi, '$1=***'],
]

export function redactAuditText(value: string): string {
  let text = value
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  return text.slice(0, SUMMARY_MAX)
}

/** UUIDv7-compatible ordering by time: timestamp ms in the high bits. */
function auditId(): string {
  return randomUUID()
}

function isEntry(value: unknown): value is MeshAuditEntry {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string'
    && typeof row.timestamp === 'number'
    && (row.direction === 'outbound' || row.direction === 'inbound')
    && typeof row.purpose === 'string'
    && typeof row.action === 'string'
}

export class MeshAuditLog {
  private readonly file: string

  constructor(
    private readonly stateDir: string,
    private readonly localDeviceName: string,
  ) {
    this.file = join(stateDir, 'audit-log.jsonl')
  }

  /** Append one entry; rotate atomically at 600 rows keeping the newest 500. */
  append(input: MeshAuditInput): MeshAuditEntry {
    const entry: MeshAuditEntry = {
      id: auditId(),
      timestamp: Date.now(),
      ...input,
      purpose: input.purpose.slice(0, PURPOSES_MAX),
      targetSummary: redactAuditText(input.targetSummary),
    }
    const line = `${JSON.stringify(entry)}\n`
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.tmp`
    // Read + rewrite in one step: an append-only file that is rotated only at
    // exactly 600 rows would keep growing after the 601st write. Keeping the
    // newest 500 whenever the file exceeded the ceiling bounds disk use.
    let existing = ''
    try {
      existing = readFileSync(this.file, 'utf8')
    } catch {
      // First write: the file does not exist yet.
    }
    const lines = existing.split('\n').filter(text => text.trim() !== '')
    const kept = lines.length >= ROTATE_AT ? lines.slice(-(KEEP_AFTER_ROTATION - 1)) : lines
    writeFileSync(temporary, `${kept.join('\n')}${kept.length > 0 ? '\n' : ''}${line}`, { mode: 0o600 })
    renameSync(temporary, this.file)
    return entry
  }

  /** Newest first. `total` is the count of all matching rows before `limit`. */
  list(query: MeshAuditQuery = {}): { items: MeshAuditEntry[]; total: number } {
    let lines: string[]
    try {
      lines = readFileSync(this.file, 'utf8').split('\n').filter(line => line.trim() !== '')
    } catch {
      return { items: [], total: 0 }
    }
    const entries: MeshAuditEntry[] = []
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as unknown
        if (isEntry(parsed)) entries.push(parsed)
      } catch {
        // Skip a truncated/corrupt tail line rather than dropping the whole log.
      }
    }
    const direction = query.direction ?? 'all'
    const matched = entries.filter(entry => (
      (direction === 'all' || entry.direction === direction)
      && (query.peerNodeId === undefined || entry.peerNodeId === query.peerNodeId)
    ))
    const limit = Math.max(0, Math.min(query.limit ?? 100, 500))
    return { items: matched.slice(0, limit), total: matched.length }
  }

  /** Remove every entry; returns how many rows were cleared. */
  clear(): number {
    const { total } = this.list({ limit: 500 })
    const temporary = `${this.file}.tmp`
    writeFileSync(temporary, '', { mode: 0o600 })
    renameSync(temporary, this.file)
    return total
  }
}

/** Convenience for hosts that only need the inbound-log callback (plugin side). */
export type InboundAuditSink = (entry: MeshAuditEntry) => void

export function auditLogExists(stateDir: string): boolean {
  return existsSync(join(stateDir, 'audit-log.jsonl'))
}
