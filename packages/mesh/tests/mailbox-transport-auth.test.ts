import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdentityStore, ServerCredentialStore } from 'ds-harness-remote/internal'
import { MeshService } from '../src/service.js'
import { serverScopedDirectory } from '../src/state.js'
import { defaultMemoryPrefs } from '../src/memory-types.js'
import type { MailboxTransport } from '../src/super-memory-manager.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

interface MockServerHandle {
  serverUrl: string
  refreshCalls: Array<{ deviceId: string; refreshToken: string }>
  pullTokens: string[]
  putTokens: string[]
  ackTokens: string[]
  putStatus: number
  ackStatus: number
  setAcceptedTokens(tokens: string[]): void
  setNextRefreshToken(refreshToken: string): void
}

async function startMockServer(initialRefreshToken: string): Promise<MockServerHandle> {
  let currentRefreshToken = initialRefreshToken
  let counter = 0
  const handle: MockServerHandle = {
    serverUrl: '',
    refreshCalls: [],
    pullTokens: [],
    putTokens: [],
    ackTokens: [],
    putStatus: 201,
    ackStatus: 200,
    setAcceptedTokens: () => undefined,
    setNextRefreshToken: () => undefined,
  }
  const accepted = new Set<string>()
  handle.setAcceptedTokens = tokens => {
    accepted.clear()
    for (const t of tokens) accepted.add(t)
  }
  handle.setNextRefreshToken = token => { currentRefreshToken = token }

  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '')
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/refresh') {
        const body = JSON.parse(raw) as { deviceId: string; refreshToken: string }
        handle.refreshCalls.push(body)
        if (body.refreshToken !== currentRefreshToken) {
          send(401, { error: { code: 'AUTH_INVALID', message: 'AUTH_INVALID' } })
          return
        }
        counter += 1
        const nextAccess = `rotated-access-token-${counter}-abcdef`
        currentRefreshToken = `rotated-refresh-token-${counter}-abcdef`
        accepted.add(nextAccess)
        send(200, {
          accessToken: nextAccess,
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: currentRefreshToken,
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        })
        return
      }
      if (req.method === 'GET' && req.url === '/api/v1/memory/mailbox/pull') {
        handle.pullTokens.push(token)
        if (!accepted.has(token)) {
          send(401, { error: { code: 'TOKEN_EXPIRED', message: 'TOKEN_EXPIRED' } })
          return
        }
        send(200, { items: [{ envelopeId: 'env-1', senderNodeId: 'peer-node', ciphertextBase64: 'YQ==', nonceBase64: 'AAAAAAAAAAAAAAAA', keyId: 'k1' }] })
        return
      }
      if (req.method === 'POST' && req.url === '/api/v1/memory/mailbox/put') {
        handle.putTokens.push(token)
        if (handle.putStatus !== 201) {
          send(handle.putStatus, { error: { code: 'TOKEN_EXPIRED', message: 'TOKEN_EXPIRED' } })
          return
        }
        send(201, { envelopeId: 'env-new', expiresAt: Date.now() + 60_000 })
        return
      }
      if (req.method === 'POST' && req.url === '/api/v1/memory/mailbox/ack') {
        handle.ackTokens.push(token)
        send(handle.ackStatus, handle.ackStatus === 200 ? { deleted: 0, remaining: 0 } : { error: { code: 'INTERNAL_ERROR', message: 'boom' } })
        return
      }
      send(404, { error: { code: 'NOT_FOUND', message: 'NOT_FOUND' } })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  handle.serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return handle
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mb-auth-'))
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

async function makeTransport(stateDir: string, serverUrl: string): Promise<{
  transport: MailboxTransport
  clientDir: string
  deviceId: string
  store: ServerCredentialStore
}> {
  const clientDir = join(serverScopedDirectory(stateDir, serverUrl), 'client')
  const identity = await new IdentityStore({ directory: clientDir, role: 'client' }).loadOrCreate('TestMac')
  const store = new ServerCredentialStore(clientDir)
  const fakeThis = {
    state: { serverUrl, fingerprint: '' },
    config: { stateDir },
    memoryPrefs: () => ({ ...defaultMemoryPrefs(), offlineMailboxEnabled: true }),
    effectiveNodeName: () => 'TestMac',
  }
  const builder = (MeshService.prototype as unknown as {
    buildMailboxTransport(this: unknown): MailboxTransport | undefined
  }).buildMailboxTransport
  const transport = builder.call(fakeThis)
  if (!transport) throw new Error('expected mailbox transport when opted in')
  return { transport, clientDir, deviceId: identity.deviceId, store }
}

async function seedCredentials(store: ServerCredentialStore, serverUrl: string, deviceId: string, overrides: {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string
}) {
  await store.save({
    serverUrl,
    deviceId,
    authorizationMethod: 'account',
    refreshTokenExpiresAt: Date.now() + 86_400_000,
    ...overrides,
  })
}

