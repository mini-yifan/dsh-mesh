import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { registerMeshRoutes } from '../src/routes.js'
import type { MeshService } from '../src/service.js'
import { MeshError } from '../src/service.js'

function harness(method: string, url: string, body?: unknown) {
  const chunks: string[] = []
  let status = 0
  const res = {
    writeHead(code: number) { status = code },
    end(chunk?: string) { if (chunk !== undefined) chunks.push(chunk) },
  } as unknown as ServerResponse
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const stream = Readable.from(payload === undefined ? [] : [Buffer.from(payload)])
  const req = Object.assign(stream, {
    method,
    url,
    headers: {
      host: '127.0.0.1:3080',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
  }) as unknown as IncomingMessage
  return { req, res, get status() { return status }, body: () => chunks.join('') }
}

function setup(service: Partial<MeshService>) {
  const registered: Array<{ handler(req: IncomingMessage, res: ServerResponse): void | Promise<void> }> = []
  const webServer = { register: (route: never) => { registered.push(route); return () => undefined } }
  registerMeshRoutes(webServer, { requestRejection: () => undefined }, service as MeshService)
  return (method: string, url: string, body?: unknown) => {
    const h = harness(method, url, body)
    return Promise.resolve(registered[0].handler(h.req, h.res))
      .then(() => ({ status: h.status, body: JSON.parse(h.body() || '{}') }))
  }
}

describe('/.dsh-mesh/v1/remote-input routes', () => {
  it('returns status for a decoded nodeId', async () => {
    const remoteInputStatus = vi.fn(async () => ({
      supported: true,
      platform: 'darwin',
      accessibilityGranted: true,
      orbAvatarVersion: 'preset:heart:1234',
      transport: 'P2P',
    }))
    const call = setup({ remoteInputStatus } as never)
    const result = await call('GET', '/.dsh-mesh/v1/remote-input/mac%20mini/status')
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      supported: true,
      platform: 'darwin',
      accessibilityGranted: true,
      orbAvatarVersion: 'preset:heart:1234',
      transport: 'P2P',
    })
    expect(remoteInputStatus).toHaveBeenCalledWith('mac mini')
  })

  it('forwards input event batches and rejects non-array payloads', async () => {
    const sendRemoteInput = vi.fn(async () => ({ ok: true as const, applied: 2, transport: 'Relay' }))
    const call = setup({ sendRemoteInput } as never)
    const events = [
      { type: 'move', dx: 5, dy: -3 },
      { type: 'click', button: 'left', count: 1 },
    ]
    const ok = await call('POST', '/.dsh-mesh/v1/remote-input/win-1', { events })
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ ok: true, applied: 2, transport: 'Relay' })
    expect(sendRemoteInput).toHaveBeenCalledWith('win-1', events)

    const bad = await call('POST', '/.dsh-mesh/v1/remote-input/win-1', { events: 'nope' })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('invalid_message')
  })

  it('surfaces MeshError HTTP statuses cleanly', async () => {
    const sendRemoteInput = vi.fn(async () => {
      throw new MeshError('permission_denied', 'Accessibility permission required.', 403)
    })
    const call = setup({ sendRemoteInput } as never)
    const result = await call('POST', '/.dsh-mesh/v1/remote-input/mac-1', {
      events: [{ type: 'click', button: 'left' }],
    })
    expect(result.status).toBe(403)
    expect(result.body.error).toBe('permission_denied')
  })

  it('lists installed desktop apps and forwards includeAll query flag', async () => {
    const listRemoteApps = vi.fn(async (_nodeId: string, opts?: { includeAll?: boolean }) => ({
      platform: 'darwin',
      transport: 'LAN',
      apps: opts?.includeAll
        ? [
            { id: 'deepseek-harness', name: 'DeepSeek Harness', target: '/Applications/DeepSeek Harness.app', isAi: true, isDefault: true },
            { id: 'app-safari', name: 'Safari', target: '/Applications/Safari.app', isAi: false },
          ]
        : [
            { id: 'deepseek-harness', name: 'DeepSeek Harness', target: '/Applications/DeepSeek Harness.app', isAi: true, isDefault: true },
          ],
    }))
    const call = setup({ listRemoteApps } as never)

    const aiOnly = await call('GET', '/.dsh-mesh/v1/remote-input/mac%20mini/apps')
    expect(aiOnly.status).toBe(200)
    expect(listRemoteApps).toHaveBeenCalledWith('mac mini', { includeAll: false })
    expect(aiOnly.body.apps).toHaveLength(1)

    const all = await call('GET', '/.dsh-mesh/v1/remote-input/mac-1/apps?all=1')
    expect(all.status).toBe(200)
    expect(listRemoteApps).toHaveBeenCalledWith('mac-1', { includeAll: true })
    expect(all.body.apps).toHaveLength(2)
  })

  it('returns the desktop orb avatar snapshot', async () => {
    const remoteOrbAvatar = vi.fn(async () => ({
      version: 'preset:heart:1234',
      mime: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      transport: 'Relay',
    }))
    const call = setup({ remoteOrbAvatar } as never)

    const result = await call('GET', '/.dsh-mesh/v1/remote-input/mac%20mini/orb-avatar')
    expect(result.status).toBe(200)
    expect(remoteOrbAvatar).toHaveBeenCalledWith('mac mini')
    expect(result.body).toEqual({
      version: 'preset:heart:1234',
      mime: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      transport: 'Relay',
    })
  })
})
