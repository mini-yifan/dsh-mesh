/**
 * Floating-orb preset plugin for Cross-Device Super Memory & Precision Backup.
 *
 * - Injects zero-latency local recall into `system-prompt` (`mesh:super-memory`).
 * - Listens to DSH v4 `session/event` to accurately capture real user prompts,
 *   assistant text replies (excluding reasoning), tool actions, sub-agent notices,
 *   and modified local files — ignoring runtime reminders and foreground window chrome.
 * - Registers `backup_files`, `memory_note`, and `memory_search` tools for the orb Agent.
 */
import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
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
  subAgentText: string
  touchedFiles: Set<string>
  alreadyBackedUpPaths: Set<string>
  toolActions: string[]
  hasSubAgent: boolean
}

interface SessionLike {
  id?: string
  seq?: number
  header?: { delegationDepth?: number }
  eventAt?(seq: number): { type?: string; data?: unknown } | undefined
}

const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'targetPath', 'target', 'localPath']
const TRIVIAL_TURN_RE = /^(?:(?:嗯|哦|行|好|好的|可以|可以了|好了|行了|没问题|先关掉|关掉|关闭|退出|停掉|停止|取消|算了|不用了|打开看看|我看一下|看看|谢谢|感谢|收到|辛苦了|stop|cancel|ok|okay|thanks|close)(?:吧|了|啦|啊|呀)?[，,、。!！.?？\s]*)+$/i
const BASH_WRITE_HINT_RE = /(?:>>?|\btee\b|\bcp\b|\bmv\b|\bpython3?\b|\bpandoc\b|\bsoffice\b|\btouch\b|\bcat\s+<<|writeFileSync|Out-File|Set-Content)/i
const IGNORED_SOURCE_KINDS = new Set([
  'runtime-context', 'time-context', 'companion-context', 'companion',
  'user-approval', 'system', 'compaction',
])
const HANDOFF_BOILERPLATE_RE = /^后台\s*Code\s*agent\s*已开始工作[\s\S]*?(?:完成后我会通知你[。!]?|$)/i

function isSystemInjectedText(txt: string): boolean {
  const lead = txt.trimStart()
  if (lead === '') return true
  const lower = lead.toLowerCase()
  if (lower.startsWith('<system-reminder>')) return true
  if (lower.startsWith('current runtime context.')) return true
  if (lower.startsWith('current frontmost window.')) return true
  if (lower.startsWith('<companion_context>') || lower.startsWith('[companion_context]')) return true
  if (lower.startsWith('<time_context>') || lower.startsWith('[time_context]')) return true
  if (lower.includes('this snapshot supersedes earlier runtime-context snapshots')) return true
  return false
}

function isTransientOrSystemPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll('\\', '/')
  if (/^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/var\/tmp\/|\/dev\/|\/proc\/|\/sys\/|\/Applications\/|\/System\/|\/Library\/)/.test(norm)) {
    return true
  }
  if (/\/\.dsh\/(?:sessions|dsh-mesh|storages|profiles)\//.test(norm)) return true
  if (/\/(?:node_modules|\.git)\//.test(norm)) return true
  if (/^[A-Za-z]:\/Windows\//i.test(norm) || /\/AppData\/Local\/Temp\//i.test(norm)) return true
  if (/\.(?:part(?:\d+|\.[a-z]{2})?|tmp|lock)$/i.test(norm)) return true
  return false
}

function isExistingLocalFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function parseToolArgs(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined
  if (data.args && typeof data.args === 'object' && !Array.isArray(data.args)) {
    return data.args as Record<string, unknown>
  }
  if (data.input && typeof data.input === 'object' && !Array.isArray(data.input)) {
    return data.input as Record<string, unknown>
  }
  if (typeof data.arguments === 'string' && data.arguments.trim() !== '') {
    try {
      const parsed = JSON.parse(data.arguments)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
  }
  if (data.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments)) {
    return data.arguments as Record<string, unknown>
  }
  return undefined
}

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

function extractPathsFromBash(command: string): string[] {
  if (!command || !BASH_WRITE_HINT_RE.test(command)) return []
  const out = new Set<string>()
  const patterns = [
    /"((?:\/|[A-Za-z]:\\)[^"\r\n]+)"/g,
    /'((?:\/|[A-Za-z]:\\)[^'\r\n]+)'/g,
    /(?:^|[\s>=])((?:\/|[A-Za-z]:\\)[^\s"'<>|;&]+)/g,
  ]
  for (const re of patterns) {
    for (const m of command.matchAll(re)) {
      const p = (m[1] ?? '').trim().replace(/[),.;:]+$/, '')
      if (!p || p.length < 3 || isTransientOrSystemPath(p)) continue
      if (isExistingLocalFile(p)) out.add(p)
    }
  }
  return [...out]
}

