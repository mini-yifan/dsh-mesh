import { createNoisePrologue, fromBase64Url, generateKeyPair, NoiseIkSession, toBase64Url } from '@dsh-remote/crypto'
import { createControlFrame, createRpcResponse, decodeMessage, encodeMessage, SecureMessageCodec } from '@dsh-remote/protocol'
import type { RtcDataChannel, RtcPeerConnection, RtcPeerConnectionFactory } from '@dsh-remote/webrtc'
import { describe, expect, it, vi } from 'vitest'
import { ClientConnection } from '../src/client-connection.js'
import { resolveConfig } from '../src/config.js'
import type { IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import type { ClientServerApi } from '../src/server-api.js'

function setupMocks(options: { rtcOutcome: 'fallback' | 'lan' }) {
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(51))
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(52))
  const identity = { schemaVersion: 1 as const, deviceId: 'client', name: 'Client', fingerprint: 'CLIENT', ...clientKeys }
  const host = {
    deviceId: 'host',
    name: 'Mac2',
    role: 'host' as const,
    platform: 'darwin',
    membershipId: 'member',
    identityKey: hostKeys.publicKey,
    online: true,
  }
  const sentFrames: Array<{ type: string; payload: Record<string, unknown> }> = []
  let closedCount = 0
  let dcOnMessage: ((event: { data: ArrayBuffer | string }) => void) | null = null
  const hostNoise = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue: createNoisePrologue('conn-direct-1', 'host', 'client'),
  })
  const incoming = new SecureMessageCodec()
  const outgoing = new SecureMessageCodec()

  class FakeSocket {
    static OPEN = 1
    readyState = 0
    binaryType = ''
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    onclose?: (event: { code: number; reason: string }) => void
    onerror?: () => void
    constructor() {
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.()
      })
    }
    receive(type: Parameters<typeof createControlFrame>[0], payload: unknown) {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(createControlFrame(type, payload)) }))
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as { type: string; payload: Record<string, unknown> }
      sentFrames.push(frame)
      if (frame.type === 'hello') {
        this.receive('hello.ack', {
          protocol: 1,
          serverVersion: 'test',
          connectionSessionId: 'sess-1',
          heartbeatIntervalMs: 25_000,
          maxControlFrameBytes: 65_536,
          maxRelayFrameBytes: 1_048_576,
          webrtcEnabled: true,
          capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
        })
      } else if (frame.type === 'connect.request') {
        this.receive('connect.accepted', { connectionId: 'conn-direct-1' })
      } else if (frame.type === 'signal.offer' && options.rtcOutcome === 'lan') {
        this.receive('signal.answer', { connectionId: 'conn-direct-1', targetDeviceId: 'client', sdp: 'v=0\r\nfake-answer' })
      } else if (frame.type === 'secure.handshake') {
        hostNoise.readHandshake(fromBase64Url(String(frame.payload.data)))
        this.receive('secure.handshake', {
          connectionId: 'conn-direct-1',
          targetDeviceId: 'client',
          step: 2,
          data: toBase64Url(hostNoise.writeHandshake()),
        })
      }
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      closedCount += 1
      hostNoise.destroy()
    }
  }

  const rtcFactory: RtcPeerConnectionFactory = {
    create() {
      let channel: RtcDataChannel | undefined
      const pc: RtcPeerConnection = {
        connectionState: 'new',
        iceConnectionState: 'new',
        iceGatheringState: 'new',
        signalingState: 'stable',
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        onicegatheringstatechange: null,
        onicecandidate: null,
        ondatachannel: null,
        createDataChannel(label, init) {
          channel = {
            label,
            ordered: init?.ordered ?? true,
            readyState: 'connecting',
            bufferedAmount: 0,
            binaryType: 'arraybuffer',
            onopen: null,
            onclose: null,
            onerror: null,
            onbufferedamountlow: null,
            set onmessage(cb) { dcOnMessage = cb },
            get onmessage() { return dcOnMessage },
            send(data) {
              const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
              const plaintext = hostNoise.decrypt(bytes)
              const message = incoming.decode(plaintext)
              if (message === undefined) return
              const req = decodeMessage(message)
              for (const chunk of outgoing.encode(encodeMessage(createRpcResponse(req.id, { capabilities: ['harness.remote.v1'] })))) {
                const enc = hostNoise.encrypt(chunk)
                queueMicrotask(() => dcOnMessage?.({ data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength) }))
              }
            },
            close() {
              if (channel) channel.readyState = 'closed'
            },
          }
          return channel
        },
        async createOffer() { return { type: 'offer', sdp: 'v=0\r\nfake-offer' } },
        async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nfake-answer' } },
        async setLocalDescription() {
          if (options.rtcOutcome === 'fallback') {
            queueMicrotask(() => {
              pc.iceConnectionState = 'failed'
              pc.connectionState = 'failed'
              pc.oniceconnectionstatechange?.()
              pc.onconnectionstatechange?.()
            })
          }
        },
        async setRemoteDescription() {
          if (options.rtcOutcome === 'lan' && channel) {
            pc.iceConnectionState = 'connected'
            pc.connectionState = 'connected'
            channel.readyState = 'open'
            queueMicrotask(() => {
              pc.oniceconnectionstatechange?.()
              pc.onconnectionstatechange?.()
              channel?.onopen?.()
            })
          }
        },
        async addIceCandidate() {},
        async getStats() {
          if (options.rtcOutcome !== 'lan') return []
          return [
            ['pair-1', { id: 'pair-1', type: 'candidate-pair', state: 'succeeded', nominated: true, selected: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' }],
            ['loc-1', { id: 'loc-1', type: 'local-candidate', candidateType: 'host', address: '10.113.50.103', protocol: 'udp' }],
            ['rem-1', { id: 'rem-1', type: 'remote-candidate', candidateType: 'host', address: '10.113.50.224', protocol: 'udp' }],
          ]
        },
        close() {
          pc.connectionState = 'closed'
          pc.iceConnectionState = 'closed'
        },
      }
      return pc
    },
  }

  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as SafeLogger
  const server = {
    baseUrl: 'https://dshorb.test',
    listDevices: vi.fn(async () => [host]),
    deviceFor: vi.fn(async () => host),
    presenceFor: vi.fn(async () => ({ online: true })),
    authenticate: vi.fn(async () => ({ accessToken: 'tok-1' })),
    turnCredentials: vi.fn(async () => []),
  } as unknown as ClientServerApi
  const identities = {
    trustedPeer: () => ({ deviceId: 'host', name: 'Mac2', platform: 'darwin', membershipId: 'member', publicKey: hostKeys.publicKey }),
    trustPeer: vi.fn(),
  } as unknown as IdentityStore

  const connection = new ClientConnection({
    connectionProgressRun: 0,
    connectionProgress: undefined,
    requireIdentity: () => identity,
    server,
    config: resolveConfig({ forceRelay: false }),
    rtcFactoryProvider: async () => rtcFactory,
    createWebSocket: () => new FakeSocket() as unknown as WebSocket,
    logger,
    identities,
  })

  return { connection, sentFrames, logger, getClosedCount: () => closedCount }
}

