/**
 * Single-shot lightweight source-side memory distiller.
 *
 * Strictly separates factual backup receipts (attached deterministically by Worker code)
 * from prose summarization (produced by an optional single `llm.stream` call with a
 * deterministic rule-based fallback so memories never drop on model hiccups).
 *
 * Super Memory v2 (work-focused + conservative explicit profile):
 * - Emits `saveEpisode` value gate so trivial small talk doesn't clutter the work timeline,
 *   while STILL extracting explicit long-term `facts` (profile/preference/project/note).
 * - Emits `aliases` (colloquial synonyms) for zero-embedding Chinese/English recall.
 * - Supports `action: 'add' | 'update'` (with `targetId`) so user corrections overwrite
 *   stale conflicting facts in place.
 */
import { redactSensitiveText } from './memory-crypto.js'
import type { MemoryArtifact } from './memory-types.js'

export interface ExistingEpisodeContext {
  title: string
  summary: string
  openLoops: string[]
  tags: string[]
  artifactNames: string[]
}

export interface ExistingFactContext {
  id: string
  category: string
  content: string
}

export interface DistilledFactAction {
  action: 'add' | 'update'
  targetId?: string
  category: 'preference' | 'project' | 'profile' | 'note'
  content: string
}

export interface DistillInput {
  sessionId?: string
  userText: string
  assistantText: string
  deviceName: string
  artifacts: MemoryArtifact[]
  note?: string
  existingEpisode?: ExistingEpisodeContext
  existingFacts?: Array<ExistingFactContext | string>
  toolActions?: string[]
  subAgentText?: string
  hasSubAgent?: boolean
}

export interface DistillOutput {
  saveEpisode: boolean
  title: string
  summary: string
  details?: string
  openLoops: string[]
  facts: DistilledFactAction[]
  tags: string[]
  aliases: string[]
}

export interface DistillLlm {
  resolveCallConfig?(
    config: { provider: string; model: string; reasoningEffort?: string },
    signal?: AbortSignal,
  ): Promise<unknown>
  stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    sessionId?: string
    messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
    system?: string
    signal?: AbortSignal
    maxTokens?: number
  }): AsyncIterable<{
    type?: string
    text?: string
    delta?: string
    block?: { type?: string; text?: string }
    reason?: { kind?: string; failure?: { message?: string; code?: string } }
  }>
}

const NOISE_TAG_SET = new Set([
  '运行环境', 'dsh', '工作目录', 'runtime', 'context', 'workspace',
  '访达', '空闲', '无任务', '对话上下文缺失', '上下文缺失', '追问',
])

const CLOSING_PHRASE_RE = /^(?:嗯[，,、\s]*)?(?:可以了|好了|行了|没问题了?|谢谢|感谢|辛苦了?)[，,、\s]*(?:先)?(?:关掉|关闭|退出|结束|收起)?(?:吧|了|啦|啊)?[。!！\s]*$|^(?:先)?(?:关掉|关闭|退出|停掉|停止|取消)(?:吧|了|啦)?[。!！\s]*$/i

const TRIVIAL_CHAT_RE = /^(?:你好|嗨|hi|hello|早上好|下午好|晚上好|晚安|早安|在吗|你是谁|今天(?:天气|几号|星期几)|明天天气|天气怎么样|几点了|讲个笑话|翻译一下|谢谢|辛苦了|再见|拜拜)[，,、。!！.?？\s]*$/i
const WORK_SIGNAL_RE = /(?:文件|文档|报告|汇报|ppt|pptx|word|docx|excel|xlsx|pdf|代码|脚本|项目|部署|修复|bug|报错|编译|构建|测试|提交|分支|备份|同步|发送|传输|生成|创建|修改|整理|总结|方案|合同|报价|周报|日报|会议|任务|待办)/i

