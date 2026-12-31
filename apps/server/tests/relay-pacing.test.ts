import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  createRemoteServer,
  parseRelayMaxBytesPerSecGlobal,
  parseRelayMaxBytesPerSecPerLink,
  type Config,
} from '../src/server.js'
import type { Mailer } from '../src/mailer.js'
import { DEFAULT_LIMITS } from '../src/account-store.js'

class RecordingMailer implements Mailer {
  readonly sent: Array<{ recipient: string; code: string }> = []
  async sendCode(input: { recipient: string; code: string; ttlSeconds: number }): Promise<void> {
    this.sent.push({ recipient: input.recipient, code: input.code })
  }
  get lastCode(): string { return this.sent.at(-1)!.code }
}

interface Wire {
  ws: WebSocket
  frames: Array<{ type: string; payload?: Record<string, any> }>
  send: (type: string, payload: Record<string, unknown>) => void
  next: (type: string, timeoutMs?: number) => Promise<Record<string, any>>
  close: () => void
}

let app: ReturnType<typeof createRemoteServer> | undefined
let dir: string
let base: string
let mailer: RecordingMailer
let wires: Wire[] = []

async function start(options: { perLink?: number; global?: number } = {}) {
  mailer = new RecordingMailer()
  app = createRemoteServer({
    account: 'hosted@local',
    password: 'hosted-mode-no-admin-password',
    dataFile: join(dir, 'state.json'),
    publicUrl: 'http://localhost:8080',
    logLevel: 'info',
    ...(options.perLink === undefined ? {} : { relayMaxBytesPerSecPerLink: options.perLink }),
    ...(options.global === undefined ? {} : { relayMaxBytesPerSecGlobal: options.global }),
    accounts: {
      env: {
        dataFile: join(dir, 'accounts.sqlite3'),
        pepper: 'test-pepper-that-is-long-enough-to-pass-validation',
        limits: { ...DEFAULT_LIMITS, sendCooldownSeconds: 0, emailSendsPerDay: 1000, ipSendsPerHour: 1000, ipSendsPerDay: 1000 },
        mail: { transport: 'console', appName: 'T', from: 'l@e.test' },
        adminEmails: [],
      },
      mailer,
    },
  } satisfies Config)
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
}

async function call<T = any>(path: string, options: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options.cookie) headers.Cookie = options.cookie
  const response = await fetch(`${base}/api/v1${path}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  return { status: response.status, data: await response.json() as T, headers: response.headers }
}

const cookieOf = (headers: Headers) =>
  `dsh_session=${/dsh_session=([^;]*)/.exec(headers.get('set-cookie') ?? '')?.[1]}`

async function signIn(email: string): Promise<string> {
  const sent = await call('/auth/email/send', { body: { email } })
  const verified = await call('/auth/email/verify', {
    body: { email, challengeId: sent.data.challengeId, code: mailer.lastCode },
  })
  return cookieOf(verified.headers)
}

function key(seed: number): string {
  const bytes = Buffer.alloc(32, seed % 250)
  bytes[31] = 0x40
  return bytes.toString('base64url')
}

const deviceId = (seed: number) => `00000000-0000-7000-8000-${seed.toString(16).padStart(12, '0')}`

async function register(cookie: string, seed: number, role: 'host' | 'client') {
  const response = await call('/devices/register', {
    body: {
      v: 1,
      device: {
        deviceId: deviceId(seed),
        name: `dev-${seed}`,
        role,
        platform: 'linux',
        identityKey: key(seed + 5),
        clientVersion: '0.6.4',
      },
    },
    cookie,
  })
  expect(response.status, JSON.stringify(response.data)).toBe(200)
  return response.data as { accessToken: string }
}

async function connectWire(id: string, role: 'host' | 'client', accessToken: string): Promise<Wire> {
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws/v1/connect`)
  const frames: Array<{ type: string; payload?: Record<string, any> }> = []
  let readIndex = 0
  const waiters: Array<() => void> = []
  ws.on('message', raw => {
    try {
      frames.push(JSON.parse(String(raw)))
      while (waiters.length > 0) waiters.shift()!()
    } catch { /* ignore */ }
  })
  await once(ws, 'open')
  const send = (type: string, payload: Record<string, unknown>) => {
    ws.send(JSON.stringify({
      v: 1,
      id: `f-${Math.random().toString(16).slice(2)}`,
      timestamp: Date.now(),
      type,
      payload,
    }))
  }
  const next = async (type: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (let i = readIndex; i < frames.length; i += 1) {
        if (frames[i]!.type === type) {
          readIndex = i + 1
          return frames[i]!.payload ?? {}
        }
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 25)
        waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
    throw new Error(`Timed out waiting for frame ${type}`)
  }
  const wire: Wire = { ws, frames, send, next, close: () => ws.close() }
  wires.push(wire)
  send('hello', {
    role,
    deviceId: id,
    accessToken,
    protocols: [1],
    capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
    clientVersion: '0.6.4',
  })
  await next('hello.ack')
  return wire
}

