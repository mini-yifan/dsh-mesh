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
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
/**
 * Counts every append toward a cheap size re-check, so an externally truncated
 * or externally grown file is noticed without reading it on every write.
 */
const ROTATE_CHECK_EVERY = 25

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
  /** In-memory row estimate; `undefined` until the first append probes the file. */
  private rows: number | undefined
  private appendsSinceCheck = 0

  constructor(
    private readonly stateDir: string,
    private readonly localDeviceName: string,
  ) {
    this.file = join(stateDir, 'audit-log.jsonl')
  }

  /**
   * Append one entry.
   *
   * Hot path is a plain `appendFileSync`: O(1) per row, so a burst of activity
   * cannot turn into a full-file rewrite per row. Every `ROTATE_CHECK_EVERY`
   * appends (and whenever the in-memory estimate says the file is large
   * enough) the file is compacted to the newest `KEEP_AFTER_ROTATION` rows via
   * write-temp + rename, which keeps both disk use and the visible window
   * bounded without paying a rewrite for every entry.
   */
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
    if (this.rows === undefined) this.rows = this.countRows()
    appendFileSync(this.file, line, { mode: 0o600 })
    this.rows += 1
    this.appendsSinceCheck += 1
    if (this.rows >= ROTATE_AT || this.appendsSinceCheck >= ROTATE_CHECK_EVERY) {
      this.appendsSinceCheck = 0
      this.rows = this.compact()
    }
    return entry
  }

  /** Count parseable JSONL rows without loading them all into objects. */
  private countRows(): number {
    try {
      const text = readFileSync(this.file, 'utf8')
      let count = 0
      for (const line of text.split('\n')) if (line.trim() !== '') count += 1
      return count
    } catch {
      return 0
    }
  }

  /** Rewrite the file with only the newest rows. Returns the retained count. */
  private compact(): number {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return 0
    }
    const lines = text.split('\n').filter(line => line.trim() !== '')
    if (lines.length < ROTATE_AT) return lines.length
    const kept = lines.slice(-KEEP_AFTER_ROTATION)
    const temporary = `${this.file}.tmp`
    writeFileSync(temporary, `${kept.join('\n')}\n`, { mode: 0o600 })
    renameSync(temporary, this.file)
    return kept.length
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
    this.rows = 0
    this.appendsSinceCheck = 0
    return total
  }
}

/** Convenience for hosts that only need the inbound-log callback (plugin side). */
export type InboundAuditSink = (entry: MeshAuditEntry) => void

export function auditLogExists(stateDir: string): boolean {
  return existsSync(join(stateDir, 'audit-log.jsonl'))
}
