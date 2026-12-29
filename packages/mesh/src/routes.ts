import type { IncomingMessage, ServerResponse } from 'node:http'
import { parsePairing, type PairingInput } from './pair.js'
import { MeshError, type MeshService } from './service.js'

export const MESH_ROUTE_PREFIX = '/.dsh-mesh/v1'

interface AdmittedPeerLike {
  readonly principal?: {
    readonly kind?: string
  }
}

interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    /**
     * Explicit route auth policy for Harness >=0.2.3-alpha.2 (where `required`
     * is also the default). Older hosts ignore this property.
     */
    auth?: 'anonymous' | 'required' | 'deny'
    handler(req: IncomingMessage, res: ServerResponse, peer?: AdmittedPeerLike): void | Promise<void>
  }): () => void | Promise<void>
  /**
   * The webServer's own Context. An app-level plugin (the phone runtime loads
   * `dsh-mesh` this way) is constructed in a *different* Context from the
   * webServer, and `runtimeContext.get('connection', false)` is undefined
   * there: the connection service belongs to the webServer's Context, not the
   * plugin's. Without this fallback every `/.dsh-mesh/v1/*` request would be
   * rejected with 401 even though the upstream route guard already admitted it.
   */
  ctx?: { get?(name: string, optional?: boolean): unknown }
}

interface ConnectionLike {
  requestRejection?(request: { headers: IncomingMessage['headers'] }): number | undefined
}

const MAX_BODY = 64 * 1024

/**
 * Find the connection service through the webServer's Context.
 *
 * Cordis `get(name, false)` returns undefined for a missing service; other
 * shapes (or a webServer without a Context) must not throw here, because a
 * thrown error at registration time would take the whole plugin down. Callers
 * still fail closed when this returns undefined.
 */