const SYSTEM_PROMPT = [
  'You distill floating-orb turns into ULTRA-CONCISE JSON cross-device Super Memory.',
  'Language: crisp Chinese (or the user language).',
  'Work-focused gating ("saveEpisode"):',
  '- Set "saveEpisode": true for work turns: file creation/edits/backups, code/docs/slides, sub-agents, cross-device actions, concrete work decisions or openLoops.',
  '- Set "saveEpisode": false for pure small talk, greetings, weather/time/trivia lookups, one-off translations, or closing/trivial UI clicks with no durable work outcome.',
  '- IMPORTANT: Even when "saveEpisode" is false, STILL extract "facts" if the user explicitly stated personal identity, nickname, what to call the AI agent, profession/role, or reply/workflow preferences.',
  'Output budget (strict):',
  '- "saveEpisode": boolean.',
  '- "title": <= 16 Chinese chars, topic/action headline (e.g. "桌面生成古诗文 Word 文档"). NEVER a closing phrase like "嗯，可以了，先关掉吧".',
  '- "summary": 1–2 crisp factual sentences, 30–80 Chinese chars (hard cap 120 chars). State ONLY what was created/edited/sent/decided, key filenames/devices, and final outcome. NEVER repeat raw document excerpts, tool formatting instructions, assistant pleasantries, or meta-filler like "本轮无其他可记录内容".',
  '- "openLoops": max 2 concrete unfinished actions (<= 36 chars each). Never meta-complaints about missing context.',
  '- "tags": max 4 domain keywords. NEVER emit OS/runtime/meta tags (运行环境, DSH, 工作目录, runtime, context, workspace, 访达, 空闲, 无任务, 上下文缺失).',
  '- "aliases": max 4 colloquial search synonyms users might ask later (e.g. ["季度总结","年终PPT"] for "Q4汇报"). Empty [] if none.',
  '- "facts": default []! STRICT conservative explicit-only rule: emit max 2 items (<= 60 chars each) ONLY for durable facts the USER EXPLICITLY STATED about themselves (profile: name/nickname, how they address the AI, stated profession/role; preference: stated reply style/work habits; project: long-term project rules/schedules; note: explicit "remember this").',
  '  NEVER guess or infer the user\'s profession, role, or habits from a one-off task or document! (e.g., editing a contract does NOT mean the user is a lawyer.)',
  '  NEVER emit OS/machine metadata (username, Desktop/Downloads path, Finder window, device name, transient task state).',
  '  Each fact item may be {"action":"add","category":"profile|preference|project|note","content":"..."} or {"action":"update","targetId":"<id from Existing known facts>","category":"...","content":"..."} when the user explicitly corrects or updates an existing fact. Do NOT repeat unchanged facts.',
  'When "Previous session memory" is provided, perform a ROLLING MERGE: keep core earlier deliverables/conclusions, integrate new progress, drop resolved openLoops, and stay within 120 chars.',
  'Never invent backup status or file paths. Never include passwords, OTP codes, API keys or card numbers.',
  'Respond with ONLY a valid JSON object matching:',
  '{"saveEpisode":true,"title":"<=16字标题","summary":"<=80字精炼总结","openLoops":[],"facts":[],"tags":[],"aliases":[]}',
].join('\n')

function filterList(items: readonly string[], max: number, maxItemLen = 24): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const clean = raw.trim().slice(0, maxItemLen)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (NOISE_TAG_SET.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

function isClosingPhrase(text: string): boolean {
  const clean = text.trim()
  return clean !== '' && CLOSING_PHRASE_RE.test(clean)
}

function cleanUserTitle(text: string): string {
  return text
    .replace(/^(?:你?给我|请帮我|帮我|麻烦你?)/, '')
    .replace(/[。！!？?，,]+$/, '')
    .trim()
}

async function pickLightReasoningEffort(
  llm: DistillLlm,
  route: { provider: string; model: string },
  signal: AbortSignal,
): Promise<string | undefined> {
  if (typeof llm.resolveCallConfig !== 'function') return undefined
  for (const candidate of ['off', 'low'] as const) {
    try {
      await llm.resolveCallConfig({ provider: route.provider, model: route.model, reasoningEffort: candidate }, signal)
      return candidate
    } catch {
      // Model does not support this effort level; try next.
    }
  }
  return undefined
}

function stripAgentNoise(text: string): string {
  return text
    .replace(/Background Code agent session\s+[^\s]+\s+finished this task:\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Safely extract a JSON object from model output without greedy regex pitfalls.
 * Checks fenced code blocks first, then walks balanced `{...}` spans from the end.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenceMatch && fenceMatch[1]) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch { /* fall through */ }
  }
  try {
    const direct = JSON.parse(trimmed)
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>
    }
  } catch { /* fall through */ }

  const candidates: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          candidates.push(trimmed.slice(start, i + 1))
          start = -1
        }
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(candidates[i]!)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch { /* try previous candidate */ }
  }
  return undefined
}

function formatExistingFactLine(item: ExistingFactContext | string): string {
  if (typeof item === 'string') return `- ${item}`
  return `- [id:${item.id}] [${item.category}] ${item.content}`
}

