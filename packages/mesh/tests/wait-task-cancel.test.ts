import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveMeshConfig } from '../src/config.js'
import { apply as applyDeviceAgent, remoteCompletionText } from '../src/device-agent.js'
import { MeshService } from '../src/service.js'
import type { MeshState } from '../src/state.js'
import type { MeshTask } from '../src/types.js'

function makeService(task: MeshTask): MeshService {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-mesh-wait-'))
  const service = new MeshService(
    resolveMeshConfig({ stateDir, platform: 'darwin', deviceName: 'Mac' }),
    {
      supportsCarrier: false,
      async invoke() { return {} },
      async dispatch() { return { ok: true, value: {} } },
      async open() { throw new Error('local stream unsupported') },
      failure(error: unknown) { return { code: 'INVALID_MESSAGE', message: String(error) } },
    },
    { debug() {}, info() {}, warn() {}, error() {} },
  )
  const state: MeshState = {
    v: 1,
    serverUrl: 'https://mesh.example',
    fingerprint: 'fp',
    platform: 'darwin',
    pairedAt: Date.now(),
    prefs: { allowIncoming: true, allowedCallers: [], allowGuardedTools: false },
    tasks: [task],
  }
  ;(service as unknown as { state: MeshState }).state = state
  ;(service as unknown as {
    peers: { peer(): { status: string; gateway: { dispatch(): Promise<{ ok: true; value: { items: { sessionId: string; running: boolean }[] } }> } } }
  }).peers = {
    peer: () => ({
      status: 'online',
      gateway: {
        dispatch: async () => ({
          ok: true,
          value: { items: [{ sessionId: 'session-remote', running: false }] },
        }),
      },
    }),
  }
  return service
}

function task(status: MeshTask['status']): MeshTask {
  return {
    taskId: 'task-1',
    originNodeId: 'node-a',
    targetNodeId: 'node-b',
    sessionId: 'session-remote',
    status,
    prompt: 'test',
    files: [],
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now() - 10_000,
  }
}

