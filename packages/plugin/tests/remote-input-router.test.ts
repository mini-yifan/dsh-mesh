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

    const apps = await router.handle(createRpcRequest('mesh.input.apps', {}))
    expect(apps).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })

    const avatar = await router.handle(createRpcRequest('mesh.input.orbAvatar', {}))
    expect(avatar).toMatchObject({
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
      status: vi.fn(() => ({
        supported: true,
        platform: 'darwin',
        accessibilityGranted: true,
        orbAvatarVersion: 'preset:heart:1767225600000',
      })),
      apply: vi.fn(async (events) => ({ ok: true as const, applied: events.length })),
      listApps: vi.fn(async (opts) => ({
        platform: 'darwin',
        apps: opts?.includeAll
          ? [
              { id: 'deepseek-harness', name: 'DeepSeek Harness', target: '/Applications/DeepSeek Harness.app', isAi: true, isDefault: true },
              { id: 'app-safari', name: 'Safari', target: '/Applications/Safari.app', isAi: false },
            ]
          : [
              { id: 'deepseek-harness', name: 'DeepSeek Harness', target: '/Applications/DeepSeek Harness.app', isAi: true, isDefault: true },
            ],
      })),
      orbAvatar: vi.fn(async () => ({
        version: 'preset:heart:1767225600000',
        mime: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
      })),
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
        result: {
          supported: true,
          platform: 'darwin',
          accessibilityGranted: true,
          orbAvatarVersion: 'preset:heart:1767225600000',
        },
      },
    })

    const events = [
      { type: 'move' as const, dx: 12.5, dy: -4 },
      { type: 'click' as const, button: 'left' as const, count: 1 as const },
      { type: 'key' as const, keys: ['cmd', 'z'] },
      { type: 'text' as const, text: '你好世界', submit: false },
      { type: 'orb' as const, action: 'pin' as const },
      { type: 'orb' as const, action: 'draft' as const, text: '帮我看下桌面' },
      { type: 'orb' as const, action: 'send' as const, text: '直接执行这个任务' },
      { type: 'app' as const, action: 'launch' as const, appId: 'cursor', target: '/Applications/Cursor.app', name: 'Cursor' },
    ]
    const send = await router.handle(createRpcRequest('mesh.input.send', { events }))
    expect(handler.apply).toHaveBeenCalledWith(events)
    expect(send).toMatchObject({
      type: 'rpc.response',
      payload: { result: { ok: true, applied: 8 } },
    })

    const aiApps = await router.handle(createRpcRequest('mesh.input.apps', {}))
    expect(aiApps).toMatchObject({
      type: 'rpc.response',
      payload: {
        result: {
          platform: 'darwin',
          apps: [{ id: 'deepseek-harness', isDefault: true }],
        },
      },
    })
    const allApps = await router.handle(createRpcRequest('mesh.input.apps', { includeAll: true }))
    expect(handler.listApps).toHaveBeenLastCalledWith({ includeAll: true })
    expect((allApps as { payload: { result: { apps: unknown[] } } }).payload.result.apps).toHaveLength(2)

    const avatar = await router.handle(createRpcRequest('mesh.input.orbAvatar', {}))
    expect(avatar).toMatchObject({
      type: 'rpc.response',
      payload: {
        result: {
          version: 'preset:heart:1767225600000',
          mime: 'image/png',
          dataBase64: 'iVBORw0KGgo=',
        },
      },
    })

    // High-frequency input events log at debug level only (status + apps + avatar log at info).
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({ method: 'mesh.input.status' }))
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({ method: 'mesh.input.apps' }))
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({ method: 'mesh.input.orbAvatar' }))
    expect(logger.debug).toHaveBeenCalledOnce()
  })

  it('returns empty fields when orbAvatar returns null and rejects when omitted', async () => {
    const nullHandler: RemoteInputHandler = {
      status: () => ({ supported: true, platform: 'darwin', accessibilityGranted: true }),
      apply: async () => ({ ok: true as const, applied: 0 }),
      orbAvatar: async () => null,
      releaseAll: vi.fn(),
    }
    const routerWithNull = new RpcRouter(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      () => nullHandler,
    )
    const emptyAvatar = await routerWithNull.handle(createRpcRequest('mesh.input.orbAvatar', {}))
    expect(emptyAvatar).toMatchObject({
      type: 'rpc.response',
      payload: { result: { version: '', mime: '', dataBase64: '' } },
    })

    const omitHandler: RemoteInputHandler = {
      status: () => ({ supported: true, platform: 'darwin', accessibilityGranted: true }),
      apply: async () => ({ ok: true as const, applied: 0 }),
      releaseAll: vi.fn(),
    }
    const routerWithoutAvatar = new RpcRouter(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      () => omitHandler,
    )
    const unsupported = await routerWithoutAvatar.handle(createRpcRequest('mesh.input.orbAvatar', {}))
    expect(unsupported).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })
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