async function openReadyLink(cookie: string, hostSeed: number, clientSeed: number) {
  const hostDev = await register(cookie, hostSeed, 'host')
  const clientDev = await register(cookie, clientSeed, 'client')
  const host = await connectWire(deviceId(hostSeed), 'host', hostDev.accessToken)
  const client = await connectWire(deviceId(clientSeed), 'client', clientDev.accessToken)
  client.send('connect.request', { hostDeviceId: deviceId(hostSeed), preferredTransports: ['lan', 'p2p', 'relay'] })
  const incoming = await host.next('connect.incoming')
  const connectionId = String(incoming.connectionId)
  host.send('connect.accepted', { connectionId })
  await client.next('connect.accepted')
  client.send('secure.handshake', {
    connectionId,
    targetDeviceId: deviceId(hostSeed),
    step: 1,
    data: Buffer.alloc(64, 1).toString('base64url'),
  })
  await host.next('secure.handshake')
  host.send('secure.handshake', {
    connectionId,
    targetDeviceId: deviceId(clientSeed),
    step: 2,
    data: Buffer.alloc(64, 2).toString('base64url'),
  })
  await client.next('secure.handshake')
  return { host, client, hostId: deviceId(hostSeed), clientId: deviceId(clientSeed), connectionId }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-relay-pacing-'))
  wires = []
})

afterEach(async () => {
  for (const w of wires) {
    try { w.close() } catch { /* ignore */ }
  }
  await app?.close()
  app = undefined
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('relay byte-rate config normalization', () => {
  it('treats empty, undefined and 0 as disabled', () => {
    expect(parseRelayMaxBytesPerSecPerLink(undefined)).toBe(0)
    expect(parseRelayMaxBytesPerSecPerLink('')).toBe(0)
    expect(parseRelayMaxBytesPerSecPerLink('0')).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal(undefined)).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal('   ')).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal('0')).toBe(0)
  })

  it('accepts valid integer rates and falls back to 0 for invalid values', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parseRelayMaxBytesPerSecPerLink('393216')).toBe(393216)
    expect(parseRelayMaxBytesPerSecGlobal('1310720')).toBe(1310720)
    expect(parseRelayMaxBytesPerSecPerLink('100')).toBe(0)
    expect(parseRelayMaxBytesPerSecPerLink('-1')).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal('not-a-number')).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal(String(2_000_000_000))).toBe(0)
    expect(parseRelayMaxBytesPerSecGlobal('65536.5')).toBe(0)
    expect(warn).toHaveBeenCalledTimes(5)
    for (const callArgs of warn.mock.calls) {
      expect(String(callArgs[0])).not.toContain('not-a-number')
    }
  })
})