describe('remote task cancellation', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps a user-stop terminal instead of overwriting it with done', async () => {
    vi.useFakeTimers()
    const service = makeService(task('cancelled'))
    const pending = service.waitTask('task-1', 10_000)
    await vi.advanceTimersByTimeAsync(2_500)
    const settled = await pending
    expect(settled.status).toBe('cancelled')
  })

  it('settles a persisted running task after two idle reconciliations', async () => {
    const service = makeService(task('running'))
    const reconcile = (service as unknown as { reconcileTasks(): Promise<void> }).reconcileTasks.bind(service)
    await reconcile()
    expect(service.tasks()[0]?.status).toBe('running')
    await reconcile()
    expect(service.tasks()[0]?.status).toBe('done')
  })

  it('tells the caller that a manual stop is terminal, without the retry invitation', () => {
    const running = task('running')
    const stopped = { ...running, status: 'cancelled' as const }
    const text = remoteCompletionText('win32-node', running, stopped, 'partial output')
    expect(text).toContain('用户已经在互联窗口手动停止了远程后台任务')
    expect(text).toContain('状态：用户已手动停止')
    expect(text).toContain('不要重新启动它')
    expect(text).toContain('不要再次调用 device_agent')
  })
  it('resets a cancelled task back to running on mesh.prompt and clears queued items on stopTaskSession', async () => {
    const dispatched: Array<{ endpoint: string; payload: unknown }> = []
    let running = true
    const service = makeService(task('cancelled'))
    ;(service as unknown as {
      peers: {
        peer(): {
          status: string
          gateway: {
            open(endpoint: string, payload: unknown): Promise<AsyncIterable<unknown>>
            dispatch(endpoint: string, payload: unknown): Promise<{ ok: true; value: unknown }>
          }
        }
      }
    }).peers = {
      peer: () => ({
        status: 'online',
        gateway: {
          open: async () => ({
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'snapshot',
                records: [],
                cursor: 1,
                projections: {
                  values: {
                    inbox: {
                      'next-turn': [{ id: 'queued-1' }],
                      'next-step': [],
                    },
                  },
                },
              }
            },
          }),
          dispatch: async (endpoint: string, payload: unknown) => {
            dispatched.push({ endpoint, payload })
            if (endpoint === 'session/cancel') {
              running = false
              return { ok: true, value: { accepted: true } }
            }
            if (endpoint === 'session/list') {
              return { ok: true, value: { items: [{ sessionId: 'session-remote', running }] } }
            }
            return { ok: true, value: { accepted: true } }
          },
        },
      }),
    }

    await service.prompt('node-b', 'session-remote', 'new updated instruction')
    expect(service.tasks()[0]?.status).toBe('running')
    expect(service.tasks()[0]?.prompt).toBe('new updated instruction')

    const stopped = await service.stopTaskSession('node-b', 'session-remote', { markCancelled: true, timeoutMs: 2_000 })
    expect(stopped).toEqual({ stopped: true, wasRunning: true })
    expect(service.tasks()[0]?.status).toBe('cancelled')
    expect(dispatched.some(entry => entry.endpoint === 'session/updateQueue')).toBe(true)
    expect(dispatched.some(entry => entry.endpoint === 'session/cancel')).toBe(true)
  })

  it('reports stopped: false when remote session remains running past timeout', async () => {
    vi.useFakeTimers()
    const service = makeService(task('running'))
    ;(service as unknown as {
      peers: { peer(): { status: string; gateway: { dispatch(endpoint: string): Promise<{ ok: true; value: unknown }> } } }
    }).peers = {
      peer: () => ({
        status: 'online',
        gateway: {
          dispatch: async (endpoint: string) => {
            if (endpoint === 'session/list') {
              return { ok: true, value: { items: [{ sessionId: 'session-remote', running: true }] } }
            }
            return { ok: true, value: { accepted: true } }
          },
        },
      }),
    }
    const pending = service.stopTaskSession('node-b', 'session-remote', { markCancelled: true, timeoutMs: 500 })
    await vi.advanceTimersByTimeAsync(1_000)
    const result = await pending
    expect(result).toEqual({ stopped: false, wasRunning: true })
    // Status stays running because the remote task did not settle.
    expect(service.tasks()[0]?.status).toBe('running')
  })

  it('aborts waitTask cleanly without mutating status when signal aborts', async () => {
    vi.useFakeTimers()
    const service = makeService(task('running'))
    const controller = new AbortController()
    const pending = service.waitTask('task-1', 10_000, controller.signal)
    controller.abort()
    const settled = await pending
    expect(settled.status).toBe('running')
  })

  it('interrupts running remote task by default in device_agent and verifies stop in device_agent_stop', async () => {
    const tools = new Map<string, any>()
    const calls: string[] = []
    let watchAborted = false
    const existingTask = task('running')
    const mesh = {
      nodes: () => [{ nodeId: 'node-b', name: 'Win2', platform: 'win32', online: true, hostDeviceId: 'host-b' }],
      tasks: () => [existingTask],
      stopTaskSession: async (_nodeId: string, _sessionId: string, opts: { markCancelled?: boolean }) => {
        calls.push(`stop:${opts.markCancelled ? 'cancel' : 'interrupt'}`)
        return { stopped: true, wasRunning: true }
      },
      prompt: async () => {
        calls.push('prompt')
        existingTask.status = 'running'
      },
      waitTask: async (_taskId: string, _timeoutMs: number, signal?: AbortSignal) => {
        return await new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            watchAborted = true
            resolve(existingTask)
          }, { once: true })
        })
      },
    }
    const ctx = {
      get: (name: string) => name === 'mesh' ? mesh : undefined,
      tools: { register: (definition: any) => { tools.set(definition.name, definition) } },
    }
    applyDeviceAgent(ctx as never)

    const fakeCaller = {
      whenIdle: async () => undefined,
      followup: () => { throw new Error('aborted watch must not deliver followup') },
      session: { id: 'orb-1', header: { cwd: '/tmp' } },
    }

    // Default interrupt mode on running session stops first, then prompts.
    const updated = await tools.get('device_agent')!.execute(
      { device: 'Win2', session_id: 'session-remote', task: 'switch to blue theme' },
      { agent: fakeCaller },
    )
    expect(updated).toMatchObject({ accepted: true, interrupted: true, session_id: 'session-remote' })
    expect(calls).toEqual(['stop:interrupt', 'prompt'])

    // Explicit queue mode skips interrupt and aborts the earlier watcher before starting the next.
    calls.length = 0
    const queued = await tools.get('device_agent')!.execute(
      { device: 'Win2', session_id: 'session-remote', task: 'after that, add sound', mode: 'queue' },
      { agent: fakeCaller },
    )
    expect(queued).toMatchObject({ accepted: true, session_id: 'session-remote' })
    expect(queued.interrupted).toBeUndefined()
    expect(calls).toEqual(['prompt'])
    expect(watchAborted).toBe(true)

    // device_agent_stop is non-concurrency-safe and reports verified idle state.
    calls.length = 0
    expect(tools.get('device_agent_stop')!.isConcurrencySafe()).toBe(false)
    const stopped = await tools.get('device_agent_stop')!.execute({ device: 'Win2', session_id: 'session-remote' })
    expect(stopped).toMatchObject({ accepted: true, stopped: true, status: 'idle', device: 'Win2', session_id: 'session-remote' })
    expect(calls).toEqual(['stop:cancel'])
  })
})
describe('remote session live stream', () => {
  it('returns only durable events newer than the cursor', async () => {
    async function* frames() {
      yield {
        type: 'snapshot',
        cursor: 5,
        records: [{ type: 'event', event: { type: 'user/message', seq: 5, data: { text: 'hi' } } }],
      }
      yield { type: 'event', event: { type: 'assistant/message', seq: 6, data: { text: 'ok' } } }
      yield { type: 'assistant-stream', frame: { text: 'ignored' } }
      yield { type: 'event', event: { type: 'turn/end', seq: 7, data: { turn: 1 } } }
    }
    const service = makeService(task('running'))
    ;(service as unknown as {
      peers: { peer(): { status: string; gateway: { open(): Promise<AsyncIterable<unknown>> } } }
    }).peers = {
      peer: () => ({ status: 'online', gateway: { open: async () => frames() } }),
    }
    const first = await service.stream('node-b', 'session-remote', 4)
    expect(first.items.map(item => (item as { seq: number }).seq)).toEqual([5])
    expect(first.cursor).toBe(5)
    const second = await service.stream('node-b', 'session-remote', 5)
    expect(second.items.map(item => (item as { seq: number }).seq)).toEqual([6])
    expect(second.cursor).toBe(6)
  })
})