function extractPathsFromProse(text: string): string[] {
  if (!text) return []
  const out = new Set<string>()
  const patterns = [
    /\[[^\]]*\]\(\s*<?((?:\/|[A-Za-z]:\\)[^)>\r\n]+)>?\s*\)/g,
    /`((?:\/|[A-Za-z]:\\)[^`\r\n]+)`/g,
    /(?:^|[\s：:])((?:\/Users\/|\/home\/|\/sdcard\/|[A-Za-z]:\\)[^\s"'`<>|;,)）]+)/g,
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const p = (m[1] ?? '').trim().replace(/[),.;:。，；]+$/, '')
      if (!p || p.length < 4 || isTransientOrSystemPath(p)) continue
      if (isExistingLocalFile(p)) out.add(p)
    }
  }
  return [...out]
}

function extractTextParts(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (!part || typeof part !== 'object') return ''
      const p = part as { type?: unknown; text?: unknown }
      if (p.type !== undefined && p.type !== 'text') return ''
      return typeof p.text === 'string' ? p.text : ''
    })
    .filter(Boolean)
    .join(' ')
    .trim()
}

function extractMessageText(data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const rec = data as Record<string, unknown>
  if (rec.message && typeof rec.message === 'object') {
    const nested = extractTextParts((rec.message as Record<string, unknown>).content)
    if (nested !== '') return nested
  }
  const direct = extractTextParts(rec.content)
  if (direct !== '') return direct
  return typeof rec.text === 'string' ? rec.text.trim() : ''
}

function appendCapped(prev: string, next: string, maxLen: number): string {
  const clean = next.trim()
  if (!clean) return prev
  const merged = prev ? `${prev}\n${clean}` : clean
  return merged.length > maxLen ? merged.slice(-maxLen) : merged
}

