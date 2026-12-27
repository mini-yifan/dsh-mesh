/**
 * Shared types for Cross-Device Super Memory & Memory-Driven Precision Backup.
 */
import type { BackupReceipt } from 'ds-harness-remote/internal'

export type { BackupReceipt }

export interface MemoryArtifact {
  originNodeId: string
  originDeviceName: string
  originPath: string
  fileName: string
  sha256: string
  bytes: number
  /** Compact document topic excerpt extracted when Smart Peek is enabled. */
  smartPeek?: string
  /** Present ONLY after the backup receiver verified SHA-256 and atomically renamed the file. */
  backup?: BackupReceipt
  /** Honest status when backup was skipped or failed. */
  backupStatus: 'backed_up' | 'skipped' | 'offline' | 'failed'
  backupError?: string
}

export interface MemoryEpisode {
  id: string
  kind: 'episode'
  originNodeId: string
  originDeviceName: string
  sessionId?: string
  title: string
  summary: string
  details?: string
  openLoops: string[]
  artifacts: MemoryArtifact[]
  tags: string[]
  /** Optional colloquial search synonyms emitted during distillation for synonym recall. */
  aliases?: string[]
  createdAt: number
  updatedAt: number
  revision: number
}

export interface MemoryFact {
  id: string
  kind: 'fact'
  originNodeId: string
  originDeviceName: string
  category: 'preference' | 'project' | 'profile' | 'note'
  content: string
  tags: string[]
  createdAt: number
  updatedAt: number
  revision: number
}

export type MemoryItem = MemoryEpisode | MemoryFact

export type MemoryOpKind =
  | 'upsert_episode'
  | 'upsert_fact'
  | 'delete_episode'
  | 'delete_fact'

export interface MemoryOpLogEntry {
  originNodeId: string
  seq: number
  opId: string
  kind: MemoryOpKind
  targetId: string
  revision: number
  timestamp: number
  payload?: MemoryEpisode | MemoryFact
}

export interface MemoryPrefs {
  enabled: boolean
  /** Default false: server stores strictly 0 bytes. When true, stores keyless E2EE envelopes only. */
  offlineMailboxEnabled: boolean
  /** Extract compact heading/topic excerpt when manually backing up documents. */
  smartPeekEnabled: boolean
  /** Optional lightweight model override (`provider/model`). */
  distillModel?: string
  /** Temporary incognito flag for this device's floating orb. */
  incognito: boolean
}

export interface BackupPrefs {
  enabled: boolean
  /** User-selected peer nodeId to receive backups. Never hardcoded as a special role. */
  targetNodeId?: string
  /** Local directory used when THIS device is selected as the backup receiver by other devices. */
  backupDir?: string
  /** Default 100 MiB per file. */
  maxFileBytes: number
  /** Default 10 GiB total quota on the backup receiver. */
  quotaBytes: number
}

export interface BackupJobProgress {
  jobId: string
  fileName: string
  originPath: string
  targetNodeId: string
  targetDeviceName: string
  status: 'probing' | 'uploading' | 'verifying' | 'done' | 'failed'
  mode?: 'instant' | 'zip-delta' | 'block-delta' | 'full'
  transportMode?: string
  percent: number
  bytesSent: number
  totalBytes: number
  savedBytes: number
  speedBps: number
  error?: string
  startedAt: number
  updatedAt: number
}

export interface MemoryStatusSnapshot {
  prefs: MemoryPrefs
  episodeCount: number
  factCount: number
  pendingMailboxCount: number
  lastSyncAt?: number
  syncing: boolean
  serverStorageMode: 'zero-storage' | 'encrypted-mailbox'
  syncKeyId?: string
  error?: string
}

export interface BackupStatusSnapshot {
  prefs: BackupPrefs
  targetNodeName?: string
  targetOnline: boolean
  localUsedBytes: number
  localFileCount: number
  jobs: BackupJobProgress[]
  lastReceipt?: BackupReceipt
}

export interface MemoryListQuery {
  q?: string
  kind?: 'all' | 'episode' | 'fact'
  nodeId?: string
  limit?: number
}

export interface MemoryRecallResult {
  recentEpisodes: MemoryEpisode[]
  matchedEpisodes: MemoryEpisode[]
  matchedFacts: MemoryFact[]
  promptBlock: string
}

export interface MemoryArtifactIndexRow {
  artifactKey: string
  originNodeId: string
  originDeviceName: string
  originPath: string
  fileName: string
  latestEpisodeId: string
  sha256: string
  bytes: number
  smartPeek?: string
  backup?: BackupReceipt
  backupStatus: MemoryArtifact['backupStatus']
  updatedAt: number
}

export interface CompactEpisodeHit {
  id: string
  kind: 'episode'
  updatedAt: number
  device: string
  title: string
  summary: string
  files: Array<{ name: string; backedUp: boolean; backupDevice?: string }>
  openLoopsCount: number
}

export interface CompactFactHit {
  id: string
  kind: 'fact'
  category: MemoryFact['category']
  updatedAt: number
  device: string
  content: string
}

export interface CompactSearchResult {
  episodes: CompactEpisodeHit[]
  facts: CompactFactHit[]
}

export interface TurnRecallResult {
  triggered: boolean
  reason?: 'explicit-cue' | 'high-confidence' | 'anaphora-fallback'
  episodes: MemoryEpisode[]
  facts: MemoryFact[]
  promptBlock: string
  injectedKeys: Array<{ key: string; revision: number }>
}

export const defaultMemoryPrefs = (): MemoryPrefs => ({
  enabled: true,
  offlineMailboxEnabled: false,
  smartPeekEnabled: true,
  incognito: false,
})

export const defaultBackupPrefs = (): BackupPrefs => ({
  enabled: false,
  maxFileBytes: 100 * 1024 * 1024,
  quotaBytes: 10 * 1024 * 1024 * 1024,
})