describe('mailbox transport authentication & error propagation', () => {
  it('proactively refreshes an expired persisted access token before sending pull', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const { transport, store, deviceId } = await makeTransport(stateDir, mock.serverUrl)
    await seedCredentials(store, mock.serverUrl, deviceId, {
      accessToken: 'init-access-token-000001',
      accessTokenExpiresAt: Date.now() - 10_000,
      refreshToken: 'init-refresh-token-000001',
    })

    const items = await transport.pull()
    expect(items).toHaveLength(1)
    expect(mock.refreshCalls).toHaveLength(1)
    expect(mock.refreshCalls[0]!.refreshToken).toBe('init-refresh-token-000001')
    expect(mock.pullTokens).toHaveLength(1)
    expect(mock.pullTokens[0]).toBe('rotated-access-token-1-abcdef')
    expect((await store.load(mock.serverUrl, deviceId))?.accessToken).toBe('rotated-access-token-1-abcdef')
  })

  it('refreshes and retries a read-only pull once when server rejects bearer with 401', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const { transport, store, deviceId } = await makeTransport(stateDir, mock.serverUrl)
    await seedCredentials(store, mock.serverUrl, deviceId, {
      accessToken: 'init-access-token-000001',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: 'init-refresh-token-000001',
    })
    mock.setAcceptedTokens([]) // server rejects current bearer immediately

    const items = await transport.pull()
    expect(items).toHaveLength(1)
    expect(mock.refreshCalls).toHaveLength(1)
    expect(mock.pullTokens).toEqual(['init-access-token-000001', 'rotated-access-token-1-abcdef'])
  })

  it('never replays POST put/ack mutations on 401 and surfaces non-2xx as errors', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const { transport, store, deviceId } = await makeTransport(stateDir, mock.serverUrl)
    await seedCredentials(store, mock.serverUrl, deviceId, {
      accessToken: 'init-access-token-000001',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: 'init-refresh-token-000001',
    })
    mock.putStatus = 401
    mock.ackStatus = 500

    await expect(transport.put({
      senderNodeId: 'self-node',
      recipientNodeIds: ['peer-node'],
      ciphertextBase64: 'YQ==',
      nonceBase64: 'AAAAAAAAAAAAAAAA',
      keyId: 'k1',
    })).rejects.toThrow('MAILBOX_PUT_401')
    expect(mock.putTokens).toEqual(['init-access-token-000001'])
    expect(mock.refreshCalls).toHaveLength(0)

    await expect(transport.ack(['env-1'])).rejects.toThrow('MAILBOX_ACK_500')
    expect(mock.ackTokens).toEqual(['init-access-token-000001'])
  })

  it('throws MAILBOX_AUTH_MISSING without any network/registration side effect when unauthenticated', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const { transport } = await makeTransport(stateDir, mock.serverUrl)

    await expect(transport.pull()).rejects.toThrow('MAILBOX_AUTH_MISSING')
    expect(mock.pullTokens).toHaveLength(0)
    expect(mock.putTokens).toHaveLength(0)
    expect(mock.refreshCalls).toHaveLength(0)
  })

  it('does not load or create identity files until a mailbox method is actually called', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const spy = vi.spyOn(IdentityStore.prototype, 'loadOrCreate')
    const fakeThis = {
      state: { serverUrl: mock.serverUrl, fingerprint: '' },
      config: { stateDir },
      memoryPrefs: () => ({ ...defaultMemoryPrefs(), offlineMailboxEnabled: true }),
      effectiveNodeName: () => 'TestMac',
    }
    const builder = (MeshService.prototype as unknown as {
      buildMailboxTransport(this: unknown): MailboxTransport | undefined
    }).buildMailboxTransport

    const transport = builder.call(fakeThis)
    expect(transport).toBeDefined()
    await new Promise(r => setTimeout(r, 20))
    expect(spy).not.toHaveBeenCalled()
  })

  it('uses normalized clientApi.baseUrl for requests even when state.serverUrl has a trailing slash', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const serverUrlWithSlash = `${mock.serverUrl}/`
    const { transport, store, deviceId } = await makeTransport(stateDir, serverUrlWithSlash)
    await seedCredentials(store, mock.serverUrl, deviceId, {
      accessToken: 'init-access-token-000001',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: 'init-refresh-token-000001',
    })
    mock.setAcceptedTokens(['init-access-token-000001'])

    const items = await transport.pull()
    expect(items).toHaveLength(1)
    expect(mock.pullTokens).toEqual(['init-access-token-000001'])
  })

  it('passes a 15s timeout AbortSignal to fetch and rejects when the timeout fires on a hung request', async () => {
    const mock = await startMockServer('init-refresh-token-000001')
    const stateDir = makeTempDir()
    const { transport, store, deviceId } = await makeTransport(stateDir, mock.serverUrl)
    await seedCredentials(store, mock.serverUrl, deviceId, {
      accessToken: 'init-access-token-000001',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: 'init-refresh-token-000001',
    })
    mock.setAcceptedTokens(['init-access-token-000001'])

    const controller = new AbortController()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const seenSignals: Array<AbortSignal | null | undefined> = []
    vi.stubGlobal('fetch', (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      seenSignals.push(signal)
      if (!signal) {
        reject(new Error('fetch called without timeout signal'))
        return
      }
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')))
    }))

    const pending = transport.pull()
    await vi.waitFor(() => expect(seenSignals).toHaveLength(1))
    expect(timeoutSpy).toHaveBeenCalledWith(15_000)
    expect(seenSignals[0]).toBe(controller.signal)
    controller.abort(new Error('mailbox timeout'))
    await expect(pending).rejects.toThrow('mailbox timeout')
  })
})