describe('ClientConnection.connectDirectOnly', () => {
  it('includes relay in preferredTransports for server compatibility and aborts cleanly on WebRTC fallback', async () => {
    const { connection, sentFrames, logger, getClosedCount } = setupMocks({ rtcOutcome: 'fallback' })
    const result = await connection.connectDirectOnly('host')

    expect(result).toBeUndefined()
    const connectReq = sentFrames.find(f => f.type === 'connect.request')
    expect(connectReq?.payload.preferredTransports).toEqual(['lan', 'p2p', 'relay'])
    expect(sentFrames.some(f => f.type === 'transport.selected' && f.payload.transport === 'relay')).toBe(false)
    expect(getClosedCount()).toBeGreaterThanOrEqual(1)
    expect((logger.info as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'remote Harness direct upgrade fallback skipped; staying on relay',
      expect.objectContaining({ targetDeviceId: 'host' }),
    )
  })

  it('returns upgraded LAN connection when direct WebRTC succeeds', async () => {
    const { connection, sentFrames, logger } = setupMocks({ rtcOutcome: 'lan' })
    const result = await connection.connectDirectOnly('host')

    expect(result, JSON.stringify((logger.info as ReturnType<typeof vi.fn>).mock.calls)).toBeDefined()
    expect(result!.client.getStats().mode).toBe('LAN')
    const connectReq = sentFrames.find(f => f.type === 'connect.request')
    expect(connectReq?.payload.preferredTransports).toEqual(['lan', 'p2p', 'relay'])
    await result!.client.close()
  })
})