export function ruleBasedDistill(input: DistillInput): DistillOutput {
  const userClean = redactSensitiveText(stripAgentNoise(input.userText))
  const noteClean = input.note ? redactSensitiveText(stripAgentNoise(input.note)) : ''
  const subClean = input.subAgentText ? redactSensitiveText(stripAgentNoise(input.subAgentText)) : ''
  const actions = (input.toolActions ?? []).map(a => redactSensitiveText(a.trim())).filter(Boolean)
  const fileNames = input.artifacts.map(a => a.fileName)
  const closingUser = isClosingPhrase(userClean)

  const hasWorkAnchor = input.artifacts.length > 0
    || actions.length > 0
    || subClean !== ''
    || noteClean !== ''
    || input.hasSubAgent === true
    || input.existingEpisode !== undefined
  const saveEpisode = hasWorkAnchor
    ? true
    : userClean !== '' && !closingUser && !TRIVIAL_CHAT_RE.test(userClean) && (WORK_SIGNAL_RE.test(userClean) || userClean.length >= 24)

  const titleCandidate = noteClean
    || (!closingUser && userClean ? cleanUserTitle(userClean) : '')
    || (fileNames.length > 0 ? `处理 ${fileNames.slice(0, 2).join('、')}` : '')
    || actions[0]
    || subClean
    || input.existingEpisode?.title
    || `${input.deviceName} 工作记录`
  const title = (input.existingEpisode && (closingUser || (!noteClean && !userClean))
    ? input.existingEpisode.title
    : titleCandidate
  ).slice(0, 24)

  const parts: string[] = []
  if (input.existingEpisode?.summary) {
    parts.push(input.existingEpisode.summary.trim().slice(0, 90))
  }
  const addPart = (text: string) => {
    const clean = text.trim()
    if (!clean) return
    if (parts.some(p => p.includes(clean))) return
    parts.push(clean)
  }

  if (noteClean !== '') addPart(noteClean.slice(0, 55))
  else if (!closingUser && userClean !== '') addPart(userClean.slice(0, 55))
  if (fileNames.length > 0) {
    const backed = input.artifacts.filter(a => a.backupStatus === 'backed_up').length
    addPart(`文件：${fileNames.slice(0, 3).join('、')}${fileNames.length > 3 ? `等${fileNames.length}个` : ''}（已备份${backed}/${input.artifacts.length}）`)
  } else if (actions.length > 0) {
    addPart(actions[0]!.slice(0, 50))
  } else if (subClean !== '' && parts.join('；').length < 100) {
    addPart(subClean.slice(0, 55))
  }

  const tags = filterList([
    ...(input.existingEpisode?.tags ?? []),
    ...fileNames.map(n => n.replace(/\.[^.]+$/, '')).filter(Boolean),
  ], 6)
  const rawSummary = parts.join('；') || title
  return {
    saveEpisode,
    title,
    summary: rawSummary.length > 140 ? `${rawSummary.slice(0, 139)}…` : rawSummary,
    openLoops: (input.existingEpisode?.openLoops ?? []).slice(0, 3),
    facts: [],
    tags,
    aliases: [],
  }
}

