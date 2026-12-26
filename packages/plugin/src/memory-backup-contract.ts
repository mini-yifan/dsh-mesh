/**
 * Wire contract for Cross-Device Super Memory sync and High-Speed Atomic Backup.
 */
import { z } from 'zod'

export const MEMORY_SYNC_CAPABILITY = 'mesh.memory.sync.v1'
export const BACKUP_TRANSFER_CAPABILITY = 'mesh.backup.transfer.v1'
export const BACKUP_BINARY_CAPABILITY = 'mesh.backup.binary.v1'

export const MEMORY_RPC_METHODS = [
  'mesh.memory.watermarks',
  'mesh.memory.pull',
  'mesh.memory.push',
  'mesh.memory.keyExchange',
] as const

export const BACKUP_RPC_METHODS = [
  'mesh.backup.probe',
  'mesh.backup.chunk',
  'mesh.backup.commit',
  'mesh.backup.abort',
  'mesh.backup.delete',
  'mesh.backup.stats',
] as const

export type MemoryRpcMethod = typeof MEMORY_RPC_METHODS[number]
export type BackupRpcMethod = typeof BACKUP_RPC_METHODS[number]

export const BACKUP_RELAY_MAX_BYTES = 100 * 1024 * 1024
export const BACKUP_DIRECT_MAX_BYTES = 500 * 1024 * 1024
export const BACKUP_MAX_CHUNK_BYTES = 1024 * 1024 // 1 MiB safety cap per frame

export const zipEntryFingerprintSchema = z.object({
  index: z.number().int().min(0),
  name: z.string().min(1).max(1024),
  crc32: z.number().int().min(0),
  compressedSize: z.number().int().min(0),
  sliceOffset: z.number().int().min(0),
  sliceLength: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
export type ZipEntryFingerprint = z.infer<typeof zipEntryFingerprintSchema>

export const blockFingerprintSchema = z.object({
  index: z.number().int().min(0),
  offset: z.number().int().min(0),
  length: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
export type BlockFingerprint = z.infer<typeof blockFingerprintSchema>

export const backupProbeParamsSchema = z.object({
  originNodeId: z.string().min(1).max(128),
  originDeviceName: z.string().min(1).max(128),
  originPath: z.string().min(1).max(4096),
  relativePath: z.string().max(4096).optional(),
  fileName: z.string().min(1).max(255),
  totalBytes: z.number().int().min(0).max(BACKUP_DIRECT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  chunkSize: z.number().int().min(16 * 1024).max(BACKUP_MAX_CHUNK_BYTES),
  zipEntries: z.array(zipEntryFingerprintSchema).max(20_000).optional(),
  tailSliceLength: z.number().int().min(0).optional(),
  tailSliceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  blocks: z.array(blockFingerprintSchema).max(20_000).optional(),
}).strict()

export const backupChunkParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  index: z.number().int().min(0),
  compressed: z.boolean().optional(),
  rawLength: z.number().int().min(0).max(BACKUP_MAX_CHUNK_BYTES * 2),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Optional fallback when peer does not advertise binary framing. */
  dataBase64: z.string().max(Math.ceil((BACKUP_MAX_CHUNK_BYTES * 2) / 3) * 4 + 8).optional(),
}).strict()

export const backupCommitRecipeItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('copy'), srcOffset: z.number().int().min(0), length: z.number().int().min(0) }),
  z.object({ kind: z.literal('chunk'), index: z.number().int().min(0), length: z.number().int().min(0) }),
])
export type BackupCommitRecipeItem = z.infer<typeof backupCommitRecipeItemSchema>

export const backupCommitParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  totalBytes: z.number().int().min(0).max(BACKUP_DIRECT_MAX_BYTES),
  chunkCount: z.number().int().min(0).optional(),
  recipe: z.array(backupCommitRecipeItemSchema).max(40_000).optional(),
}).strict()

export const backupAbortParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  discardStaging: z.boolean().optional(),
}).strict()

export const backupDeleteParamsSchema = z.object({
  originNodeId: z.string().min(1).max(128),
  originPath: z.string().min(1).max(4096),
  backupPath: z.string().max(4096).optional(),
}).strict()

export const backupStatsParamsSchema = z.object({}).strict()

export interface BackupReceipt {
  deviceNodeId: string
  deviceName: string
  backupPath: string
  sha256: string
  bytes: number
  backedUpAt: number
  mode: 'instant' | 'zip-delta' | 'block-delta' | 'full'
  transferredBytes: number
  savedBytes: number
}

export interface BackupStatsResult {
  enabled: boolean
  backupDir: string
  usedBytes: number
  quotaBytes: number
  maxFileBytes: number
  fileCount: number
}

export const backupMethodSchemas = {
  'mesh.backup.probe': backupProbeParamsSchema,
  'mesh.backup.chunk': backupChunkParamsSchema,
  'mesh.backup.commit': backupCommitParamsSchema,
  'mesh.backup.abort': backupAbortParamsSchema,
  'mesh.backup.delete': backupDeleteParamsSchema,
  'mesh.backup.stats': backupStatsParamsSchema,
} as const
