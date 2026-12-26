import { SecureMessageCodec, createRpcRequest, createRpcResponse, decodeMessage, encodeMessage } from '../src/index.js'
import { describe, expect, it } from 'vitest'

describe('DSHB binary payload framing', () => {
  it('keeps plain JSON messages starting with { for 100% backward compatibility', () => {
    const req = createRpcRequest('harness.transport.describe', {})
    const encoded = encodeMessage(req)
    expect(encoded[0]).toBe(0x7b) // '{'
    expect(decodeMessage(encoded)).toEqual(req)
  })

  it('round-trips 64 KiB binaryPayload losslessly across SecureMessageCodec fragments', () => {
    const req = createRpcRequest('mesh.backup.chunk', { transferId: 't-1', index: 0, rawLength: 65536, sha256: 'a'.repeat(64) })
    const payload = new Uint8Array(65_536)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff
    req.binaryPayload = payload

    const wire = encodeMessage(req)
    // Header magic "DSHB"
    expect(String.fromCharCode(wire[0]!, wire[1]!, wire[2]!, wire[3]!)).toBe('DSHB')

    const encoder = new SecureMessageCodec()
    const decoder = new SecureMessageCodec()
    const fragments = encoder.encode(wire)
    expect(fragments.length).toBeGreaterThan(1)
    let assembled: Uint8Array | undefined
    for (const f of fragments) assembled = decoder.decode(f)
    expect(assembled).toBeDefined()

    const decoded = decodeMessage(assembled!)
    expect(decoded.type).toBe('rpc.request')
    expect(decoded.id).toBe(req.id)
    expect(decoded.binaryPayload).toBeDefined()
    expect(Buffer.from(decoded.binaryPayload!).equals(Buffer.from(payload))).toBe(true)
  })

  it('round-trips createRpcResponse with binaryPayload', () => {
    const payload = new Uint8Array(4096)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) & 0xff
    const res = createRpcResponse('req-1', { offset: 0, eof: true, compressed: 'none' }, payload)
    const wire = encodeMessage(res)
    expect(String.fromCharCode(wire[0]!, wire[1]!, wire[2]!, wire[3]!)).toBe('DSHB')
    const decoded = decodeMessage(wire)
    expect(decoded.type).toBe('rpc.response')
    expect(decoded.payload).toEqual({ requestId: 'req-1', result: { offset: 0, eof: true, compressed: 'none' } })
    expect(decoded.binaryPayload).toBeDefined()
    expect(Buffer.from(decoded.binaryPayload!).equals(Buffer.from(payload))).toBe(true)
  })
})
