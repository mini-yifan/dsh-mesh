import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { registerMeshRoutes } from '../src/routes.js'
import type { MeshService } from '../src/service.js'

function harness(method: string, url: string) {
  const chunks: string[] = []
  let status = 0
  const res = {
    writeHead(code: number) { status = code },
    end(body?: string) { if (body !== undefined) chunks.push(body) },
  } as unknown as ServerResponse
  const req = { method, url, headers: { host: '127.0.0.1:3080' } } as unknown as IncomingMessage
  return { req, res, get status() { return status }, body: () => chunks.join('') }
}

function setup(service: Partial<MeshService>) {
  const registered: Array<{ handler(req: IncomingMessage, res: ServerResponse): void | Promise<void> }> = []
  const webServer = { register: (route: never) => { registered.push(route); return () => undefined } }
  registerMeshRoutes(webServer, { requestRejection: () => undefined }, service as MeshService)
  return (method: string, url: string) => {
    const h = harness(method, url)
    return registered[0].handler(h.req, h.res).then(() => ({ status: h.status, body: JSON.parse(h.body() || '{}') }))
  }
}

describe('GET/DELETE /.dsh-mesh/v1/audit (TD-7)', () => {
  it('lists audit entries with the direction/limit filters', async () => {
    const auditList = vi.fn(() => ({ items: [{ id: '1' }], total: 1 }))
    const call = setup({ auditList } as never)
    const result = await call('GET', '/.dsh-mesh/v1/audit?direction=inbound&peerNodeId=n1&limit=5')
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ items: [{ id: '1' }], total: 1 })
    expect(auditList).toHaveBeenCalledWith({ direction: 'inbound', peerNodeId: 'n1', limit: 5 })
  })

  it('rejects an invalid direction filter', async () => {
    const call = setup({ auditList: () => ({ items: [], total: 0 }) } as never)
    const result = await call('GET', '/.dsh-mesh/v1/audit?direction=sideways')
    expect(result.status).toBe(400)
    expect(result.body.error).toBe('invalid_direction')
  })

  it('clears the log and reports the number of rows', async () => {
    const auditClear = vi.fn(() => ({ ok: true, cleared: 7 }))
    const call = setup({ auditClear } as never)
    const result = await call('DELETE', '/.dsh-mesh/v1/audit')
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ ok: true, cleared: 7 })
    expect(auditClear).toHaveBeenCalledOnce()
  })
})