export async function distillMemoryTurn(
  input: DistillInput,
  llm?: DistillLlm,
  route?: { provider: string; model: string },
): Promise<DistillOutput> {
  const fallback = ruleBasedDistill(input)
  if (!llm || !route || !route.provider || !route.model) return fallback
  try {
    const signal = AbortSignal.timeout(25_000)
    const reasoningEffort = await pickLightReasoningEffort(llm, route, signal)
    const prev = input.existingEpisode
    const userPrompt = [
      `Device: ${input.deviceName}`,
      prev
        ? [
            'Previous session memory (merge into this):',
            `- title: ${redactSensitiveText(prev.title).slice(0, 60)}`,
            `- summary: ${redactSensitiveText(prev.summary).slice(0, 220)}`,
            prev.openLoops.length > 0 ? `- openLoops: ${prev.openLoops.join('; ')}` : '',
            prev.artifactNames.length > 0 ? `- knownFiles: ${prev.artifactNames.join(', ')}` : '',
          ].filter(Boolean).join('\n')
        : '',
      input.existingFacts && input.existingFacts.length > 0
        ? `Existing known facts (do NOT repeat unchanged; use action:"update" + targetId to correct):\n${input.existingFacts.slice(0, 20).map(formatExistingFactLine).join('\n')}`
        : '',
      input.note ? `User backup note: ${redactSensitiveText(input.note).slice(0, 240)}` : '',
      input.userText ? `User: ${redactSensitiveText(input.userText).slice(0, 900)}` : '',
      input.toolActions && input.toolActions.length > 0
        ? `Tool actions: ${input.toolActions.slice(0, 6).map(a => redactSensitiveText(a)).join(' | ')}`
        : '',
      input.subAgentText
        ? `Sub-agent completion: ${redactSensitiveText(stripAgentNoise(input.subAgentText)).slice(0, 500)}`
        : '',
      input.assistantText ? `Assistant: ${redactSensitiveText(input.assistantText).slice(0, 900)}` : '',
      input.artifacts.length > 0
        ? `Files: ${input.artifacts.map(a => `${a.fileName} [${a.backupStatus}]`).join('; ')}`
        : '',
    ].filter(Boolean).join('\n')

    let raw = ''
    let finishError: string | undefined
    // Omit maxTokens so reasoning-capable models (e.g. deepseek-flash) use their default budget
    // and never get cut off mid-thinking before emitting JSON text.
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      system: SYSTEM_PROMPT,
      signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
    })) {
      const kind = chunk.type
      if (kind === 'text-delta') {
        if (typeof chunk.text === 'string') raw += chunk.text
        else if (typeof chunk.delta === 'string') raw += chunk.delta
      } else if (kind === undefined || kind === 'text') {
        if (typeof chunk.delta === 'string') raw += chunk.delta
        else if (typeof chunk.text === 'string') raw += chunk.text
      } else if (kind === 'finish' && chunk.reason?.kind === 'error') {
        finishError = chunk.reason.failure?.code ?? chunk.reason.failure?.message ?? 'error'
      }
      // Explicitly ignore reasoning-delta, reasoning, tool-call-delta, block-start, usage.
    }
    if (finishError !== undefined) {
      console.warn('dsh-mesh: memory distill LLM error:', finishError)
      if (!raw.trim()) return fallback
    }

    const parsed = extractJsonObject(raw) as Record<string, unknown> | undefined
    if (!parsed) {
      console.warn('dsh-mesh: memory distill returned non-JSON text, falling back to rules')
      return fallback
    }

    const forcedSave = input.artifacts.length > 0 || Boolean(input.note) || input.hasSubAgent === true
    const saveEpisode = forcedSave ? true : (typeof parsed.saveEpisode === 'boolean' ? parsed.saveEpisode : fallback.saveEpisode)

    const rawTitle = typeof parsed.title === 'string' ? redactSensitiveText(parsed.title.trim()).slice(0, 30) : ''
    const title = rawTitle && !(input.existingEpisode && isClosingPhrase(rawTitle))
      ? rawTitle
      : fallback.title
    const rawSummary = typeof parsed.summary === 'string' ? redactSensitiveText(parsed.summary.trim()) : ''
    const summary = rawSummary !== ''
      ? (rawSummary.length > 140 ? `${rawSummary.slice(0, 139)}…` : rawSummary)
      : fallback.summary
    const openLoops = Array.isArray(parsed.openLoops)
      ? parsed.openLoops
          .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          .map(v => redactSensitiveText(v.trim()).slice(0, 60))
          .slice(0, 3)
      : []
    const facts = Array.isArray(parsed.facts)
      ? parsed.facts.flatMap((item): DistilledFactAction[] => {
          if (!item || typeof item !== 'object') return []
          const rec = item as { action?: unknown; targetId?: unknown; category?: unknown; content?: unknown }
          const content = typeof rec.content === 'string'
            ? redactSensitiveText(rec.content.trim()).slice(0, 80)
            : ''
          if (content === '') return []
          const rawCat = rec.category
          const category: DistilledFactAction['category'] =
            rawCat === 'preference' || rawCat === 'project' || rawCat === 'profile' ? rawCat : 'note'
          const rawTargetId = typeof rec.targetId === 'string' ? rec.targetId.trim() : ''
          const isUpdate = rec.action === 'update' && rawTargetId !== ''
          return [isUpdate
            ? { action: 'update', targetId: rawTargetId, category, content }
            : { action: 'add', category, content }]
        }).slice(0, 2)
      : []
    const tags = filterList([
      ...(input.existingEpisode?.tags ?? []),
      ...fallback.tags,
      ...(Array.isArray(parsed.tags) ? parsed.tags.filter((v): v is string => typeof v === 'string') : []),
    ], 6)
    const aliases = Array.isArray(parsed.aliases)
      ? filterList(parsed.aliases.filter((v): v is string => typeof v === 'string').map(v => redactSensitiveText(v)), 4, 24)
      : []
    return { saveEpisode, title, summary, openLoops, facts, tags, aliases }
  } catch (error) {
    console.warn('dsh-mesh: memory distill failed, falling back to rules:', error instanceof Error ? error.message : String(error))
    return fallback
  }
}