describe('relay byte-rate pacing and transport logging', () => {
  it('paces per-link relay throughput losslessly while preserving frame order', async () => {
    await start({ perLink: 64 * 1024, global: 0 })
    const cookie = await signIn('pace-link@example.com')
    const link = await openReadyLink(cookie, 10, 11)

    const payloadBytes = Buffer.alloc(12 * 1024, 0x41).toString('base64url') // ~16 KiB encoded
    const count = 12
    const startedAt = Date.now()
    for (let counter = 0; counter < count; counter += 1) {
      link.client.send('relay', {
        connectionId: link.connectionId,
        targetDeviceId: link.hostId,
        counter,
        ciphertext: payloadBytes,
      })
    }

    const receivedCounters: number[] = []
    const deadline = Date.now() + 10_000
    while (receivedCounters.length < count && Date.now() < deadline) {
      const relayFrames = link.host.frames.filter(f => f.type === 'relay')
      if (relayFrames.length > receivedCounters.length) {
        for (let i = receivedCounters.length; i < relayFrames.length; i += 1) {
          receivedCounters.push(Number(relayFrames[i]!.payload?.counter))
        }
      } else {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const elapsedMs = Date.now() - startedAt

    expect(receivedCounters).toEqual(Array.from({ length: count }, (_, i) => i))
    expect(link.client.frames.filter(f => f.type === 'error')).toHaveLength(0)
    expect(link.host.frames.filter(f => f.type === 'error')).toHaveLength(0)
    // ~192 KiB total with 16 KiB burst at 64 KiB/s -> >2.5s ideal; allow jitter margin.
    expect(elapsedMs).toBeGreaterThanOrEqual(1500)
  }, 15_000)

  it('paces combined throughput across concurrent links when global limit is set', async () => {
    await start({ perLink: 0, global: 64 * 1024 })
    const cookie = await signIn('pace-global@example.com')
    const linkA = await openReadyLink(cookie, 20, 21)
    const linkB = await openReadyLink(cookie, 22, 23)

    const payloadBytes = Buffer.alloc(12 * 1024, 0x42).toString('base64url') // ~16 KiB encoded
    const countPerLink = 10
    const startedAt = Date.now()
    for (let counter = 0; counter < countPerLink; counter += 1) {
      linkA.client.send('relay', {
        connectionId: linkA.connectionId,
        targetDeviceId: linkA.hostId,
        counter,
        ciphertext: payloadBytes,
      })
      linkB.client.send('relay', {
        connectionId: linkB.connectionId,
        targetDeviceId: linkB.hostId,
        counter,
        ciphertext: payloadBytes,
      })
    }

    const waitAll = async (wire: Wire, expected: number) => {
      const deadline = Date.now() + 12_000
      while (wire.frames.filter(f => f.type === 'relay').length < expected && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      return wire.frames.filter(f => f.type === 'relay').map(f => Number(f.payload?.counter))
    }

    const [countersA, countersB] = await Promise.all([
      waitAll(linkA.host, countPerLink),
      waitAll(linkB.host, countPerLink),
    ])
    const elapsedMs = Date.now() - startedAt

    expect(countersA).toEqual(Array.from({ length: countPerLink }, (_, i) => i))
    expect(countersB).toEqual(Array.from({ length: countPerLink }, (_, i) => i))
    expect(linkA.client.frames.filter(f => f.type === 'error')).toHaveLength(0)
    expect(linkB.client.frames.filter(f => f.type === 'error')).toHaveLength(0)
    // ~320 KiB combined at 64 KiB/s global limit -> >2.5s even accounting for 128 KiB initial chunk overlap.
    expect(elapsedMs).toBeGreaterThanOrEqual(2000)
  }, 15_000)

  it('keeps ping/pong responsive under relay pacing and logs transport.selected', async () => {
    await start({ perLink: 64 * 1024, global: 128 * 1024 })
    const logSpy = vi.spyOn(app!.gateway.logger, 'info')
    const cookie = await signIn('pace-control@example.com')

    const hostDev = await register(cookie, 30, 'host')
    const clientDev = await register(cookie, 31, 'client')
    const host = await connectWire(deviceId(30), 'host', hostDev.accessToken)
    const client = await connectWire(deviceId(31), 'client', clientDev.accessToken)
    client.send('connect.request', { hostDeviceId: deviceId(30), preferredTransports: ['lan', 'p2p', 'relay'] })
    const incoming = await host.next('connect.incoming')
    const connectionId = String(incoming.connectionId)
    host.send('connect.accepted', { connectionId })
    await client.next('connect.accepted')

    client.send('transport.selected', {
      connectionId,
      targetDeviceId: deviceId(30),
      transport: 'p2p',
    })
    const selected = await host.next('transport.selected')
    expect(selected.transport).toBe('p2p')
    expect(logSpy).toHaveBeenCalledWith('ws_transport_selected', expect.objectContaining({
      connectionId,
      transport: 'p2p',
      hostDeviceId: deviceId(30),
      clientDeviceId: deviceId(31),
    }))

    client.send('secure.handshake', {
      connectionId,
      targetDeviceId: deviceId(30),
      step: 1,
      data: Buffer.alloc(64, 3).toString('base64url'),
    })
    await host.next('secure.handshake')
    host.send('secure.handshake', {
      connectionId,
      targetDeviceId: deviceId(31),
      step: 2,
      data: Buffer.alloc(64, 4).toString('base64url'),
    })
    await client.next('secure.handshake')

    const payload = Buffer.alloc(24 * 1024, 0x43).toString('base64url')
    client.send('relay', { connectionId, targetDeviceId: deviceId(30), counter: 0, ciphertext: payload })
    client.send('ping', { nonce: 'alive-check' })
    const pong = await client.next('pong', 4000)
    expect(pong.nonce).toBe('alive-check')
    expect(logSpy).toHaveBeenCalledWith('ws_relay_throttled', expect.objectContaining({
      peerId: deviceId(31),
      role: 'client',
      connectionId,
    }))
    expect(client.frames.filter(f => f.type === 'error')).toHaveLength(0)
  }, 15_000)
})
