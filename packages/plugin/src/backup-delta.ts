/**
 * High-speed delta engine & smart compression selector for large files (10 MB – 100 MB+).
 * Pure TypeScript using Node builtins only (`node:crypto`, `node:fs`, `node:zlib`)
 * so it bundles cleanly into both desktop and Android PRoot builds.
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, fstatSync } from 'node:fs'
import { extname } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { BlockFingerprint, ZipEntryFingerprint } from './memory-backup-contract.js'

const COMPRESSIBLE_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.xml', '.svg',
  '.csv', '.tsv', '.log', '.sql', '.html', '.htm', '.css', '.scss', '.js', '.mjs', '.cjs', '.ts',
  '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.dart', '.c', '.h', '.cpp', '.cs',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.rtf', '.tex',
])

const ZIP_EXTS = new Set(['.docx', '.pptx', '.xlsx', '.zip', '.jar', '.epub', '.odt', '.odp', '.ods'])

export function isCompressibleExtension(fileName: string): boolean {
  return COMPRESSIBLE_EXTS.has(extname(fileName).toLowerCase())
}

export function isZipContainerExtension(fileName: string): boolean {
  return ZIP_EXTS.has(extname(fileName).toLowerCase())
}

/** Compress only when worthwhile (< 90% original size). */
export function smartCompress(data: Buffer, fileName: string): { payload: Buffer; compressed: boolean } {
  if (!isCompressibleExtension(fileName) || data.byteLength < 1024) {
    return { payload: data, compressed: false }
  }
  const zipped = gzipSync(data, { level: 1 })
  if (zipped.byteLength < data.byteLength * 0.9) {
    return { payload: zipped, compressed: true }
  }
  return { payload: data, compressed: false }
}

export function smartDecompress(data: Buffer, compressed: boolean): Buffer {
  return compressed ? gunzipSync(data) : data
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256File(filePath: string): { sha256: string; bytes: number } {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(256 * 1024)
    let offset = 0
    while (offset < size) {
      const read = readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset)
      if (read <= 0) break
      hash.update(read === buf.length ? buf : buf.subarray(0, read))
      offset += read
    }
    return { sha256: hash.digest('hex'), bytes: size }
  } finally {
    closeSync(fd)
  }
}

export interface ZipIndexResult {
  entries: ZipEntryFingerprint[]
  tailSliceOffset: number
  tailSliceLength: number
  tailSliceSha256: string
  totalBytes: number
}

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

/**
 * Compute byte-exact local-entry slices for a standard ZIP/OOXML file (`.docx`, `.pptx`, `.xlsx`).
 * Unchanged embedded images/slides share exact byte ranges so the receiver copies them locally
 * and reconstructs a bit-for-bit identical file whose SHA-256 matches the original.
 * Returns `undefined` for ZIP64 or non-standard archives so callers fall back cleanly.
 */
