/**
 * Orchestrator for Cross-Device Super Memory & Deterministic Backup Worker.
 *
 * Responsibilities:
 * - Own `SuperMemoryStore`, `BackupClient`, serial post-turn Worker queue, and Sync Key.
 * - Hybrid distillation: immediate on file changes / sub-agent completion / explicit notes;
 *   buffered (3 turns or 45s idle) for pure chat.
 * - Equal-peer watermark sync over Noise E2EE + optional zero-knowledge offline mailbox
 *   (strictly 0 server requests when `offlineMailboxEnabled` is false).
 * - Universal explicit batch backup (`backupExplicitFiles`) supporting single files,
 *   multiple files, and folders with safety pre-scan.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { RemoteFsGuard, sha256File, type BackupReceipt, type MemoryRpcMethod } from 'ds-harness-remote/internal'
import { BackupClient, type BackupPeerTarget } from './backup-client.js'
import {
  chooseCanonicalSyncKey,
  decryptEnvelope,
  encryptEnvelope,
  loadOrCreateSyncKey,
  loadSyncKey,
  saveSyncKey,
  type MemorySyncKey,
} from './memory-crypto.js'
import { distillMemoryTurn, type DistillLlm } from './memory-distiller.js'
import { SuperMemoryStore } from './memory-store.js'
import { extractSmartPeek } from './smart-peek.js'
import type {
  BackupJobProgress,
  BackupPrefs,
  BackupStatusSnapshot,
  CompactSearchResult,
  MemoryArtifact,
  MemoryFact,
  MemoryItem,
  MemoryListQuery,
  MemoryOpLogEntry,
  MemoryPrefs,
  MemoryRecallResult,
  MemoryStatusSnapshot,
  TurnRecallResult,
} from './memory-types.js'
import type { MeshNode } from './types.js'

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'node_modules', '.git', 'dist', 'build', '.next'])
const MAX_AUTO_FOLDER_FILES = 50
const MAX_AUTO_FOLDER_BYTES = 200 * 1024 * 1024
const CHAT_BUFFER_TURNS = 3
const CHAT_BUFFER_IDLE_MS = 15_000

export interface MailboxTransport {
  put(input: {
    senderNodeId: string
    recipientNodeIds: string[]
    ciphertextBase64: string
    nonceBase64: string
    keyId: string
  }): Promise<{ envelopeId: string; expiresAt: number }>
  pull(): Promise<Array<{
    envelopeId: string
    senderNodeId: string
    ciphertextBase64: string
    nonceBase64: string
    keyId: string
  }>>
  ack(envelopeIds: string[]): Promise<unknown>
}

export interface TurnCompleteInput {
  sessionId?: string
  userText: string
  assistantText: string
  touchedFiles: string[]
  toolActions?: string[]
  subAgentText?: string
  alreadyBackedUpPaths?: string[]
  hasSubAgent?: boolean
  llm?: DistillLlm
  route?: { provider: string; model: string }
}

export interface ExplicitBackupResult {
  needsConfirmation?: boolean
  fileCount?: number
  totalBytes?: number
  previewFiles?: string[]
  episodeId?: string
  receipts: BackupReceipt[]
  skipped: Array<{ path: string; reason: string }>
  failed: Array<{ path: string; error: string }>
  summary: string
}

export interface SuperMemoryManagerDeps {
  stateDir: string
  selfNodeId: () => string
  selfDeviceName: () => string
  nodes: () => MeshNode[]
  memoryPrefs: () => MemoryPrefs
  backupPrefs: () => BackupPrefs
  backupTarget: (nodeId: string) => BackupPeerTarget | undefined
  peerMemoryClient: (nodeId: string) => BackupPeerTarget['client'] | undefined
  mailbox?: () => MailboxTransport | undefined
  onEvent?: (event: { type: 'memory_updated' | 'backup_progress'; payload: unknown }) => void
}

function shouldIgnoreEntry(name: string): boolean {
  return IGNORED_NAMES.has(name) || name.startsWith('~$') || name.endsWith('.tmp') || name.endsWith('.part')
}

export class SuperMemoryManager {
  readonly store: SuperMemoryStore
  private readonly backupClient: BackupClient
  private readonly guard: RemoteFsGuard
  private readonly jobs = new Map<string, BackupJobProgress>()
  private readonly incognitoSessions = new Set<string>()
  private readonly chatBuffers = new Map<string, { turns: TurnCompleteInput[]; timer?: ReturnType<typeof setTimeout> }>()
  private workerQueue: Promise<unknown> = Promise.resolve()
  private lastSyncAt?: number
  private lastReceipt?: BackupReceipt
  private syncing = false
  private lastError?: string
  private pendingMailboxCount = 0
  private syncKey?: MemorySyncKey
  private closed = false

  constructor(private readonly deps: SuperMemoryManagerDeps) {
    this.store = new SuperMemoryStore(deps.stateDir, deps.selfNodeId)
    this.guard = new RemoteFsGuard({ stateDir: deps.stateDir })
    this.syncKey = loadSyncKey(deps.stateDir)
    this.backupClient = new BackupClient(deps.stateDir, progress => {
      this.jobs.set(progress.jobId, progress)
      // Bound retained job history.
      if (this.jobs.size > 40) {
        const oldest = [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0]
        if (oldest) this.jobs.delete(oldest.jobId)
      }
      this.deps.onEvent?.({ type: 'backup_progress', payload: progress })
    })
  }

  close(): void {
    this.closed = true
    for (const buf of this.chatBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer)
    }
    this.chatBuffers.clear()
    this.store.close()
  }

  /** Clear transient runtime state on unpair/re-pair while keeping SQLite open. */
  resetForUnpair(): void {
    for (const buf of this.chatBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer)
    }
    this.chatBuffers.clear()
    this.incognitoSessions.clear()
    this.pendingMailboxCount = 0
    this.lastError = undefined
    this.syncing = false
    this.closed = false
  }

  private ensureSyncKey(): MemorySyncKey {
    this.syncKey ??= loadOrCreateSyncKey(this.deps.stateDir)
    return this.syncKey
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.workerQueue.then(fn)
    this.workerQueue = next.catch(() => undefined)
    return next
  }

  isIncognito(sessionId?: string): boolean {
    if (this.deps.memoryPrefs().incognito) return true
    return sessionId !== undefined && this.incognitoSessions.has(sessionId)
  }

  setSessionIncognito(enabled: boolean, sessionId?: string): void {
    if (!sessionId) return
    if (enabled) this.incognitoSessions.add(sessionId)
    else this.incognitoSessions.delete(sessionId)
  }

  status(): MemoryStatusSnapshot {
    const counts = this.store.counts()
    const prefs = this.deps.memoryPrefs()
    return {
      prefs,
      episodeCount: counts.episodes,
      factCount: counts.facts,
      pendingMailboxCount: this.pendingMailboxCount,
      ...(this.lastSyncAt === undefined ? {} : { lastSyncAt: this.lastSyncAt }),
      syncing: this.syncing,
      serverStorageMode: prefs.offlineMailboxEnabled ? 'encrypted-mailbox' : 'zero-storage',
      ...(this.syncKey === undefined ? {} : { syncKeyId: this.syncKey.keyId }),
      ...(this.lastError === undefined ? {} : { error: this.lastError }),
    }
  }

  backupStatus(localStats: { usedBytes: number; fileCount: number } = { usedBytes: 0, fileCount: 0 }): BackupStatusSnapshot {
    const prefs = this.deps.backupPrefs()
    const targetNode = prefs.targetNodeId ? this.deps.nodes().find(n => n.nodeId === prefs.targetNodeId) : undefined
    return {
      prefs,
      ...(targetNode === undefined ? {} : { targetNodeName: targetNode.name }),
      targetOnline: targetNode?.online === true,
      localUsedBytes: localStats.usedBytes,
      localFileCount: localStats.fileCount,
      jobs: [...this.jobs.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 15),
      ...(this.lastReceipt === undefined ? {} : { lastReceipt: this.lastReceipt }),
    }
  }

  list(query: MemoryListQuery = {}): MemoryItem[] {
    return this.store.listMemories(query)
  }

  addManualFact(content: string, category: MemoryFact['category'] = 'note'): MemoryFact {
    const { fact, op } = this.store.upsertFact({
      originDeviceName: this.deps.selfDeviceName(),
      category,
      content,
    })
    this.deps.onEvent?.({ type: 'memory_updated', payload: { kind: 'fact', id: fact.id } })
    void this.propagateOps([op])
    return fact
  }

  updateItem(kind: 'episode' | 'fact', id: string, patch: { title?: string; summary?: string; content?: string; category?: MemoryFact['category'] }): MemoryItem | undefined {
    if (kind === 'fact') {
      const existing = this.store.getFact(id)
      if (!existing) return undefined
      const { fact, op } = this.store.upsertFact({
        id,
        originNodeId: existing.originNodeId,
        originDeviceName: existing.originDeviceName,
        category: patch.category ?? existing.category,
        content: patch.content ?? existing.content,
        tags: existing.tags,
      })
      this.deps.onEvent?.({ type: 'memory_updated', payload: { kind: 'fact', id } })
      void this.propagateOps([op])
      return fact
    }
    const existing = this.store.getEpisode(id)
    if (!existing) return undefined
    const { episode, op } = this.store.upsertEpisode({
      id,
      originNodeId: existing.originNodeId,
      originDeviceName: existing.originDeviceName,
      sessionId: existing.sessionId,
      title: patch.title ?? existing.title,
      summary: patch.summary ?? existing.summary,
      details: existing.details,
      openLoops: existing.openLoops,
      artifacts: existing.artifacts,
      tags: existing.tags,
    })
    this.deps.onEvent?.({ type: 'memory_updated', payload: { kind: 'episode', id } })
    void this.propagateOps([op])
    return episode
  }

  async forget(kind: 'episode' | 'fact', id: string, deleteBackup = false): Promise<{ deleted: boolean; deletedBackups: number }> {
    const result = this.store.forgetItem(kind, id)
    if (!result.deleted) return { deleted: false, deletedBackups: 0 }
    let deletedBackups = 0
    if (deleteBackup && result.item?.kind === 'episode') {
      for (const art of result.item.artifacts) {
        if (!art.backup) continue
        const client = this.deps.peerMemoryClient(art.backup.deviceNodeId)
        if (!client) continue
        await client.rpc('mesh.backup.delete', {
          originNodeId: art.originNodeId,
          originPath: art.originPath,
          backupPath: art.backup.backupPath,
        }).then(() => { deletedBackups += 1 }).catch(() => undefined)
      }
    }
    this.deps.onEvent?.({ type: 'memory_updated', payload: { kind, id, deleted: true } })
    if (result.op) void this.propagateOps([result.op])
    return { deleted: true, deletedBackups }
  }

  private deviceStatusLines(): string[] {
    const backupTargetId = this.deps.backupPrefs().enabled ? this.deps.backupPrefs().targetNodeId : undefined
    return this.deps.nodes().map(n => {
      const role = n.self ? ', self' : n.nodeId === backupTargetId ? ', backup' : ''
      return `${n.name}(${n.online ? 'ONLINE' : 'OFFLINE'}${role})`
    })
  }

  /** L0a: static routing rule + stably ordered core profile/preference facts. */
  renderCoreSection(): string {
    if (!this.deps.memoryPrefs().enabled) return ''
    return this.store.renderCoreSection()
  }

  /** L0b: compact 1-line device status + top recent work episodes across all devices (excluding current session). */
  renderWorkRadar(excludeSessionId?: string): string {
    if (!this.deps.memoryPrefs().enabled) return ''
    return this.store.renderWorkRadar(this.deviceStatusLines(), { excludeSessionId })
  }

  /** L1: gated per-turn recall reading the current human prompt with per-session revision dedup. */
  recallForTurn(
    query: string,
    options: { excludeSessionId?: string; alreadyInjected?: ReadonlyMap<string, number> } = {},
  ): TurnRecallResult {
    if (!this.deps.memoryPrefs().enabled) {
      return { triggered: false, episodes: [], facts: [], promptBlock: '', injectedKeys: [] }
    }
    const peerNames = this.deps.nodes().filter(n => !n.self).map(n => n.name)
    return this.store.recallForTurn(query, {
      excludeSessionId: options.excludeSessionId,
      deviceNames: peerNames,
      alreadyInjected: options.alreadyInjected,
    })
  }

  /** L2 Step 1: compact search index. */
  searchCompact(
    query: string,
    options: { kind?: 'all' | 'episode' | 'fact'; device?: string; limit?: number } = {},
  ): CompactSearchResult {
    return this.store.searchCompact(query, options)
  }

  /** L2 Step 2: fetch full items by exact or unambiguous short-prefix IDs. */
  getItems(ids: readonly string[]): MemoryItem[] {
    return this.store.getItems(ids)
  }

  recall(query: string): MemoryRecallResult {
    if (!this.deps.memoryPrefs().enabled) {
      return { recentEpisodes: [], matchedEpisodes: [], matchedFacts: [], promptBlock: '' }
    }
    const backupTargetId = this.deps.backupPrefs().enabled ? this.deps.backupPrefs().targetNodeId : undefined
    const statusLines = this.deps.nodes().map(n => {
      const roleTag = n.self ? 'this device' : n.nodeId === backupTargetId ? 'configured backup device' : 'peer'
      return `${n.name} (${n.platform}, ${n.online ? 'ONLINE' : 'OFFLINE'}, ${roleTag})`
    })
    return this.store.recall(query, statusLines)
  }

  /** Hybrid trigger entry point invoked after each floating-orb turn. */
  onTurnComplete(input: TurnCompleteInput): void {
    const prefs = this.deps.memoryPrefs()
    if (!prefs.enabled || this.isIncognito(input.sessionId)) return
    const hasFiles = input.touchedFiles.length > 0
    const immediate = hasFiles || input.hasSubAgent === true || Boolean(input.subAgentText)
    if (immediate) {
      this.flushChatBuffer(input.sessionId ?? 'default')
      void this.enqueue(() => this.runPostTurnPipeline(input))
      return
    }
    const key = input.sessionId ?? 'default'
    let buf = this.chatBuffers.get(key)
    if (!buf) {
      buf = { turns: [] }
      this.chatBuffers.set(key, buf)
    }
    buf.turns.push(input)
    if (buf.timer) clearTimeout(buf.timer)
    if (buf.turns.length >= CHAT_BUFFER_TURNS) {
      this.flushChatBuffer(key)
    } else {
      buf.timer = setTimeout(() => this.flushChatBuffer(key), CHAT_BUFFER_IDLE_MS)
      buf.timer.unref?.()
    }
  }

  private flushChatBuffer(key: string): void {
    const buf = this.chatBuffers.get(key)
    if (!buf || buf.turns.length === 0) return
    if (buf.timer) clearTimeout(buf.timer)
    const turns = buf.turns.splice(0, buf.turns.length)
    this.chatBuffers.delete(key)
    const merged: TurnCompleteInput = {
      sessionId: turns[0]!.sessionId,
      userText: turns.map(t => t.userText).filter(Boolean).join('\n'),
      assistantText: turns.map(t => t.assistantText).filter(Boolean).join('\n'),
      touchedFiles: [...new Set(turns.flatMap(t => t.touchedFiles))],
      toolActions: [...new Set(turns.flatMap(t => t.toolActions ?? []))],
      subAgentText: turns.map(t => t.subAgentText ?? '').filter(Boolean).join('\n') || undefined,
      alreadyBackedUpPaths: [...new Set(turns.flatMap(t => t.alreadyBackedUpPaths ?? []))],
      llm: turns.at(-1)?.llm,
      route: turns.at(-1)?.route,
    }
    void this.enqueue(() => this.runPostTurnPipeline(merged))
  }

  private async runPostTurnPipeline(input: TurnCompleteInput): Promise<void> {
    if (this.closed) return
    const alreadyBacked = new Set((input.alreadyBackedUpPaths ?? []).map(p => resolve(p)))
    const candidateFiles = input.touchedFiles.filter(p => !alreadyBacked.has(resolve(p)))
    const artifacts = await this.collectAndBackup(
      candidateFiles.map(p => ({ path: p })),
      true,
    )
    const existingEpisode = input.sessionId ? this.store.getLatestSessionEpisode(input.sessionId) : undefined
    const coreFacts = this.store.listCoreProfileFacts(6, 6)
    const coreIds = new Set(coreFacts.map(f => f.id))
    const otherFacts = this.store.listMemories({ kind: 'fact', limit: 16 })
      .filter((item): item is MemoryFact => item.kind === 'fact' && !coreIds.has(item.id))
      .slice(0, 8)
    const existingFacts = [...coreFacts, ...otherFacts].map(f => ({
      id: f.id,
      category: f.category,
      content: f.content,
    }))
    const distilled = await distillMemoryTurn({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      userText: input.userText,
      assistantText: input.assistantText,
      deviceName: this.deps.selfDeviceName(),
      artifacts,
      hasSubAgent: input.hasSubAgent,
      ...(input.toolActions && input.toolActions.length > 0 ? { toolActions: input.toolActions } : {}),
      ...(input.subAgentText ? { subAgentText: input.subAgentText } : {}),
      ...(existingEpisode ? {
        existingEpisode: {
          title: existingEpisode.title,
          summary: existingEpisode.summary,
          openLoops: existingEpisode.openLoops,
          tags: existingEpisode.tags,
          artifactNames: existingEpisode.artifacts.map(a => a.fileName),
        },
      } : {}),
      ...(existingFacts.length > 0 ? { existingFacts } : {}),
    }, input.llm, input.route)

    const ops: MemoryOpLogEntry[] = []
    let updatedEpisodeId: string | undefined
    if (distilled.saveEpisode || artifacts.length > 0) {
      const { episode, op } = this.store.upsertEpisode({
        originDeviceName: this.deps.selfDeviceName(),
        sessionId: input.sessionId,
        title: distilled.title,
        summary: distilled.summary,
        openLoops: distilled.openLoops,
        artifacts,
        tags: distilled.tags,
        aliases: distilled.aliases,
      })
      updatedEpisodeId = episode.id
      ops.push(op)
    }

    // Always process explicit user facts even when saveEpisode === false (e.g. "叫我老高").
    for (const f of distilled.facts) {
      if (f.action === 'update' && f.targetId) {
        const existing = this.store.getFact(f.targetId)
        if (existing) {
          const saved = this.store.upsertFact({
            id: existing.id,
            originNodeId: existing.originNodeId,
            originDeviceName: existing.originDeviceName,
            category: f.category,
            content: f.content,
            tags: existing.tags,
          })
          if (!saved.deduplicated) ops.push(saved.op)
          continue
        }
      }
      const saved = this.store.upsertFact({
        originDeviceName: this.deps.selfDeviceName(),
        category: f.category,
        content: f.content,
      })
      if (!saved.deduplicated) ops.push(saved.op)
    }
    if (ops.length > 0) {
      this.deps.onEvent?.({
        type: 'memory_updated',
        payload: updatedEpisodeId ? { kind: 'episode', id: updatedEpisodeId } : { kind: 'fact' },
      })
      await this.propagateOps(ops)
    }
  }

  /**
   * Universal explicit batch backup (Lasso, voice/text, drag-drop, DSH other modes, external files).
   * Merges all files from one delegation into a single Episode memory with verified receipts.
   */
  async backupExplicitFiles(
    rawPaths: readonly string[],
    options: { note?: string; sessionId?: string; confirmLarge?: boolean; llm?: DistillLlm; route?: { provider: string; model: string } } = {},
  ): Promise<ExplicitBackupResult> {
    const entries: Array<{ path: string; relativePath?: string }> = []
    const skipped: Array<{ path: string; reason: string }> = []
    let folderTotalBytes = 0
    let folderFileCount = 0

    const walk = (rootDir: string, currentDir: string) => {
      for (const name of readdirSync(currentDir)) {
        if (shouldIgnoreEntry(name)) continue
        const abs = join(currentDir, name)
        if (!this.guard.allows(abs)) {
          skipped.push({ path: abs, reason: 'SENSITIVE_PATH_DENIED' })
          continue
        }
        let st
        try { st = statSync(abs) } catch { continue }
        if (st.isDirectory()) {
          walk(rootDir, abs)
        } else if (st.isFile()) {
          folderFileCount += 1
          folderTotalBytes += st.size
          entries.push({ path: abs, relativePath: join(basename(rootDir), relative(rootDir, abs)) })
        }
      }
    }

    for (const raw of rawPaths) {
      const abs = resolve(raw)
      if (!this.guard.allows(abs)) {
        skipped.push({ path: abs, reason: 'SENSITIVE_PATH_DENIED' })
        continue
      }
      if (!existsSync(abs)) {
        skipped.push({ path: abs, reason: 'FILE_NOT_FOUND' })
        continue
      }
      const st = statSync(abs)
      if (st.isDirectory()) {
        walk(abs, abs)
      } else if (st.isFile()) {
        entries.push({ path: abs })
      }
    }

    // Folder safety pre-scan confirmation.
    if (options.confirmLarge !== true && (folderFileCount > MAX_AUTO_FOLDER_FILES || folderTotalBytes > MAX_AUTO_FOLDER_BYTES)) {
      return {
        needsConfirmation: true,
        fileCount: entries.length,
        totalBytes: folderTotalBytes,
        previewFiles: entries.slice(0, 10).map(e => basename(e.path)),
        receipts: [],
        skipped,
        failed: [],
        summary: `检测到文件夹包含 ${entries.length} 个文件（约 ${(folderTotalBytes / (1024 * 1024)).toFixed(1)} MB），请确认后再执行批量备份。`,
      }
    }

    const artifacts = await this.collectAndBackup(entries, true)
    const receipts = artifacts.flatMap(a => a.backup ? [a.backup] : [])
    const failed = artifacts.filter(a => a.backupStatus === 'failed' || a.backupStatus === 'offline')
      .map(a => ({ path: a.originPath, error: a.backupError ?? a.backupStatus }))
    for (const a of artifacts) {
      if (a.backupStatus === 'skipped') skipped.push({ path: a.originPath, reason: a.backupError ?? 'skipped' })
    }

    // Always write/merge one Episode memory carrying verified receipts (unless incognito).
    let episodeId: string | undefined
    if (this.deps.memoryPrefs().enabled && !this.isIncognito(options.sessionId) && artifacts.length > 0) {
      const existingEpisode = options.sessionId ? this.store.getLatestSessionEpisode(options.sessionId) : undefined
      const distilled = await distillMemoryTurn({
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        userText: options.note ?? `备份 ${artifacts.map(a => a.fileName).join('、')}`,
        assistantText: `已完成 ${receipts.length}/${artifacts.length} 个文件的校验备份。`,
        deviceName: this.deps.selfDeviceName(),
        artifacts,
        note: options.note,
        ...(existingEpisode ? {
          existingEpisode: {
            title: existingEpisode.title,
            summary: existingEpisode.summary,
            openLoops: existingEpisode.openLoops,
            tags: existingEpisode.tags,
            artifactNames: existingEpisode.artifacts.map(a => a.fileName),
          },
        } : {}),
      }, options.llm, options.route)
      const saved = this.store.upsertEpisode({
        originDeviceName: this.deps.selfDeviceName(),
        sessionId: options.sessionId,
        title: distilled.title,
        summary: distilled.summary,
        openLoops: distilled.openLoops,
        artifacts,
        tags: [...distilled.tags, 'manual-backup'],
        aliases: distilled.aliases,
        forceNew: !options.sessionId,
      })
      episodeId = saved.episode.id
      this.deps.onEvent?.({ type: 'memory_updated', payload: { kind: 'episode', id: episodeId } })
      await this.propagateOps([saved.op])
    }

    const backupPrefs = this.deps.backupPrefs()
    const targetName = backupPrefs.targetNodeId ? this.deps.nodes().find(n => n.nodeId === backupPrefs.targetNodeId)?.name : undefined
    const summary = !backupPrefs.enabled || !backupPrefs.targetNodeId
      ? '尚未开启自动备份或未指定备份设备，请先在「设置 → 互联」中开启并选择备份设备。'
      : failed.length === 0 && receipts.length > 0
        ? `已校验备份 ${receipts.length} 个文件至「${targetName ?? '备份设备'}」，超级记忆已同步。`
        : `完成 ${receipts.length}/${artifacts.length} 个文件备份（${failed.length} 个失败或备份设备离线，记忆已如实标记未备份）。`

    return { episodeId, receipts, skipped, failed, summary }
  }

  private async collectAndBackup(
    candidates: Array<{ path: string; relativePath?: string }>,
    extractPeek: boolean,
  ): Promise<MemoryArtifact[]> {
    const backupPrefs = this.deps.backupPrefs()
    const memPrefs = this.deps.memoryPrefs()
    const target = backupPrefs.enabled && backupPrefs.targetNodeId
      ? this.deps.backupTarget(backupPrefs.targetNodeId)
      : undefined
    const selfId = this.deps.selfNodeId()
    const selfName = this.deps.selfDeviceName()
    const artifacts: MemoryArtifact[] = []
    const seen = new Set<string>()

    for (const candidate of candidates) {
      const abs = resolve(candidate.path)
      if (seen.has(abs)) continue
      seen.add(abs)
      const name = basename(abs)
      if (shouldIgnoreEntry(name) || !this.guard.allows(abs) || !existsSync(abs)) continue
      let st
      try { st = statSync(abs) } catch { continue }
      if (!st.isFile()) continue

      const { sha256, bytes } = sha256File(abs)
      const smartPeek = extractPeek && memPrefs.smartPeekEnabled ? extractSmartPeek(abs) : undefined

      if (!backupPrefs.enabled || !backupPrefs.targetNodeId) {
        artifacts.push({
          originNodeId: selfId, originDeviceName: selfName, originPath: abs, fileName: name,
          sha256, bytes, ...(smartPeek ? { smartPeek } : {}), backupStatus: 'skipped',
        })
        continue
      }
      if (bytes > backupPrefs.maxFileBytes) {
        artifacts.push({
          originNodeId: selfId, originDeviceName: selfName, originPath: abs, fileName: name,
          sha256, bytes, ...(smartPeek ? { smartPeek } : {}), backupStatus: 'skipped', backupError: 'FILE_TOO_LARGE',
        })
        continue
      }
      if (!target) {
        artifacts.push({
          originNodeId: selfId, originDeviceName: selfName, originPath: abs, fileName: name,
          sha256, bytes, ...(smartPeek ? { smartPeek } : {}), backupStatus: 'offline', backupError: 'BACKUP_DEVICE_OFFLINE',
        })
        continue
      }
      try {
        const receipt = await this.backupClient.backupFile(target, {
          originNodeId: selfId,
          originDeviceName: selfName,
          originPath: abs,
          ...(candidate.relativePath === undefined ? {} : { relativePath: candidate.relativePath }),
          maxFileBytes: backupPrefs.maxFileBytes,
        })
        this.lastReceipt = receipt
        artifacts.push({
          originNodeId: selfId, originDeviceName: selfName, originPath: abs, fileName: name,
          sha256, bytes, ...(smartPeek ? { smartPeek } : {}), backup: receipt, backupStatus: 'backed_up',
        })
      } catch (error) {
        artifacts.push({
          originNodeId: selfId, originDeviceName: selfName, originPath: abs, fileName: name,
          sha256, bytes, ...(smartPeek ? { smartPeek } : {}), backupStatus: 'failed',
          backupError: error instanceof Error ? error.message : 'backup_failed',
        })
      }
    }
    return artifacts
  }

  /** Handle inbound Host RPCs from authenticated Noise peers. */
  async handlePeerRpc(method: MemoryRpcMethod, params: unknown): Promise<unknown> {
    const rec = params && typeof params === 'object' ? params as Record<string, unknown> : {}
    switch (method) {
      case 'mesh.memory.watermarks':
        return { watermarks: this.store.watermarks(), keyId: this.syncKey?.keyId }
      case 'mesh.memory.pull': {
        const wm = (rec.watermarks && typeof rec.watermarks === 'object' ? rec.watermarks : {}) as Record<string, number>
        const limit = typeof rec.limit === 'number' ? Math.min(500, Math.max(1, rec.limit)) : 200
        return { ops: this.store.opsSince(wm, limit) }
      }
      case 'mesh.memory.push': {
        const ops = Array.isArray(rec.ops) ? rec.ops as MemoryOpLogEntry[] : []
        const result = this.store.applyRemoteOps(ops)
        if (result.applied > 0) {
          this.lastSyncAt = Date.now()
          this.deps.onEvent?.({ type: 'memory_updated', payload: { applied: result.applied } })
        }
        return result
      }
      case 'mesh.memory.keyExchange': {
        const incoming = rec.key as MemorySyncKey | undefined
        const local = this.ensureSyncKey()
        if (incoming && typeof incoming.keyId === 'string' && typeof incoming.keyBase64 === 'string') {
          const chosen = chooseCanonicalSyncKey(local, incoming)
          if (chosen.keyId !== local.keyId) {
            this.syncKey = chosen
            saveSyncKey(this.deps.stateDir, chosen)
          }
          return { key: chosen }
        }
        return { key: local }
      }
    }
  }

  /** Push new ops to all online peers immediately; deposit in encrypted mailbox ONLY if opted in. */
  private async propagateOps(ops: MemoryOpLogEntry[]): Promise<void> {
    if (ops.length === 0) return
    const allPeers = this.deps.nodes().filter(n => !n.self)
    const deliveredTo = new Set<string>()

    await Promise.all(allPeers.filter(n => n.online).map(async peer => {
      const client = this.deps.peerMemoryClient(peer.nodeId)
      if (!client) return
      try {
        await client.rpc('mesh.memory.push', { ops }, AbortSignal.timeout(10_000))
        deliveredTo.add(peer.nodeId)
        this.lastSyncAt = Date.now()
      } catch { /* peer may have just gone offline */ }
    }))

    // Strict zero-storage invariant: never touch server mailbox unless user explicitly turned it on.
    if (!this.deps.memoryPrefs().offlineMailboxEnabled) return
    const undelivered = allPeers.map(n => n.nodeId).filter(id => !deliveredTo.has(id))
    const mailbox = this.deps.mailbox?.()
    if (undelivered.length === 0 || !mailbox) return
    try {
      const key = this.ensureSyncKey()
      const env = encryptEnvelope(key, { ops })
      await mailbox.put({
        senderNodeId: this.deps.selfNodeId(),
        recipientNodeIds: undelivered,
        ciphertextBase64: env.ciphertextBase64,
        nonceBase64: env.nonceBase64,
        keyId: env.keyId,
      })
      this.pendingMailboxCount += 1
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'mailbox_put_failed'
    }
  }

  /** Equal-peer watermark reconciliation triggered on peer connect or manual Sync button. */
  async syncWithPeer(nodeId: string): Promise<{ pulled: number; pushed: number }> {
    const client = this.deps.peerMemoryClient(nodeId)
    if (!client) return { pulled: 0, pushed: 0 }
    // Exchange Sync Key over Noise E2EE so the server never sees it.
    if (this.deps.memoryPrefs().offlineMailboxEnabled || this.syncKey !== undefined) {
      const localKey = this.ensureSyncKey()
      const res = await client.rpc<{ key?: MemorySyncKey }>('mesh.memory.keyExchange', { key: localKey }, AbortSignal.timeout(8_000)).catch(() => undefined)
      if (res?.key && res.key.keyId !== localKey.keyId) {
        const chosen = chooseCanonicalSyncKey(localKey, res.key)
        this.syncKey = chosen
        saveSyncKey(this.deps.stateDir, chosen)
      }
    }
    const remoteWmRes = await client.rpc<{ watermarks?: Record<string, number> }>('mesh.memory.watermarks', {}, AbortSignal.timeout(10_000))
    const remoteWm = remoteWmRes.watermarks ?? {}
    const localWm = this.store.watermarks()
    const pullRes = await client.rpc<{ ops?: MemoryOpLogEntry[] }>('mesh.memory.pull', { watermarks: localWm, limit: 300 }, AbortSignal.timeout(15_000))
    const pulled = Array.isArray(pullRes.ops) && pullRes.ops.length > 0
      ? this.store.applyRemoteOps(pullRes.ops).applied
      : 0

    const toPush = this.store.opsSince(remoteWm, 300)
    let pushed = 0
    if (toPush.length > 0) {
      await client.rpc('mesh.memory.push', { ops: toPush }, AbortSignal.timeout(15_000))
      pushed = toPush.length
    }
    this.lastSyncAt = Date.now()
    if (pulled > 0) this.deps.onEvent?.({ type: 'memory_updated', payload: { pulled } })
    return { pulled, pushed }
  }

  async syncAll(): Promise<{ peersSynced: number; pulled: number; pushed: number; mailboxPulled: number }> {
    if (this.syncing) return { peersSynced: 0, pulled: 0, pushed: 0, mailboxPulled: 0 }
    this.syncing = true
    this.lastError = undefined
    let peersSynced = 0
    let pulled = 0
    let pushed = 0
    let mailboxPulled = 0
    try {
      for (const peer of this.deps.nodes().filter(n => !n.self && n.online)) {
        try {
          const res = await this.syncWithPeer(peer.nodeId)
          peersSynced += 1
          pulled += res.pulled
          pushed += res.pushed
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : 'sync_peer_failed'
        }
      }
      // Pull offline mailbox ONLY when opted in.
      if (this.deps.memoryPrefs().offlineMailboxEnabled) {
        try {
          const mailbox = this.deps.mailbox?.()
          const key = this.syncKey
          if (mailbox && key) {
            const envelopes = await mailbox.pull()
            const ackIds: string[] = []
            for (const env of envelopes) {
              try {
                const decoded = decryptEnvelope<{ ops?: MemoryOpLogEntry[] }>(key, env)
                if (Array.isArray(decoded.ops)) {
                  mailboxPulled += this.store.applyRemoteOps(decoded.ops).applied
                }
                ackIds.push(env.envelopeId)
              } catch {
                // Keep envelope if key hasn't synced from another peer yet.
              }
            }
            if (ackIds.length > 0) {
              await mailbox.ack(ackIds)
              this.pendingMailboxCount = Math.max(0, this.pendingMailboxCount - ackIds.length)
              this.lastSyncAt = Date.now()
              this.deps.onEvent?.({ type: 'memory_updated', payload: { mailboxPulled } })
            }
          }
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : 'mailbox_pull_failed'
        }
      }
      return { peersSynced, pulled, pushed, mailboxPulled }
    } finally {
      this.syncing = false
    }
  }
}
