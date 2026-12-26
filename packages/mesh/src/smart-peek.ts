/**
 * Lightweight Smart Peek topic extractor for backed-up documents (pure TS, no extra deps).
 * Extracts compact title / outline / opening excerpt (<= 260 chars) so mobile search can
 * find documents even when the user forgot to describe them verbally.
 */
import { closeSync, openSync, readFileSync, readSync, fstatSync } from 'node:fs'
import { extname } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { redactSensitiveText } from './memory-crypto.js'

const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.csv', '.json', '.yaml', '.yml', '.log', '.html', '.htm', '.ts', '.js', '.py', '.go', '.rs'])
const MAX_PEEK_CHARS = 260
const MAX_XML_BYTES = 2 * 1024 * 1024

function stripXml(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function readZipEntryText(filePath: string, matcher: (name: string) => boolean, maxMatches = 3): string[] {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    if (size < 22) return []
    const searchLen = Math.min(size, 65_557)
    const tail = Buffer.allocUnsafe(searchLen)
    readSync(fd, tail, 0, searchLen, size - searchLen)
    let eocd = -1
    for (let i = searchLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return []
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (cdOffset + cdSize > size || count === 0xffff) return []
    const cd = Buffer.allocUnsafe(cdSize)
    readSync(fd, cd, 0, cdSize, cdOffset)

    const out: string[] = []
    let p = 0
    for (let i = 0; i < count && out.length < maxMatches; i += 1) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) break
      const method = cd.readUInt16LE(p + 10)
      const compSize = cd.readUInt32LE(p + 20)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      const localOffset = cd.readUInt32LE(p + 42)
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8')
      p += 46 + nameLen + extraLen + commentLen
      if (!matcher(name) || compSize === 0 || compSize > MAX_XML_BYTES) continue

      const lfh = Buffer.allocUnsafe(30)
      if (readSync(fd, lfh, 0, 30, localOffset) !== 30 || lfh.readUInt32LE(0) !== 0x04034b50) continue
      const lNameLen = lfh.readUInt16LE(26)
      const lExtraLen = lfh.readUInt16LE(28)
      const dataStart = localOffset + 30 + lNameLen + lExtraLen
      const comp = Buffer.allocUnsafe(compSize)
      if (readSync(fd, comp, 0, compSize, dataStart) !== compSize) continue
      const raw = method === 0 ? comp : method === 8 ? inflateRawSync(comp, { maxOutputLength: MAX_XML_BYTES }) : undefined
      if (raw) {
        const cleaned = stripXml(raw.toString('utf8'))
        if (cleaned !== '') out.push(cleaned)
      }
    }
    return out
  } catch {
    return []
  } finally {
    closeSync(fd)
  }
}

export function extractSmartPeek(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase()
  try {
    let text = ''
    if (TEXT_EXTS.has(ext)) {
      const fd = openSync(filePath, 'r')
      try {
        const buf = Buffer.allocUnsafe(4096)
        const n = readSync(fd, buf, 0, buf.length, 0)
        text = buf.subarray(0, Math.max(0, n)).toString('utf8').replace(/\s+/g, ' ').trim()
      } finally {
        closeSync(fd)
      }
    } else if (ext === '.docx') {
      text = readZipEntryText(filePath, name => name === 'word/document.xml', 1).join(' ')
    } else if (ext === '.pptx') {
      text = readZipEntryText(filePath, name => /^ppt\/slides\/slide[1-3]\.xml$/.test(name), 3).join(' | ')
    } else if (ext === '.xlsx') {
      text = readZipEntryText(filePath, name => name === 'xl/sharedStrings.xml' || name === 'docProps/core.xml', 2).join(' ')
    } else if (ext === '.pdf') {
      const buf = readFileSync(filePath).subarray(0, 64 * 1024).toString('latin1')
      const titleMatch = /\/Title\s*\(([^)]{2,160})\)/.exec(buf)
      if (titleMatch) text = titleMatch[1]!.replace(/\\[()\\]/g, '').trim()
    }
    if (text === '') return undefined
    const safe = redactSensitiveText(text)
    return safe.length > MAX_PEEK_CHARS ? `${safe.slice(0, MAX_PEEK_CHARS - 1)}…` : safe
  } catch {
    return undefined
  }
}