function resolveWebServerConnection(webServer: WebServerLike): ConnectionLike | undefined {
  const ctx = webServer.ctx
  if (ctx === undefined || typeof ctx.get !== 'function') return undefined
  const candidate = ctx.get('connection', false)
  if (candidate === null || typeof candidate !== 'object') return undefined
  const connection = candidate as ConnectionLike
  return typeof connection.requestRejection === 'function' ? connection : undefined
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new MeshError('invalid_message', 'Content-Type must be application/json.', 415)
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new MeshError('frame_too_large', 'Request body is too large.', 413)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new MeshError('invalid_message', 'Request body is not JSON.', 400)
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function registerMeshRoutes(
  webServer: WebServerLike | undefined,
  connection: ConnectionLike | undefined,
  service: MeshService,
): () => void {
  if (webServer === undefined) {
    const dispose = () => undefined
    return dispose
  }
  // The plugin's Context does not expose the `connection` service on the phone;
  // the webServer's Context does. Resolve it per request, not once here: the
  // service is registered asynchronously (`dshGoRouteRejection` waits up to 5s
  // for it), and a registration-time lookup can see it as absent forever.
  const guardFromWebServer = (): ConnectionLike | undefined => resolveWebServerConnection(webServer)
  return webServer.register({
    kind: 'prefix',
    path: MESH_ROUTE_PREFIX,
    auth: 'required',
    handler: async (req, res, peer) => {
      try {
        if (peer !== undefined) {
          // On Harness >=0.2.3-alpha.2, `webServer` enforces `webserver/authorize`
          // and passes the admitted `peer` directly (`connection.requestRejection`
          // was removed and `connection.admit` fails without `connection.authentication`).
          if (peer.principal?.kind !== 'owner') {
            json(res, 403, { error: 'forbidden', message: 'Owner access is required.' })
            return
          }
        } else {
          /*
           * Fail closed on <=0.2.2 and the phone runtime, where `webServer`
           * invokes `handler(req, res)` without a `peer`. These routes expose
           * pairing, prefs, session prompts and a Computer Use test hook; each
           * one is a privileged local action. A missing service or missing
           * method means the guard cannot run — never treat that as allowed.
           */
          const guard = typeof connection?.requestRejection === 'function'
            ? connection
            : guardFromWebServer()
          const rejection = typeof guard?.requestRejection === 'function'
            ? guard.requestRejection({ headers: req.headers })
            : 401
          if (rejection !== undefined) {
            json(res, rejection, { error: 'unauthorized', message: 'This request is not authenticated.' })
            return
          }
        }
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const path = url.pathname.slice(MESH_ROUTE_PREFIX.length) || '/'
        const method = req.method ?? 'GET'
        if (method === 'GET' && path === '/status') { json(res, 200, service.status()); return }
        if (method === 'POST' && path === '/pair') {
          const input = record(await body(req))
          const parsed: PairingInput = typeof input.pairing === 'string'
            ? parsePairing(input.pairing)
            : {
                serverUrl: String(input.serverUrl ?? '').trim(),
                code: String(input.code ?? '').trim(),
                fingerprint: String(input.fingerprint ?? '').trim(),
              }
          if (parsed.serverUrl === '' || parsed.code === '' || parsed.fingerprint === '') {
            throw new MeshError('bad_pairing', 'serverUrl, code and fingerprint are required.')
          }
          const pairing: PairingInput = typeof input.name === 'string'
            ? { ...parsed, name: input.name }
            : parsed
          json(res, 200, await service.pair(pairing)); return
        }
        if (method === 'POST' && path === '/unpair') { await service.unpair(); json(res, 200, service.status()); return }
        if (method === 'POST' && path === '/link') {
          // Step 1: create the pending link and return the approval URL at once.
          // It must not wait for approval: the caller needs this URL to open the
          // browser, so blocking here would deadlock the UI.
          const input = record(await body(req))
          json(res, 200, await service.startLink(
            String(input.serverUrl ?? '').trim(),
            typeof input.name === 'string' ? input.name.trim() : undefined,
          ))
          return
        }
        if (method === 'POST' && path === '/link/finish') {
          // Step 2: wait for the browser approval and adopt the credentials.
          // The UI calls this after opening the browser and shows a spinner.
          json(res, 200, await service.finishLink())
          return
        }
        if (method === 'POST' && path === '/link/poll') {
          // Step 2 for a mobile client: one collect attempt. A phone must not
          // hold a request open for the whole approval, because the app is
          // suspended in the background and its HTTP client has a deadline.
          const status = await service.pollLink()
          json(res, 200, status === undefined ? { pending: true } : { pending: false, status })
          return
        }
        if (method === 'POST' && path === '/link/cancel') {
          json(res, 200, service.cancelLink()); return
        }
        if (method === 'GET' && path === '/link/status') {
          json(res, 200, service.pendingLinkStatus()); return
        }
        if (method === 'POST' && path === '/name') {
          const input = record(await body(req))
          json(res, 200, await service.rename(String(input.name ?? ''))); return
        }
        if (method === 'GET' && path === '/prefs') { json(res, 200, service.prefs()); return }
        if (method === 'PUT' && path === '/prefs') { json(res, 200, service.updatePrefs(record(await body(req)) as never)); return }
        if (method === 'GET' && path === '/nodes') { json(res, 200, { items: service.nodes() }); return }
        if (method === 'GET' && path === '/tree') { json(res, 200, await service.tree()); return }
        if (method === 'GET' && path === '/events') {
          json(res, 200, { items: [], cursor: Number(url.searchParams.get('since') ?? 0) }); return
        }
        if (method === 'GET' && path === '/interactions') { json(res, 200, { items: service.interactions() }); return }
        if (method === 'GET' && path === '/tasks') { json(res, 200, { items: service.tasks() }); return }
        if (method === 'GET' && path === '/audit') {
          const direction = url.searchParams.get('direction') ?? 'all'
          if (direction !== 'all' && direction !== 'outbound' && direction !== 'inbound') {
            throw new MeshError('invalid_direction', 'The audit direction filter is invalid.', 400)
          }
          const peerNodeId = url.searchParams.get('peerNodeId') ?? undefined
          const limit = Number(url.searchParams.get('limit') ?? 100)
          json(res, 200, service.auditList({
            direction,
            ...(peerNodeId === undefined ? {} : { peerNodeId }),
            ...(Number.isFinite(limit) ? { limit } : {}),
          }))
          return
        }
        if (method === 'DELETE' && path === '/audit') { json(res, 200, service.auditClear()); return }
        if (method === 'GET' && path === '/memory/status') { json(res, 200, service.memoryStatus()); return }
        if (method === 'GET' && path === '/memory/prefs') { json(res, 200, service.memoryPrefs()); return }
        if (method === 'PUT' && path === '/memory/prefs') { json(res, 200, service.updateMemoryPrefs(record(await body(req)) as never)); return }
        if (method === 'POST' && path === '/memory/incognito') {
          const input = record(await body(req))
          const enabled = input.enabled === true
          if (typeof input.sessionId === 'string' && input.sessionId.trim() !== '') {
            service.superMemory.setSessionIncognito(enabled, input.sessionId.trim())
          } else {
            service.updateMemoryPrefs({ incognito: enabled })
          }
          json(res, 200, service.memoryStatus()); return
        }
        if (method === 'GET' && path === '/memory/items') {
          const q = url.searchParams.get('q') ?? undefined
          const rawKind = url.searchParams.get('kind') ?? 'all'
          const kind = rawKind === 'episode' || rawKind === 'fact' ? rawKind : 'all'
          const nodeId = url.searchParams.get('nodeId') ?? undefined
          const limit = Number(url.searchParams.get('limit') ?? 80)
          json(res, 200, { items: service.memoryItems({ q, kind, nodeId, ...(Number.isFinite(limit) ? { limit } : {}) }) }); return
        }
        if (method === 'POST' && path === '/memory/items') {
          const input = record(await body(req))
          const content = String(input.content ?? '').trim()
          if (content === '') throw new MeshError('invalid_message', 'content is required.', 400)
          const rawCat = String(input.category ?? 'note')
          const category = rawCat === 'preference' || rawCat === 'project' || rawCat === 'profile' ? rawCat : 'note'
          json(res, 201, service.superMemory.addManualFact(content, category)); return
        }
        const memItemMatch = /^\/memory\/items\/(episode|fact)\/([^/]+)$/.exec(path)
        if (memItemMatch !== null) {
          const kind = memItemMatch[1] as 'episode' | 'fact'
          const id = decodeURIComponent(memItemMatch[2]!)
          if (method === 'PUT') {
            const input = record(await body(req))
            const updated = service.superMemory.updateItem(kind, id, input as never)
            if (!updated) throw new MeshError('not_found', 'Memory item not found.', 404)
            json(res, 200, updated); return
          }
          if (method === 'DELETE') {
            const deleteBackup = url.searchParams.get('deleteBackup') === 'true'
            json(res, 200, await service.superMemory.forget(kind, id, deleteBackup)); return
          }
        }
        if (method === 'POST' && path === '/memory/sync') {
          json(res, 200, await service.superMemory.syncAll()); return
        }
        if (method === 'GET' && path === '/backup/status') {
          json(res, 200, await service.backupStatus()); return
        }
        if (method === 'PUT' && path === '/backup/prefs') {
          json(res, 200, service.updateBackupPrefs(record(await body(req)) as never)); return
        }
        if (method === 'POST' && path === '/backup/files') {
          const input = record(await body(req))
          const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : []
          if (paths.length === 0) throw new MeshError('invalid_message', 'paths is required.', 400)
          json(res, 200, await service.superMemory.backupExplicitFiles(paths, {
            note: typeof input.note === 'string' ? input.note : undefined,
            sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
            confirmLarge: input.confirmLarge === true,
          })); return
        }
        if (method === 'POST' && path === '/drop/inspect') {
          const input = record(await body(req))
          const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : []
          json(res, 200, service.dropInspect(paths)); return
        }
        if (method === 'POST' && path === '/drop/send') {
          const input = record(await body(req))
          const targetNodeId = String(input.targetNodeId ?? '').trim()
          const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : []
          if (targetNodeId === '') throw new MeshError('invalid_message', 'targetNodeId is required.', 400)
          if (paths.length === 0) throw new MeshError('invalid_message', 'paths is required.', 400)
          json(res, 200, service.dropSend({
            targetNodeId,
            paths,
            confirmLarge: input.confirmLarge === true,
          })); return
        }
        if (method === 'GET' && path === '/drop/jobs') {
          json(res, 200, { items: service.dropJobs() }); return
        }
        const dropCancelMatch = /^\/drop\/jobs\/([^/]+)\/cancel$/.exec(path)
        if (method === 'POST' && dropCancelMatch !== null) {
          json(res, 200, await service.dropCancel(decodeURIComponent(dropCancelMatch[1]!))); return
        }
        if (method === 'GET' && path === '/drop/events') {
          const since = Number(url.searchParams.get('since') ?? 0)
          json(res, 200, service.listDropEvents(Number.isFinite(since) ? since : 0)); return
        }
        if (method === 'POST' && path === '/dev/computer-use') {
          const input = record(await body(req))
          json(res, 200, await service.createLocalComputerUseSession(
            typeof input.workspaceId === 'string' ? input.workspaceId : undefined,
            String(input.text ?? ''),
          )); return
        }
        const remoteInputStatus = /^\/remote-input\/([^/]+)\/status$/.exec(path)
        if (method === 'GET' && remoteInputStatus !== null) {
          json(res, 200, await service.remoteInputStatus(decodeURIComponent(remoteInputStatus[1]!)))
          return
        }
        const remoteInputApps = /^\/remote-input\/([^/]+)\/apps$/.exec(path)
        if (method === 'GET' && remoteInputApps !== null) {
          const includeAll = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true'
          json(res, 200, await service.listRemoteApps(decodeURIComponent(remoteInputApps[1]!), { includeAll }))
          return
        }
        const remoteInputOrbAvatar = /^\/remote-input\/([^/]+)\/orb-avatar$/.exec(path)
        if (method === 'GET' && remoteInputOrbAvatar !== null) {
          json(res, 200, await service.remoteOrbAvatar(decodeURIComponent(remoteInputOrbAvatar[1]!)))
          return
        }
        const remoteInputSend = /^\/remote-input\/([^/]+)$/.exec(path)
        if (method === 'POST' && remoteInputSend !== null) {
          const input = record(await body(req))
          if (!Array.isArray(input.events)) {
            throw new MeshError('invalid_message', 'events array is required.', 400)
          }
          json(res, 200, await service.sendRemoteInput(
            decodeURIComponent(remoteInputSend[1]!),
            input.events as never,
          ))
          return
        }
        const createSession = /^\/sessions\/([^/]+)\/create$/.exec(path)
        if (method === 'POST' && createSession !== null) {
          const input = record(await body(req))
          json(res, 200, await service.createSession(
            decodeURIComponent(createSession[1]!),
            String(input.workspaceId ?? ''),
          ))
          return
        }
        const session = /^\/sessions\/([^/]+)\/([^/]+)\/(page|stream|prompt|cancel)$/.exec(path)
        if (session !== null) {
          const [, nodeId, sessionId, action] = session
          if (method === 'GET' && action === 'page') {
            json(res, 200, await service.page(decodeURIComponent(nodeId!), decodeURIComponent(sessionId!)))
            return
          }
          if (method === 'GET' && action === 'stream') {
            const since = Number(url.searchParams.get('since') ?? 0)
            json(res, 200, await service.stream(decodeURIComponent(nodeId!), decodeURIComponent(sessionId!), since))
            return
          }
          if (method === 'POST' && action === 'prompt') {
            const input = record(await body(req))
            await service.prompt(decodeURIComponent(nodeId!), decodeURIComponent(sessionId!), String(input.text ?? ''))
            json(res, 200, { ok: true }); return
          }
          if (method === 'POST' && action === 'cancel') {
            await service.cancel(decodeURIComponent(nodeId!), decodeURIComponent(sessionId!))
            json(res, 200, { ok: true }); return
          }
        }
        throw new MeshError('not_found', 'Unknown mesh route.', 404)
      } catch (error) {
        const mesh = error instanceof MeshError
          ? error
          : new MeshError('internal_error', error instanceof Error ? error.message : 'Unexpected error.', 500)
        json(res, mesh.status, { error: mesh.code, message: mesh.message })
      }
    },
  }) as () => void
}