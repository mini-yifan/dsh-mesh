import { createRpcRequest } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { RpcRouter } from '../src/rpc-router.js'
import type { SafeLogger } from '../src/logging.js'
import type { RemoteInputHandler } from '../src/remote-input-contract.js'

describe('RpcRouter remote input', () => {
  it('reports unavailable when no remote input handler is registered', async () => {
    const router = new RpcRouter()
    const status = await router.handle(createRpcRequest('mesh.input.status', {}))
    expect(status).toMatchObject({
      type: 'rpc.response',
      payload: {
        result: {
          supported: false,
          accessibilityGranted: false,
          reason: 'unavailable',
        },
      },
    })

    const send = await router.handle(createRpcRequest('mesh.input.send', {
      events: [{ type: 'move', dx: 10, dy: -5 }],
    }))
    expect(send).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })
  })

  it('forwards status and batched input events to the dynamic handler', async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as SafeLogger
    const handler: RemoteInputHandler = {
      status: vi.fn(() => ({ supported: true, platform: 'darwin', accessibilityGranted: true })),
      apply: vi.fn(async (events) => ({ ok: true as const, applied: events.length })),
      releaseAll: vi.fn(),
    }
    const router = new RpcRouter(
      undefined,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => handler,
    )

    const status = await router.handle(createRpcRequest('mesh.input.status', {}))
    expect(status).toMatchObject({
      type: 'rpc.response',
      payload: {
        result: { supported: true, platform: 'darwin', accessibilityGranted: true },
      },
    })

    const events = [
      { type: 'move' as const, dx: 12.5, dy: -4 },
      { type: 'click' as const, button: 'left' as const, count: 1 as const },
      { type: 'key' as const, keys: ['cmd', 'z'] },
      { type: 'text' as const, text: '你好世界', submit: false },
      { type: 'orb' as const, action: 'pin' as const },
      { type: 'orb' as const, action: 'draft' as const, text: '帮我看下桌面' },
    ]
    const send = await router.handle(createRpcRequest('mesh.input.send', { events }))
    expect(handler.apply).toHaveBeenCalledWith(events)
    expect(send).toMatchObject({
      type: 'rpc.response',
      payload: { result: { ok: true, applied: 6 } },
    })
    // High-frequency input events log at debug level only (status logs once at info).
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({ method: 'mesh.input.status' }))
    expect(logger.debug).toHaveBeenCalledOnce()
  })

  it('validates event bounds and rejects malformed payloads', async () => {
    const handler: RemoteInputHandler = {
      status: () => ({ supported: true, platform: 'win32', accessibilityGranted: true }),
      apply: vi.fn(async () => ({ ok: true as const, applied: 0 })),
      releaseAll: vi.fn(),
    }
    const router = new RpcRouter(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      () => handler,
    )

    const tooLarge = await router.handle(createRpcRequest('mesh.input.send', {
      events: [{ type: 'move', dx: 99999, dy: 0 }],
    }))
    expect(tooLarge).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })

    const empty = await router.handle(createRpcRequest('mesh.input.send', { events: [] }))
    expect(empty).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })
    expect(handler.apply).not.toHaveBeenCalled()
  })

  it('maps PERMISSION_DENIED errors cleanly', async () => {
    const handler: RemoteInputHandler = {
      status: () => ({ supported: true, platform: 'darwin', accessibilityGranted: false }),
      apply: vi.fn(async () => {
        const err = new Error('Accessibility permission required')
        ;(err as { code?: string }).code = 'PERMISSION_DENIED'
        throw err
      }),
      releaseAll: vi.fn(),
    }
    const router = new RpcRouter(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      () => handler,
    )

    const res = await router.handle(createRpcRequest('mesh.input.send', {
      events: [{ type: 'click', button: 'left' }],
    }))
    expect(res).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'PERMISSION_DENIED' },
    })
  })

  it('releases held mouse buttons when the peer disconnects', async () => {
    const releaseAll = vi.fn()
    const handler: RemoteInputHandler = {
      status: () => ({ supported: true, platform: 'darwin', accessibilityGranted: true }),
      apply: async () => ({ ok: true, applied: 0 }),
      releaseAll,
    }
    const router = new RpcRouter(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      () => handler,
    )

    await router.closePeerStreams()
    expect(releaseAll).toHaveBeenCalledOnce()
  })
})