export function indexZipFile(filePath: string): ZipIndexResult | undefined {
  const fd = openSync(filePath, 'r')
  try {
    const totalBytes = fstatSync(fd).size
    if (totalBytes < 22) return undefined
    const searchLen = Math.min(totalBytes, 65_557)
    const tailBuf = Buffer.allocUnsafe(searchLen)
    readSync(fd, tailBuf, 0, searchLen, totalBytes - searchLen)
    let eocdPosInTail = -1
    for (let i = searchLen - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20)
        if (i + 22 + commentLen === searchLen) {
          eocdPosInTail = i
          break
        }
      }
    }
    if (eocdPosInTail < 0) return undefined
    const diskNo = tailBuf.readUInt16LE(eocdPosInTail + 4)
    const entryCount = tailBuf.readUInt16LE(eocdPosInTail + 10)
    const cdSize = tailBuf.readUInt32LE(eocdPosInTail + 12)
    const cdOffset = tailBuf.readUInt32LE(eocdPosInTail + 16)
    // Skip ZIP64 or multi-disk archives.
    if (diskNo !== 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return undefined
    if (entryCount === 0 || entryCount > 20_000 || cdOffset + cdSize > totalBytes) return undefined

    const cdBuf = Buffer.allocUnsafe(cdSize)
    if (readSync(fd, cdBuf, 0, cdSize, cdOffset) !== cdSize) return undefined

    const parsed: Array<{ name: string; crc32: number; compressedSize: number; localOffset: number }> = []
    let p = 0
    for (let i = 0; i < entryCount; i += 1) {
      if (p + 46 > cdBuf.length || cdBuf.readUInt32LE(p) !== CD_SIG) return undefined
      const crc32 = cdBuf.readUInt32LE(p + 16)
      const compressedSize = cdBuf.readUInt32LE(p + 20)
      const nameLen = cdBuf.readUInt16LE(p + 28)
      const extraLen = cdBuf.readUInt16LE(p + 30)
      const commentLen = cdBuf.readUInt16LE(p + 32)
      const localOffset = cdBuf.readUInt32LE(p + 42)
      if (p + 46 + nameLen + extraLen + commentLen > cdBuf.length) return undefined
      const name = cdBuf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
      parsed.push({ name, crc32, compressedSize, localOffset })
      p += 46 + nameLen + extraLen + commentLen
    }

    // Verify local entry offsets strictly increase and cover [0, cdOffset) cleanly.
    const sorted = [...parsed].sort((a, b) => a.localOffset - b.localOffset)
    if (sorted[0]!.localOffset !== 0) return undefined
    const lfhHeader = Buffer.allocUnsafe(4)
    const scratch = Buffer.allocUnsafe(128 * 1024)
    const entries: ZipEntryFingerprint[] = []

    const hashSlice = (start: number, length: number): string => {
      const h = createHash('sha256')
      let rem = length
      let pos = start
      while (rem > 0) {
        const toRead = Math.min(rem, scratch.length)
        const n = readSync(fd, scratch, 0, toRead, pos)
        if (n <= 0) throw new Error('ZIP_SLICE_READ_FAILED')
        h.update(n === scratch.length ? scratch : scratch.subarray(0, n))
        pos += n
        rem -= n
      }
      return h.digest('hex')
    }

    for (let i = 0; i < sorted.length; i += 1) {
      const cur = sorted[i]!
      const nextOffset = i + 1 < sorted.length ? sorted[i + 1]!.localOffset : cdOffset
      if (nextOffset <= cur.localOffset || nextOffset > totalBytes) return undefined
      if (readSync(fd, lfhHeader, 0, 4, cur.localOffset) !== 4 || lfhHeader.readUInt32LE(0) !== LFH_SIG) {
        return undefined
      }
      const sliceLength = nextOffset - cur.localOffset
      entries.push({
        index: i,
        name: cur.name,
        crc32: cur.crc32,
        compressedSize: cur.compressedSize,
        sliceOffset: cur.localOffset,
        sliceLength,
        sha256: hashSlice(cur.localOffset, sliceLength),
      })
    }

    const tailSliceLength = totalBytes - cdOffset
    const tailSliceSha256 = hashSlice(cdOffset, tailSliceLength)
    return { entries, tailSliceOffset: cdOffset, tailSliceLength, tailSliceSha256, totalBytes }
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

// FastCDC Gear table (deterministic 64-bit->32-bit mask derived from SHA-256).
const GEAR_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    const h = createHash('sha256').update(Buffer.from([i, 0x5a, 0xa5, 0x3c])).digest()
    table[i] = h.readUInt32LE(0)
  }
  return table
})()

const CDC_MIN = 64 * 1024
const CDC_AVG = 256 * 1024
const CDC_MAX = 1024 * 1024
const CDC_MASK_S = 0x0003ffff // ~256 KiB boundary
const CDC_MASK_L = 0x0000ffff // ~64 KiB boundary

/**
 * Content-defined chunking (FastCDC) for non-ZIP large files (`>= 1 MiB`).
 */
export function indexFileBlocks(filePath: string): BlockFingerprint[] {
  const fd = openSync(filePath, 'r')
  try {
    const totalBytes = fstatSync(fd).size
    const blocks: BlockFingerprint[] = []
    if (totalBytes === 0) return blocks
    const readBuf = Buffer.allocUnsafe(CDC_MAX)
    let fileOffset = 0
    let index = 0
    while (fileOffset < totalBytes) {
      const remaining = totalBytes - fileOffset
      const chunkCap = Math.min(remaining, CDC_MAX)
      const n = readSync(fd, readBuf, 0, chunkCap, fileOffset)
      if (n <= 0) break
      let cut = n
      if (n > CDC_MIN) {
        let fp = 0
        const mid = Math.min(n, CDC_AVG)
        for (let i = CDC_MIN; i < mid; i += 1) {
          fp = ((fp << 1) + GEAR_TABLE[readBuf[i]!]!) >>> 0
          if ((fp & CDC_MASK_S) === 0) {
            cut = i + 1
            break
          }
        }
        if (cut === n && n > mid) {
          for (let i = mid; i < n; i += 1) {
            fp = ((fp << 1) + GEAR_TABLE[readBuf[i]!]!) >>> 0
            if ((fp & CDC_MASK_L) === 0) {
              cut = i + 1
              break
            }
          }
        }
      }
      const slice = readBuf.subarray(0, cut)
      blocks.push({
        index,
        offset: fileOffset,
        length: cut,
        sha256: sha256Hex(slice),
      })
      fileOffset += cut
      index += 1
    }
    return blocks
  } finally {
    closeSync(fd)
  }
}

export function readFileSlice(filePath: string, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length)
  if (length === 0) return buf
  const fd = openSync(filePath, 'r')
  try {
    let done = 0
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, offset + done)
      if (n <= 0) throw new Error('SHORT_READ')
      done += n
    }
    return buf
  } finally {
    closeSync(fd)
  }
}
