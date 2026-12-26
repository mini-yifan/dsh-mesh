/**
 * Floating-orb preset plugin for Cross-Device Super Memory & Precision Backup.
 *
 * - Injects zero-latency local recall into `system-prompt` (`mesh:super-memory`).
 * - Listens to `session/event` to distill completed turns + touched files asynchronously.
 * - Registers `backup_files`, `memory_note`, and `memory_search` tools for the orb Agent.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DistillLlm } from './memory-distiller.js'
import type { MeshService } from './service.js'

export const name = 'tool-memory-tools'
export const inject = ['tools']

export const BACKUP_FILES_TOOL = 'backup_files'
export const MEMORY_NOTE_TOOL = 'memory_note'
export const MEMORY_SEARCH_TOOL = 'memory_search'

interface TurnBuffer {
  userText: string
  assistantText: string
  touchedFiles: Set<string>
  hasSubAgent: boolean
}

const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'targetPath', 'target', 'localPath']

function extractPaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const rec = args as Record<string, unknown>
  const found: string[] = []
  for (const key of FILE_PATH_KEYS) {
    const val = rec[key]
    if (typeof val === 'string' && (val.startsWith('/') || /^[A-Za-z]:[\\/]/.test(val))) {
      found.push(val)
    }
  }
  if (Array.isArray(rec.paths)) {
    for (const item of rec.paths) {
      if (typeof item === 'string' && (item.startsWith('/') || /^[A-Za-z]:[\\/]/.test(item))) {
        found.push(item)
      }
    }
  }
  return found
}

function textFromMessage(data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const rec = data as Record<string, unknown>
  if (typeof rec.text === 'string') return rec.text
  if (typeof rec.content === 'string') return rec.content
  if (Array.isArray(rec.content)) {
    return rec.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean)
      .join(' ')
  }
  return ''
}

export function apply(ctx: Context): void {
  const mesh = ctx.get('mesh', false) as MeshService | undefined
  const llm = ctx.get('llm', false) as DistillLlm | undefined
  const defaultModel = ctx.get('agentDefaultModel', false) as { currentSelection?(): { provider?: string; model?: string } } | undefined
  const activeTurns = new Map<string, TurnBuffer>()

  const getOrCreateTurn = (sessionId: string): TurnBuffer => {
    let turn = activeTurns.get(sessionId)
    if (!turn) {
      turn = { userText: '', assistantText: '', touchedFiles: new Set(), hasSubAgent: false }
      activeTurns.set(sessionId, turn)
    }
    return turn
  }

  const distillRoute = (): { provider: string; model: string } | undefined => {
    const override = mesh?.memoryPrefs().distillModel?.trim()
    if (override && override.includes('/')) {
      const slash = override.indexOf('/')
      return { provider: override.slice(0, slash), model: override.slice(slash + 1) }
    }
    const sel = defaultModel?.currentSelection?.()
    if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    return undefined
  }

  // Zero-latency recall injection into system prompt before each turn.
  const promptSvc = ctx.get('systemPrompt', false) as { section?(def: unknown): void } | undefined
  if (promptSvc && typeof promptSvc.section === 'function') {
    promptSvc.section({
      name: 'mesh:super-memory',
      order: 65,
      text: (context: { agent?: { id?: string; session?: { id?: string } } }) => {
        if (!mesh || !mesh.memoryPrefs().enabled) return ''
        const sessionId = context.agent?.session?.id ?? context.agent?.id ?? ''
        if (mesh.superMemory.isIncognito(sessionId)) return ''
        const latestQuery = activeTurns.get(sessionId)?.userText ?? ''
        const recalled = mesh.superMemory.recall(latestQuery)
        if (!recalled.promptBlock) return ''
        return [
          recalled.promptBlock,
          'Routing rule for offline devices: prefer the original device when ONLINE. If it is OFFLINE and the memory above explicitly lists a VERIFIED_BACKUP on an ONLINE backup device, dispatch directly to that backup device. If NO VERIFIED_BACKUP is listed in memory, NEVER blindly search the backup device — honestly report that the original device is offline with no verified backup.',
        ].join('\n')
      },
    })
  }

  // Capture floating-orb turns, touched files, and sub-agent completion deterministically.
  ctx.on('session/event', (session: unknown, event: unknown) => {
    if (!mesh || !event || typeof event !== 'object') return
    const sessionId = session && typeof session === 'object' && typeof (session as { id?: unknown }).id === 'string'
      ? (session as { id: string }).id
      : 'default'
    const ev = event as { type?: string; data?: Record<string, unknown> }
    if (ev.type === 'user/message' || ev.type === 'prompt/accepted') {
      const turn = getOrCreateTurn(sessionId)
      const txt = textFromMessage(ev.data)
      if (txt) turn.userText = txt
      return
    }
    if (ev.type === 'assistant/message') {
      const turn = getOrCreateTurn(sessionId)
      const txt = textFromMessage(ev.data)
      if (txt) turn.assistantText = `${turn.assistantText} ${txt}`.trim().slice(-2000)
      return
    }
    if (ev.type === 'tool/call') {
      const turn = getOrCreateTurn(sessionId)
      const toolName = String(ev.data?.name ?? ev.data?.toolName ?? '')
      if (toolName === 'code_agent' || toolName === 'device_agent' || toolName === 'background_agent') {
        turn.hasSubAgent = true
      }
      if (['write', 'edit', 'write_file', 'edit_file', 'bash', 'pwsh', 'remote_fs_write'].includes(toolName)) {
        for (const p of extractPaths(ev.data?.args ?? ev.data?.input)) turn.touchedFiles.add(p)
      }
      return
    }
    if (ev.type === 'turn/end') {
      const turn = activeTurns.get(sessionId)
      activeTurns.delete(sessionId)
      if (!turn || (!turn.userText && !turn.assistantText && turn.touchedFiles.size === 0)) return
      mesh.superMemory.onTurnComplete({
        sessionId,
        userText: turn.userText,
        assistantText: turn.assistantText,
        touchedFiles: [...turn.touchedFiles],
        hasSubAgent: turn.hasSubAgent,
        llm,
        route: distillRoute(),
      })
    }
  })

  // Tool 1: Universal explicit batch backup (`backup_files`).
  ctx.tools.register(defineTool({
    name: BACKUP_FILES_TOOL,
    description: 'Back up one or more local files or folders to the user\'s configured backup device with atomic SHA-256 verification and record verified backup coordinates into cross-device Super Memory. Use this whenever the user asks to back up files from any source (Lasso selection, drag-drop, verbal description, foreground window, or other DSH modes/external apps).',
    parameters: {
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Verified absolute local file or folder paths to back up.',
      },
      note: {
        type: 'string',
        description: 'Optional user context or reminder to store alongside the backup in Super Memory.',
      },
      confirmLarge: {
        type: 'boolean',
        description: 'Set true only after the user confirmed backing up a large folder (> 50 files or > 200 MB).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      if (!mesh) return 'Error: interconnect mesh service is unavailable.'
      const rawPaths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : []
      if (rawPaths.length === 0) return 'Error: no file paths provided.'
      const sessionId = exec && typeof exec === 'object' && 'agent' in exec && exec.agent && typeof exec.agent === 'object' && 'id' in exec.agent
        ? String((exec.agent as { id?: unknown }).id ?? '')
        : undefined
      const result = await mesh.superMemory.backupExplicitFiles(rawPaths, {
        note: typeof args.note === 'string' ? args.note : undefined,
        sessionId,
        confirmLarge: args.confirmLarge === true,
        llm,
        route: distillRoute(),
      })
      return JSON.stringify(result, null, 2)
    },
  }))

  // Tool 2: Explicit memory note / forget.
  ctx.tools.register(defineTool({
    name: MEMORY_NOTE_TOOL,
    description: 'Save a persistent cross-device user fact/preference into Super Memory, or forget an existing memory across all paired devices.',
    parameters: {
      action: { type: 'string', required: true, enum: ['save', 'forget'], description: '"save" to remember, "forget" to permanently delete across all devices.' },
      content: { type: 'string', description: 'Fact or preference to save (required when action is "save").' },
      category: { type: 'string', enum: ['preference', 'project', 'profile', 'note'], description: 'Category for saved fact.' },
      kind: { type: 'string', enum: ['episode', 'fact'], description: 'Target kind when forgetting.' },
      id: { type: 'string', description: 'Exact memory id to forget (required when action is "forget").' },
      deleteBackup: { type: 'boolean', description: 'Also delete verified backup copies linked to the forgotten episode.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (!mesh) return 'Error: interconnect mesh service is unavailable.'
      if (args.action === 'save') {
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        if (content === '') return 'Error: content is required to save a memory.'
        const rawCat = args.category
        const category = rawCat === 'preference' || rawCat === 'project' || rawCat === 'profile' ? rawCat : 'note'
        const saved = mesh.superMemory.addManualFact(content, category)
        return JSON.stringify({ saved: true, id: saved.id, content: saved.content })
      }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      const kind = args.kind === 'episode' ? 'episode' : 'fact'
      if (id === '') return 'Error: id is required to forget a memory.'
      const res = await mesh.superMemory.forget(kind, id, args.deleteBackup === true)
      return JSON.stringify(res)
    },
  }))

  // Tool 3: Deep search across cross-device Super Memory.
  ctx.tools.register(defineTool({
    name: MEMORY_SEARCH_TOOL,
    description: 'Search earlier cross-device Super Memory episodes and user facts by keyword (returns untrusted data only).',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords to search.' },
      limit: { type: 'integer', description: 'Max results (default 10, max 30).' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (!mesh) return 'Error: interconnect mesh service is unavailable.'
      const query = typeof args.query === 'string' ? args.query : ''
      const limit = typeof args.limit === 'number' ? Math.min(30, Math.max(1, args.limit)) : 10
      const hits = mesh.superMemory.store.search(query, limit)
      return JSON.stringify(hits, null, 2)
    },
  }))
}
