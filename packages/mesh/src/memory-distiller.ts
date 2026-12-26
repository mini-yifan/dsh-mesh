/**
 * Single-shot lightweight source-side memory distiller.
 *
 * Strictly separates factual backup receipts (attached deterministically by Worker code)
 * from prose summarization (produced by an optional single `llm.stream` call with a
 * deterministic rule-based fallback so memories never drop on model hiccups).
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

export interface DistillInput {
  userText: string
  assistantText: string
  deviceName: string
  artifacts: MemoryArtifact[]
  note?: string
  existingEpisode?: ExistingEpisodeContext
  existingFacts?: string[]
  toolActions?: string[]
  subAgentText?: string
}

export interface DistillOutput {
  title: string
  summary: string
  details?: string
  openLoops: string[]
  facts: Array<{ category: 'preference' | 'project' | 'profile' | 'note'; content: string }>
  tags: string[]
}

export interface DistillLlm {
  stream(options: {
    provider: string
    model: string
    messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
    system?: string
    maxTokens?: number
  }): AsyncIterable<{ type?: string; text?: string; delta?: string; block?: { type?: string; text?: string } }>
}

const SYSTEM_PROMPT = [
  'You distill floating-orb work turns into compact JSON cross-device memory.',
  'Capture what the user actually requested, what was created/edited/sent/decided, and key deliverables in crisp Chinese (or the user language).',
  'When "Previous session memory" is provided, perform a ROLLING MERGE: preserve important earlier tasks, deliverables, and conclusions from the same session, integrate the new turn progress, remove resolved items from openLoops, and keep only genuinely pending items.',
  'Never narrate the foreground OS window or emit filler like "本轮无其他可记录内容".',
  'Never invent backup status or file paths. Never include passwords, OTP codes, API keys or card numbers.',
  'STRICT facts rule: return "facts": [] by default. Emit a fact ONLY when the user explicitly states a durable preference, workflow rule, personal constraint, or non-obvious long-term project fact NOT already listed in "Existing known facts". NEVER emit OS/machine metadata (username, Desktop/Downloads path, Finder window, device name, or transient task state).',
  'Respond with ONLY a valid JSON object matching:',
  '{"title":"short title (<=30 chars)","summary":"concise summary (<=220 chars)","openLoops":["only genuinely pending items"],"facts":[{"category":"preference|project|profile|note","content":"durable user fact"}],"tags":["keyword"]}',
].join('\n')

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

export function ruleBasedDistill(input: DistillInput): DistillOutput {
  const userClean = redactSensitiveText(stripAgentNoise(input.userText))
  const assistantClean = redactSensitiveText(stripAgentNoise(input.assistantText))
  const noteClean = input.note ? redactSensitiveText(stripAgentNoise(input.note)) : ''
  const subClean = input.subAgentText ? redactSensitiveText(stripAgentNoise(input.subAgentText)) : ''
  const actions = (input.toolActions ?? []).map(a => redactSensitiveText(a.trim())).filter(Boolean)
  const fileNames = input.artifacts.map(a => a.fileName)

  const titleSource = noteClean
    || userClean
    || (fileNames.length > 0 ? `备份 ${fileNames.slice(0, 2).join('、')}` : '')
    || actions[0]
    || subClean
    || input.existingEpisode?.title
    || `${input.deviceName} 工作记录`
  const title = titleSource.length > 28 ? `${titleSource.slice(0, 27)}…` : titleSource

  const parts: string[] = []
  if (input.existingEpisode?.summary) {
    parts.push(input.existingEpisode.summary.trim())
  }
  const addPart = (text: string) => {
    const clean = text.trim()
    if (!clean) return
    if (parts.some(p => p.includes(clean))) return
    parts.push(clean)
  }

  if (noteClean !== '') addPart(noteClean)
  else if (userClean !== '') addPart(userClean.slice(0, 120))
  if (actions.length > 0) addPart(`操作：${actions.slice(0, 3).join('；')}`)
  if (fileNames.length > 0) {
    const backed = input.artifacts.filter(a => a.backupStatus === 'backed_up').length
    const peek = input.artifacts.find(a => a.smartPeek)?.smartPeek
    addPart(`涉及文件：${fileNames.slice(0, 4).join('、')}${fileNames.length > 4 ? ` 等 ${fileNames.length} 个` : ''}（已备份 ${backed}/${input.artifacts.length}）`)
    if (peek) addPart(`主题：${peek.slice(0, 100)}`)
  }
  if (subClean !== '' && parts.join('；').length < 240) {
    addPart(`子任务完成：${subClean.slice(0, 120)}`)
  }
  if (assistantClean !== '' && parts.join('；').length < 260) {
    addPart(`结果：${assistantClean.slice(0, 120)}`)
  }

  const tags = [
    ...(input.existingEpisode?.tags ?? []),
    ...fileNames.map(n => n.replace(/\.[^.]+$/, '')).filter(Boolean),
  ]
  return {
    title: input.existingEpisode && !noteClean && !userClean ? input.existingEpisode.title : title,
    summary: parts.join('；').slice(0, 360) || title,
    openLoops: input.existingEpisode?.openLoops ?? [],
    facts: [],
    tags: [...new Set(tags)].slice(0, 10),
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
    const prev = input.existingEpisode
    const userPrompt = [
      `Device: ${input.deviceName}`,
      prev
        ? [
            'Previous session memory (merge new turn into this):',
            `- title: ${redactSensitiveText(prev.title).slice(0, 120)}`,
            `- summary: ${redactSensitiveText(prev.summary).slice(0, 500)}`,
            prev.openLoops.length > 0 ? `- openLoops: ${prev.openLoops.join('; ')}` : '',
            prev.artifactNames.length > 0 ? `- knownFiles: ${prev.artifactNames.join(', ')}` : '',
          ].filter(Boolean).join('\n')
        : '',
      input.existingFacts && input.existingFacts.length > 0
        ? `Existing known facts (do NOT repeat):\n${input.existingFacts.slice(0, 15).map(f => `- ${f}`).join('\n')}`
        : '',
      input.note ? `User backup note: ${redactSensitiveText(input.note).slice(0, 400)}` : '',
      input.userText ? `User: ${redactSensitiveText(input.userText).slice(0, 1400)}` : '',
      input.toolActions && input.toolActions.length > 0
        ? `Tool actions: ${input.toolActions.slice(0, 8).map(a => redactSensitiveText(a)).join(' | ')}`
        : '',
      input.subAgentText
        ? `Sub-agent completion: ${redactSensitiveText(stripAgentNoise(input.subAgentText)).slice(0, 800)}`
        : '',
      input.assistantText ? `Assistant: ${redactSensitiveText(input.assistantText).slice(0, 1600)}` : '',
      input.artifacts.length > 0
        ? `Files: ${input.artifacts.map(a => `${a.fileName} [${a.backupStatus}]${a.smartPeek ? ` (${a.smartPeek.slice(0, 80)})` : ''}`).join('; ')}`
        : '',
    ].filter(Boolean).join('\n')

    let raw = ''
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system: SYSTEM_PROMPT,
      maxTokens: 512,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
    })) {
      const kind = chunk.type
      if (kind === 'text-delta') {
        if (typeof chunk.text === 'string') raw += chunk.text
        else if (typeof chunk.delta === 'string') raw += chunk.delta
      } else if (kind === undefined || kind === 'text') {
        if (typeof chunk.delta === 'string') raw += chunk.delta
        else if (typeof chunk.text === 'string') raw += chunk.text
      }
      // Explicitly ignore reasoning-delta, reasoning, tool-call-delta, block-start, usage, finish.
    }

    const parsed = extractJsonObject(raw) as Partial<DistillOutput> | undefined
    if (!parsed) return fallback

    const title = typeof parsed.title === 'string' && parsed.title.trim() !== ''
      ? redactSensitiveText(parsed.title.trim()).slice(0, 60)
      : fallback.title
    const summary = typeof parsed.summary === 'string' && parsed.summary.trim() !== ''
      ? redactSensitiveText(parsed.summary.trim()).slice(0, 360)
      : fallback.summary
    const openLoops = Array.isArray(parsed.openLoops)
      ? parsed.openLoops.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => redactSensitiveText(v.trim())).slice(0, 6)
      : []
    const facts = Array.isArray(parsed.facts)
      ? parsed.facts.flatMap(item => {
          if (!item || typeof item !== 'object') return []
          const content = typeof (item as { content?: unknown }).content === 'string' ? redactSensitiveText((item as { content: string }).content.trim()) : ''
          if (content === '') return []
          const rawCat = (item as { category?: unknown }).category
          const category: DistillOutput['facts'][number]['category'] =
            rawCat === 'preference' || rawCat === 'project' || rawCat === 'profile' ? rawCat : 'note'
          return [{ category, content }]
        }).slice(0, 4)
      : []
    const tags = Array.isArray(parsed.tags)
      ? [...new Set([...fallback.tags, ...parsed.tags.filter((v): v is string => typeof v === 'string' && v.trim() !== '')])].slice(0, 12)
      : fallback.tags
    return { title, summary, openLoops, facts, tags }
  } catch {
    return fallback
  }
}