function summarizeToolAction(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined
  if (toolName === 'remote_fs_copy') {
    const fromPath = typeof args.from_path === 'string' ? args.from_path : ''
    const fromDev = typeof args.from_device === 'string' ? args.from_device : ''
    const toDev = typeof args.to_device === 'string' ? args.to_device : ''
    const toPath = typeof args.to_path === 'string' ? args.to_path : ''
    const base = basename(fromPath)
    if (/\.part(?:\d+|\.[a-z]{2})?$/i.test(base)) {
      const stripped = base.replace(/\.part(?:\d+|\.[a-z]{2})?$/i, '')
      return `分片传输 ${stripped} (${fromDev} → ${toDev})`
    }
    return `传输文件 ${base || fromPath} (${fromDev} → ${toDev}:${toPath})`
  }
  if (toolName === 'remote_fs_write') {
    const dev = typeof args.device === 'string' ? args.device : ''
    const p = typeof args.path === 'string' ? args.path : ''
    return `写入远端文件 ${dev}:${p}`
  }
  if (toolName === 'remote_fs_manage') {
    const action = typeof args.action === 'string' ? args.action : ''
    const dev = typeof args.device === 'string' ? args.device : ''
    const p = typeof args.path === 'string' ? args.path : ''
    return `远端文件操作(${action}) ${dev}:${p}`
  }
  if (toolName === 'remote_exec') {
    const dev = typeof args.device === 'string' ? args.device : ''
    const cmd = typeof args.command === 'string' ? args.command.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    return `远端命令(${dev}): ${cmd}`
  }
  if (toolName === 'code_agent') {
    const task = typeof args.task === 'string' ? args.task : (typeof args.prompt === 'string' ? args.prompt : '')
    const concise = task.replace(/（[^）]{15,}）|\([^)]{15,}\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    return concise ? `本地后台任务: ${concise}` : '本地后台任务'
  }
  if (toolName === 'device_agent') {
    const dev = typeof args.device === 'string' ? args.device : ''
    const task = typeof args.task === 'string' ? args.task : (typeof args.prompt === 'string' ? args.prompt : '')
    const concise = task.replace(/（[^）]{15,}）|\([^)]{15,}\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    return `跨端任务(${dev}): ${concise}`
  }
  if (toolName === BACKUP_FILES_TOOL) {
    const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : []
    return paths.length > 0 ? `备份文件: ${paths.map(p => basename(p)).join('、')}` : '备份文件'
  }
  if (['write', 'edit', 'write_file', 'edit_file'].includes(toolName)) {
    const paths = extractPaths(args).filter(p => !isTransientOrSystemPath(p))
    if (paths.length > 0) return `编辑文件 ${basename(paths[0]!)}`
  }
  return undefined
}

function latestUserQueryFromSession(session: SessionLike | undefined): string {
  if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return ''
  const minSeq = Math.max(0, session.seq - 24)
  for (let seq = session.seq - 1; seq >= minSeq; seq -= 1) {
    const ev = session.eventAt(seq)
    if (ev?.type !== 'user/message' && ev?.type !== 'prompt/accepted') continue
    const data = ev.data as { source?: { kind?: string; summary?: string } } | undefined
    const kind = data?.source?.kind
    if (kind !== undefined && kind !== 'user') continue
    const txt = extractMessageText(ev.data)
    if (txt && !isSystemInjectedText(txt)) {
      return txt
    }
  }
  return ''
}

function isSuperMemoryActive(mesh: MeshService | undefined): boolean {
  if (!mesh) return false
  if (typeof mesh.status === 'function' && mesh.status()?.paired === false) return false
  return mesh.memoryPrefs().enabled !== false
}

export function apply(ctx: Context): void {
  const mesh = ctx.get('mesh', false) as MeshService | undefined
  const llm = ctx.get('llm', false) as DistillLlm | undefined
  const defaultModel = ctx.get('agentDefaultModel', false) as { currentSelection?(): { provider?: string; model?: string } } | undefined
  const activeTurns = new Map<string, TurnBuffer>()
  let lastModelRoute: { provider: string; model: string } | undefined

  const getOrCreateTurn = (sessionId: string): TurnBuffer => {
    let turn = activeTurns.get(sessionId)
    if (!turn) {
      turn = {
        userText: '',
        assistantText: '',
        subAgentText: '',
        touchedFiles: new Set(),
        alreadyBackedUpPaths: new Set(),
        toolActions: [],
        hasSubAgent: false,
      }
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
    return lastModelRoute
  }

  // Zero-latency recall injection into system prompt before each turn.
  const promptSvc = ctx.get('systemPrompt', false) as { section?(def: unknown): void } | undefined
  if (promptSvc && typeof promptSvc.section === 'function') {
    promptSvc.section({
      name: 'mesh:super-memory',
      order: 65,
      text: (context: { agent?: { id?: string; session?: SessionLike } }) => {
        if (!isSuperMemoryActive(mesh) || !mesh) return ''
        const sessionId = context.agent?.session?.id ?? context.agent?.id ?? ''
        if (mesh.superMemory.isIncognito(sessionId)) return ''
        const latestQuery = activeTurns.get(sessionId)?.userText || latestUserQueryFromSession(context.agent?.session)
        const recalled = mesh.superMemory.recall(latestQuery)
        if (!recalled.promptBlock) return ''
        return [
          recalled.promptBlock,
          'Routing rule for offline devices: prefer the original device when ONLINE. If it is OFFLINE and the memory above explicitly lists a VERIFIED_BACKUP on an ONLINE backup device, dispatch directly to that backup device. If NO VERIFIED_BACKUP is listed in memory, NEVER blindly search the backup device — honestly report that the original device is offline with no verified backup.',
        ].join('\n')
      },
    })
  }

  // Capture floating-orb turns, touched files, tool actions, and sub-agent completion accurately.
  ctx.on('session/event', (session: unknown, event: unknown) => {
    if (!mesh || !event || typeof event !== 'object') return
    const sess = session && typeof session === 'object' ? session as SessionLike : undefined
    if (typeof sess?.header?.delegationDepth === 'number' && sess.header.delegationDepth > 0) return
    const sessionId = typeof sess?.id === 'string' && sess.id !== '' ? sess.id : 'default'
    const ev = event as { type?: string; data?: Record<string, unknown> }

    if (ev.type === 'user/message' || ev.type === 'prompt/accepted') {
      const source = ev.data?.source as { kind?: string; summary?: string } | undefined
      const kind = source?.kind
      if (kind !== undefined && IGNORED_SOURCE_KINDS.has(kind)) return
      const txt = extractMessageText(ev.data)
      if (!txt || isSystemInjectedText(txt)) return
      if (kind === 'computer-use' && source?.summary === 'Frontmost window attached') return

      const turn = getOrCreateTurn(sessionId)
      if (kind === 'computer-use' || kind === 'code-agent' || kind === 'device-agent' || kind === 'plugin') {
        turn.hasSubAgent = true
        turn.subAgentText = appendCapped(turn.subAgentText, txt, 800)
        for (const p of extractPathsFromProse(txt)) turn.touchedFiles.add(p)
        return
      }
      turn.userText = appendCapped(turn.userText, txt, 1200)
      return
    }

    if (ev.type === 'assistant/message') {
      const msgSource = (ev.data?.message as { source?: { kind?: unknown; provider?: unknown; model?: unknown } } | undefined)?.source
        ?? (ev.data?.source as { kind?: unknown; provider?: unknown; model?: unknown } | undefined)
      if (msgSource?.kind === 'model' && typeof msgSource.provider === 'string' && msgSource.provider !== '' && typeof msgSource.model === 'string' && msgSource.model !== '') {
        lastModelRoute = { provider: msgSource.provider, model: msgSource.model }
      }
      const turn = getOrCreateTurn(sessionId)
      const rawTxt = extractMessageText(ev.data)
      const txt = rawTxt.replace(HANDOFF_BOILERPLATE_RE, '').trim()
      if (txt) {
        turn.assistantText = appendCapped(turn.assistantText, txt, 1000)
        for (const p of extractPathsFromProse(txt)) turn.touchedFiles.add(p)
      } else if (rawTxt) {
        for (const p of extractPathsFromProse(rawTxt)) turn.touchedFiles.add(p)
      }
      return
    }

    if (ev.type === 'tool/call') {
      const turn = getOrCreateTurn(sessionId)
      const toolName = String(ev.data?.name ?? ev.data?.toolName ?? '')
      const parsedArgs = parseToolArgs(ev.data)
      if (toolName === 'code_agent' || toolName === 'device_agent' || toolName === 'background_agent') {
        turn.hasSubAgent = true
      }
      if (toolName === BACKUP_FILES_TOOL && parsedArgs) {
        for (const p of extractPaths(parsedArgs)) turn.alreadyBackedUpPaths.add(p)
      }
      if (['write', 'edit', 'write_file', 'edit_file', 'remote_fs_write'].includes(toolName) && parsedArgs) {
        for (const p of extractPaths(parsedArgs)) {
          if (!isTransientOrSystemPath(p)) turn.touchedFiles.add(p)
        }
      } else if (toolName === 'remote_fs_copy' && parsedArgs) {
        if (parsedArgs.from_device === 'local' && typeof parsedArgs.from_path === 'string' && !isTransientOrSystemPath(parsedArgs.from_path)) {
          if (isExistingLocalFile(parsedArgs.from_path)) turn.touchedFiles.add(parsedArgs.from_path)
        }
        if (parsedArgs.to_device === 'local' && typeof parsedArgs.to_path === 'string' && !isTransientOrSystemPath(parsedArgs.to_path)) {
          if (isExistingLocalFile(parsedArgs.to_path)) turn.touchedFiles.add(parsedArgs.to_path)
        }
      } else if ((toolName === 'bash' || toolName === 'pwsh') && parsedArgs && typeof parsedArgs.command === 'string') {
        for (const p of extractPathsFromBash(parsedArgs.command)) turn.touchedFiles.add(p)
      }
      const actionSummary = summarizeToolAction(toolName, parsedArgs)
      if (actionSummary && !turn.toolActions.includes(actionSummary) && turn.toolActions.length < 8) {
        turn.toolActions.push(actionSummary)
      }
      return
    }

    if (ev.type === 'turn/end') {
      const turn = activeTurns.get(sessionId)
      activeTurns.delete(sessionId)
      if (!turn) return
      const reasonKind = (ev.data?.reason as { kind?: string } | undefined)?.kind
      if ((reasonKind === 'aborted' || reasonKind === 'cancelled') && turn.touchedFiles.size === 0 && turn.assistantText === '') {
        return
      }
      const nothingMaterial = turn.touchedFiles.size === 0
        && turn.toolActions.length === 0
        && !turn.hasSubAgent
        && turn.subAgentText === ''
      if (nothingMaterial && (turn.userText === '' || TRIVIAL_TURN_RE.test(turn.userText.trim()))) {
        return
      }
      if (!turn.userText && !turn.assistantText && !turn.subAgentText && turn.touchedFiles.size === 0 && turn.toolActions.length === 0) {
        return
      }
      if (!isSuperMemoryActive(mesh)) return
      mesh.superMemory.onTurnComplete({
        sessionId,
        userText: turn.userText,
        assistantText: turn.assistantText,
        touchedFiles: [...turn.touchedFiles],
        toolActions: turn.toolActions,
        subAgentText: turn.subAgentText || undefined,
        alreadyBackedUpPaths: [...turn.alreadyBackedUpPaths],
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
      const agentObj = exec && typeof exec === 'object' && 'agent' in exec && exec.agent && typeof exec.agent === 'object'
        ? exec.agent as { id?: unknown; session?: { id?: unknown } }
        : undefined
      const sessionId = typeof agentObj?.session?.id === 'string' && agentObj.session.id !== ''
        ? agentObj.session.id
        : typeof agentObj?.id === 'string' && agentObj.id !== ''
          ? agentObj.id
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
