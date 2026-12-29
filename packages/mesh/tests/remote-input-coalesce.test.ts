import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveMeshConfig } from '../src/config.js'
import { MeshService } from '../src/service.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

function makeService(rpcImpl: (method: string, params: unknown) => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mesh-input-'))
  tempDirs.push(dir)
  const service = new MeshService(
    resolveMeshConfig({ stateDir: dir, deviceName: 'Phone', platform: 'android' }),
    { request: async () => undefined } as never,
    () => undefined,
  )
  const calls: Array<{ method: string; params: unknown }> = []
  ;(service as unknown as { peers: unknown }).peers = {
    peer: (nodeId: string) => nodeId === 'win-1'
      ? {
          status: 'online',
          node: { nodeId: 'win-1', name: 'PC', platform: 'win32', online: true, hostDeviceId: 'h1' },
          remote: {
            client: {
              getStats: () => ({ mode: 'LAN' as const }),
              rpc: async (method: string, params: unknown) => {
                calls.push({ method, params })
                return rpcImpl(method, params)
              },
            },
          },
        }
      : undefined,
  }
  return { service, calls }
}

describe('MeshService.sendRemoteInput coalescing', () => {
  it('merges concurrent move and scroll batches while an RPC is in flight into one follow-up RPC', async () => {
    const first = deferred<{ ok: true; applied: number }>()
    const second = deferred<{ ok: true; applied: number }>()
    let count = 0
    const { service, calls } = makeService(() => {
      count += 1
      return count === 1 ? first.promise : second.promise
    })

    const p1 = service.sendRemoteInput('win-1', [{ type: 'move', dx: 10, dy: 5 }])
    const p2 = service.sendRemoteInput('win-1', [{ type: 'move', dx: 12, dy: -3 }])
    const p3 = service.sendRemoteInput('win-1', [
      { type: 'move', dx: 8, dy: 2 },
      { type: 'scroll', dx: 0, dy: -40 },
    ])
    const p4 = service.sendRemoteInput('win-1', [{ type: 'scroll', dx: 5, dy: -20 }])

    // Only the first RPC should be on the wire while it is pending.
    expect(calls).toHaveLength(1)
    expect(await p2).toEqual({ ok: true, applied: 1, transport: 'LAN' })
    expect(await p3).toEqual({ ok: true, applied: 2, transport: 'LAN' })
    expect(await p4).toEqual({ ok: true, applied: 1, transport: 'LAN' })

    first.resolve({ ok: true, applied: 1 })
    expect(await p1).toEqual({ ok: true, applied: 1, transport: 'LAN' })
    second.resolve({ ok: true, applied: 2 })
    await Promise.resolve()

    expect(calls).toHaveLength(2)
    expect(calls[1]?.params).toEqual({
      events: [
        { type: 'move', dx: 20, dy: -1 },
        { type: 'scroll', dx: 5, dy: -60 },
      ],
    })
  })

  it('prepends pending move deltas ahead of a discrete click so clicks land at the latest cursor', async () => {
    const first = deferred<{ ok: true; applied: number }>()
    const second = deferred<{ ok: true; applied: number }>()
    let count = 0
    const { service, calls } = makeService(() => {
      count += 1
      return count === 1 ? first.promise : second.promise
    })

    const p1 = service.sendRemoteInput('win-1', [{ type: 'move', dx: 5, dy: 5 }])
    await service.sendRemoteInput('win-1', [{ type: 'move', dx: 15, dy: 25 }])
    const pClick = service.sendRemoteInput('win-1', [{ type: 'click', button: 'left', count: 1 }])

    expect(calls).toHaveLength(2)
    expect(calls[1]?.params).toEqual({
      events: [
        { type: 'move', dx: 15, dy: 25 },
        { type: 'click', button: 'left', count: 1 },
      ],
    })

    first.resolve({ ok: true, applied: 1 })
    second.resolve({ ok: true, applied: 2 })
    await Promise.all([p1, pClick])
    // Nothing stale left to flush.
    expect(calls).toHaveLength(2)
  })
})
