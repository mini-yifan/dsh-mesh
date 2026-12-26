/**
 * Single-shot lightweight source-side memory distiller.
 *
 * Strictly separates factual backup receipts (attached deterministically by Worker code)
 * from prose summarization (produced by an optional single `llm.stream` call with a
 * deterministic rule-based fallback so memories never drop on model hiccups).
 */
import { redactSensitiveText } from './memory-crypto.js'
import type { MemoryArtifact } from './memory-types.js'

export interface DistillInput {
  userText: string
  assistantText: string
  deviceName: string
  artifacts: MemoryArtifact[]
  note?: string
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
  }): AsyncIterable<{ type?: string; text?: string; delta?: string }>
}

const SYSTEM_PROMPT = [
  'You distill one floating-orb work turn into compact JSON cross-device memory.',
  'Never invent backup status or file paths. Never include passwords, OTP codes, API keys or card numbers.',
  'Respond with ONLY a valid JSON object matching:',
  '{"title":"short title (<=30 chars)","summary":"concise Chinese or user-language summary (<=140 chars)","openLoops":["optional pending items"],"facts":[{"category":"preference|project|profile|note","content":"stable user fact if explicitly stated"}],"tags":["keyword"]}',
].join('\n')

export function ruleBasedDistill(input: DistillInput): DistillOutput {
  const userClean = redactSensitiveText(input.userText.replace(/\s+/g, ' ').trim())
  const assistantClean = redactSensitiveText(input.assistantText.replace(/\s+/g, ' ').trim())
  const noteClean = input.note ? redactSensitiveText(input.note.replace(/\s+/g, ' ').trim()) : ''
  const fileNames = input.artifacts.map(a => a.fileName)
  const titleSource = noteClean || userClean || (fileNames.length > 0 ? `备份 ${fileNames.slice(0, 2).join('、')}` : `${input.deviceName} 工作记录`)
  const title = titleSource.length > 28 ? `${titleSource.slice(0, 27)}…` : titleSource

  const parts: string[] = []
  if (noteClean !== '') parts.push(noteClean)
  else if (userClean !== '') parts.push(userClean.slice(0, 120))
  if (fileNames.length > 0) {
    const backed = input.artifacts.filter(a => a.backupStatus === 'backed_up').length
    const peek = input.artifacts.find(a => a.smartPeek)?.smartPeek
    parts.push(`涉及文件：${fileNames.slice(0, 4).join('、')}${fileNames.length > 4 ? ` 等 ${fileNames.length} 个` : ''}（已备份 ${backed}/${input.artifacts.length}）`)
    if (peek) parts.push(`主题：${peek.slice(0, 100)}`)
  }
  if (assistantClean !== '' && parts.join(' ').length < 180) {
    parts.push(`结果：${assistantClean.slice(0, 120)}`)
  }

  return {
    title,
    summary: parts.join('；').slice(0, 360) || title,
    openLoops: [],
    facts: [],
    tags: fileNames.map(n => n.replace(/\.[^.]+$/, '')).filter(Boolean).slice(0, 6),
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
    const userPrompt = [
      `Device: ${input.deviceName}`,
      input.note ? `User backup note: ${redactSensitiveText(input.note).slice(0, 400)}` : '',
      `User: ${redactSensitiveText(input.userText).slice(0, 1200)}`,
      `Assistant: ${redactSensitiveText(input.assistantText).slice(0, 1200)}`,
      input.artifacts.length > 0
        ? `Files: ${input.artifacts.map(a => `${a.fileName} [${a.backupStatus}]${a.smartPeek ? ` (${a.smartPeek.slice(0, 80)})` : ''}`).join('; ')}`
        : '',
    ].filter(Boolean).join('\n')

    let raw = ''
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system: SYSTEM_PROMPT,
      maxTokens: 320,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
    })) {
      if (typeof chunk.delta === 'string') raw += chunk.delta
      else if (typeof chunk.text === 'string') raw += chunk.text
    }
    const jsonMatch = /\{[\s\S]*\}/.exec(raw.trim())
    if (!jsonMatch) return fallback
    const parsed = JSON.parse(jsonMatch[0]) as Partial<DistillOutput>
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
      ? [...new Set([...fallback.tags, ...parsed.tags.filter((v): v is string => typeof v === 'string' && v.trim() !== '')])].slice(0, 10)
      : fallback.tags
    return { title, summary, openLoops, facts, tags }
  } catch {
    return fallback
  }
}
