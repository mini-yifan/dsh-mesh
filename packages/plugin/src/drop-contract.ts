/**
 * Wire contract for Orb Drop (cross-device quick file/folder send into `receiveDir`).
 *
 * Distinct from `mesh.backup.*`:
 * - Writes into the receiver's user-facing `receiveDir` (with non-destructive `(1)` renaming).
 * - Never writes into Super Memory or consumes model tokens.
 * - Uses the same `"DSHB"` raw binary framing over Noise IK for high-speed parallel transfer.
 */
import { z } from 'zod'

export const DROP_RECEIVE_CAPABILITY = 'mesh.drop.receive.v1'
export const DROP_BINARY_CAPABILITY = 'mesh.drop.binary.v1'

export const DROP_RPC_METHODS = [
  'mesh.drop.batchOpen',
  'mesh.drop.fileOpen',
  'mesh.drop.chunk',
  'mesh.drop.fileCommit',
  'mesh.drop.batchCommit',
  'mesh.drop.abort',
  'mesh.drop.notifyReceived',
] as const

export type DropRpcMethod = typeof DROP_RPC_METHODS[number]

export const DROP_RELAY_MAX_BYTES = 100 * 1024 * 1024 // 100 MiB
export const DROP_DIRECT_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB
export const DROP_MAX_CHUNK_BYTES = 1024 * 1024 // 1 MiB safety cap per frame

export const dropBatchItemSchema = z.object({
  kind: z.enum(['file', 'dir']),
  topName: z.string().min(1).max(255),
  relativePath: z.string().max(4096).optional(),
  size: z.number().int().min(0).optional(),
}).strict()

export const dropBatchOpenParamsSchema = z.object({
  batchId: z.string().min(1).max(128),
  senderNodeId: z.string().min(1).max(128),
  senderDeviceName: z.string().min(1).max(128),
  items: z.array(dropBatchItemSchema).max(20_000),
  emptyDirs: z.array(z.string().min(1).max(4096)).max(10_000).optional(),
}).strict()

export const dropFileOpenParamsSchema = z.object({
  batchId: z.string().min(1).max(128),
  fileId: z.string().min(1).max(128),
  relativePath: z.string().min(1).max(4096),
  fileName: z.string().min(1).max(255),
  totalBytes: z.number().int().min(0).max(DROP_DIRECT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  chunkSize: z.number().int().min(16 * 1024).max(DROP_MAX_CHUNK_BYTES),
}).strict()

export const dropChunkParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  index: z.number().int().min(0),
  offset: z.number().int().min(0),
  compressed: z.boolean().optional(),
  rawLength: z.number().int().min(0).max(DROP_MAX_CHUNK_BYTES * 2),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Optional fallback when peer does not advertise binary framing. */
  dataBase64: z.string().max(Math.ceil((DROP_MAX_CHUNK_BYTES * 2) / 3) * 4 + 8).optional(),
}).strict()

export const dropFileCommitParamsSchema = z.object({
  transferId: z.string().min(1).max(128),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  totalBytes: z.number().int().min(0).max(DROP_DIRECT_MAX_BYTES),
}).strict()

export const dropBatchCommitParamsSchema = z.object({
  batchId: z.string().min(1).max(128),
  savedPaths: z.array(z.string().min(1).max(4096)).max(20_000),
  totalBytes: z.number().int().min(0),
  itemCount: z.number().int().min(0),
  label: z.string().min(1).max(255),
}).strict()

export const dropAbortParamsSchema = z.object({
  batchId: z.string().min(1).max(128).optional(),
  transferId: z.string().min(1).max(128).optional(),
}).strict()

export const dropNotifyReceivedParamsSchema = z.object({
  senderNodeId: z.string().min(1).max(128),
  senderDeviceName: z.string().min(1).max(128),
  receiveDir: z.string().min(1).max(4096),
  savedPaths: z.array(z.string().min(1).max(4096)).max(20_000),
  totalBytes: z.number().int().min(0),
  itemCount: z.number().int().min(0),
  label: z.string().min(1).max(255),
}).strict()

export const dropMethodSchemas = {
  'mesh.drop.batchOpen': dropBatchOpenParamsSchema,
  'mesh.drop.fileOpen': dropFileOpenParamsSchema,
  'mesh.drop.chunk': dropChunkParamsSchema,
  'mesh.drop.fileCommit': dropFileCommitParamsSchema,
  'mesh.drop.batchCommit': dropBatchCommitParamsSchema,
  'mesh.drop.abort': dropAbortParamsSchema,
  'mesh.drop.notifyReceived': dropNotifyReceivedParamsSchema,
} as const

export interface DropBatchOpenResult {
  batchId: string
  receiveDir: string
  topNameMap: Record<string, string>
  createdDirs: string[]
}

export interface DropFileOpenResult {
  transferId: string
  targetPath: string
  chunkSize: number
}

export interface DropFileCommitResult {
  savedPath: string
  bytes: number
  sha256: string
}

export interface DropBatchCommitResult {
  ok: true
  eventId: string
  receiveDir: string
}

export interface DropReceivedEvent {
  seq: number
  eventId: string
  batchId: string
  senderNodeId: string
  senderDeviceName: string
  receiveDir: string
  savedPaths: string[]
  itemCount: number
  totalBytes: number
  label: string
  receivedAt: number
}
