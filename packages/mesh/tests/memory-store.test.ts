import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { redactSensitiveText } from '../src/memory-crypto.js'
import { SuperMemoryStore } from '../src/memory-store.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-super-mem-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('SuperMemoryStore', () => {
  it('merges same-session episodes, redacts secrets, and recalls via FTS5', () => {
    const store = new SuperMemoryStore(tempDir(), () => 'mac-node')
    try {
      const first = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-1',
        title: '修改 Q4 汇报 PPT',
        summary: '更新了第三页财务数据，password=SuperSecret123 sk-1234567890abcdefghijklmnop 验证码 654321',
        artifacts: [{
          originNodeId: 'mac-node',
          originDeviceName: '书房Mac',
          originPath: '/Users/me/Desktop/Q4汇报.pptx',
          fileName: 'Q4汇报.pptx',
          sha256: 'a'.repeat(64),
          bytes: 1024,
          smartPeek: 'Q4 季度业务复盘与明年规划',
          backupStatus: 'backed_up',
          backup: {
            deviceNodeId: 'win-node',
            deviceName: 'Win11云电脑',
            backupPath: 'D:/Backups/Q4汇报.pptx',
            sha256: 'a'.repeat(64),
            bytes: 1024,
            backedUpAt: Date.now(),
            mode: 'full',
            transferredBytes: 1024,
            savedBytes: 0,
          },
        }],
      })
      const second = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-1',
        title: '修改 Q4 汇报 PPT 并导出图表',
        summary: '补充了同比增长图表',
      })
      expect(second.episode.id).toBe(first.episode.id)
      expect(second.episode.artifacts).toHaveLength(1)
      expect(store.counts().episodes).toBe(1)

      expect(first.episode.summary).not.toContain('SuperSecret123')
      expect(first.episode.summary).not.toContain('sk-1234567890')
      expect(first.episode.summary).not.toContain('654321')
      expect(redactSensitiveText('卡号 6222 0202 0011 2233')).not.toContain('6222 0202')

      const recalled = store.recall('业务复盘', [
        '书房Mac (darwin, OFFLINE, peer)',
        'Win11云电脑 (win32, ONLINE, configured backup device)',
      ])
      expect(recalled.promptBlock).toContain('VERIFIED_BACKUP: Win11云电脑')
      expect(recalled.promptBlock).toContain('Q4汇报.pptx')
    } finally {
      store.close()
    }
  })

  it('uses tombstones to permanently prevent resurrection from stale offline devices', () => {
    const mac = new SuperMemoryStore(tempDir(), () => 'mac')
    const phone = new SuperMemoryStore(tempDir(), () => 'phone')
    const stalePc = new SuperMemoryStore(tempDir(), () => 'stale-pc')
    try {
      const created = mac.upsertFact({ originDeviceName: 'Mac', category: 'preference', content: '汇报喜欢用三点式结论' })
      // All devices receive the original op.
      phone.applyRemoteOps([created.op])
      stalePc.applyRemoteOps([created.op])
      expect(phone.counts().facts).toBe(1)

      // Phone forgets it -> tombstone propagates to Mac.
      const forgotten = phone.forgetItem('fact', created.fact.id)
      expect(forgotten.deleted).toBe(true)
      mac.applyRemoteOps([forgotten.op!])
      expect(mac.counts().facts).toBe(0)
      expect(phone.counts().facts).toBe(0)

      // Stale PC later reconnects and replays the old upsert op -> MUST stay deleted.
      mac.applyRemoteOps([created.op])
      phone.applyRemoteOps([created.op])
      expect(mac.counts().facts).toBe(0)
      expect(phone.counts().facts).toBe(0)

      // Stale PC receives tombstone and removes its copy too.
      stalePc.applyRemoteOps([forgotten.op!])
      expect(stalePc.counts().facts).toBe(0)
    } finally {
      mac.close()
      phone.close()
      stalePc.close()
    }
  })

  it('matches unspaced Chinese natural-language queries, deduplicates facts, and recalls core preferences', () => {
    const store = new SuperMemoryStore(tempDir(), () => 'mac-node')
    try {
      store.upsertEpisode({
        originDeviceName: 'Mac2',
        sessionId: 's-teflon',
        title: '创建特氟龙不粘锅简介',
        summary: '在桌面生成了特氟龙不粘锅简介.md，介绍了 PTFE 不粘原理和安全温度',
        tags: ['特氟龙', '不粘锅', 'markdown'],
      })
      const hits = store.search('帮我找一下昨天写的不粘锅特氟龙文档', 5)
      expect(hits.episodes).toHaveLength(1)
      expect(hits.episodes[0]!.title).toContain('特氟龙')

      // Fact deduplication: exact & near-duplicate keep a single row and prefer the richer text.
      const f1 = store.upsertFact({ originDeviceName: 'Mac2', category: 'preference', content: '以后汇报结论一律先写三点摘要' })
      const f2 = store.upsertFact({ originDeviceName: 'Mac2', category: 'preference', content: '以后汇报结论一律先写三点摘要。' })
      expect(f2.fact.id).toBe(f1.fact.id)
      expect(f2.deduplicated).toBe(true)
      expect(store.counts().facts).toBe(1)

      const f3 = store.upsertFact({ originDeviceName: 'Mac2', category: 'preference', content: '以后汇报结论一律先写三点摘要再列细节' })
      expect(f3.fact.id).toBe(f1.fact.id)
      expect(f3.deduplicated).toBe(false)
      expect(f3.fact.content).toBe('以后汇报结论一律先写三点摘要再列细节')
      expect(store.counts().facts).toBe(1)

      // Recall always surfaces core preference facts even when query shares no keywords.
      const recalled = store.recall('查询天气', ['Mac2 (darwin, ONLINE, this device)'])
      expect(recalled.promptBlock).toContain('以后汇报结论一律先写三点摘要再列细节')
      expect(recalled.promptBlock).toMatch(/\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} · Mac2\]/)
    } finally {
      store.close()
    }
  })

  it('ignores reasoning-delta braces, parses fenced JSON, and supports rolling fallback merge', async () => {
    const { distillMemoryTurn, extractJsonObject, ruleBasedDistill } = await import('../src/memory-distiller.js')
    expect(extractJsonObject('```json\n{"title":"OK","summary":"done"}\n```')).toEqual({ title: 'OK', summary: 'done' })
    expect(extractJsonObject('note {bad} then {"title":"Real","summary":"parsed"}')).toEqual({ title: 'Real', summary: 'parsed' })

    const fakeLlm = {
      async *stream() {
        yield { type: 'reasoning-delta', text: 'I should output {"title":"WRONG_REASONING","summary":"ignore me"}' }
        yield { type: 'text-delta', text: '```json\n{"title":"滚动总结标题","summary":"保留前文并加入新进展","openLoops":["待发送手机"],"facts":[],"tags":["word"]}\n```' }
      },
    }
    const res = await distillMemoryTurn({
      deviceName: 'Mac2',
      userText: '转成 Word',
      assistantText: '已完成 Word',
      artifacts: [],
      existingEpisode: {
        title: '特氟龙简介',
        summary: '已生成桌面特氟龙简介 md',
        openLoops: ['转成 Word'],
        tags: ['特氟龙'],
        artifactNames: ['特氟龙不粘锅简介.md'],
      },
    }, fakeLlm, { provider: 'mock', model: 'm1' })
    expect(res.title).toBe('滚动总结标题')
    expect(res.summary).toBe('保留前文并加入新进展')
    expect(res.facts).toEqual([])
    expect(res.tags).toContain('特氟龙')

    const fallback = ruleBasedDistill({
      deviceName: 'Mac2',
      userText: '',
      assistantText: '已完成导出',
      artifacts: [],
      subAgentText: 'Background Code agent session session-123 finished this task: 导出 Word 完成',
      existingEpisode: {
        title: '特氟龙简介',
        summary: '已生成桌面特氟龙简介 md',
        openLoops: [],
        tags: ['特氟龙'],
        artifactNames: [],
      },
    })
    expect(fallback.title).toBe('特氟龙简介')
    expect(fallback.summary).toContain('已生成桌面特氟龙简介 md')
    expect(fallback.summary).toContain('导出 Word 完成')
    expect(fallback.summary).not.toContain('Background Code agent session')
  })

  it('strips noise tags, omits maxTokens, probes light reasoningEffort, and keeps fallback concise', async () => {
    const store = new SuperMemoryStore(tempDir(), () => 'mac2')
    try {
      const saved = store.upsertEpisode({
        originDeviceName: 'Mac2',
        sessionId: 's-noise',
        title: '打开李白古诗文档',
        summary: '按要求在手机端查看李白古诗文档',
        tags: ['运行环境', 'DSH', '工作目录', 'runtime', 'context', 'workspace', '访达', '空闲', '李白古诗', '手机'],
      })
      expect(saved.episode.tags).toEqual(['李白古诗', '手机'])
    } finally {
      store.close()
    }

    const { distillMemoryTurn, ruleBasedDistill } = await import('../src/memory-distiller.js')
    const seenOptions: Array<Record<string, unknown>> = []
    const probedEfforts: string[] = []
    const reasoningLlm = {
      async resolveCallConfig(cfg: { reasoningEffort?: string }) {
        if (cfg.reasoningEffort) probedEfforts.push(cfg.reasoningEffort)
        if (cfg.reasoningEffort === 'off') throw new Error('unsupported')
        return cfg
      },
      async *stream(options: Record<string, unknown>) {
        seenOptions.push(options)
        yield { type: 'text-delta', text: '{"title":"生成古诗 Word 文档","summary":"在桌面生成《送东阳马生序节选.docx》并完成备份。","openLoops":[],"facts":[],"tags":["运行环境","DSH","古诗文","Word"]}' }
      },
    }
    const res = await distillMemoryTurn({
      sessionId: 'sess-opt',
      deviceName: 'Mac2',
      userText: '在桌面写送东阳马生序节选 Word',
      assistantText: '已完成',
      artifacts: [],
    }, reasoningLlm, { provider: 'deepseek-account', model: 'deepseek-flash' })
    expect(probedEfforts).toEqual(['off', 'low'])
    expect(seenOptions).toHaveLength(1)
    expect(seenOptions[0]!.maxTokens).toBeUndefined()
    expect(seenOptions[0]!.reasoningEffort).toBe('low')
    expect(seenOptions[0]!.sessionId).toBe('sess-opt')
    expect(seenOptions[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(res.tags).toEqual(['古诗文', 'Word'])

    // Fallback with huge smartPeek prose MUST stay <= 140 chars and NOT copy raw document text.
    const longPeek = '送东阳马生序（节选）宋濂 余幼时即嗜学。'.repeat(12)
    const concise = ruleBasedDistill({
      deviceName: 'Mac2',
      userText: '嗯，可以了，先关掉吧。',
      assistantText: '好的，文档已关闭。',
      existingEpisode: {
        title: '生成送东阳马生序 Word',
        summary: '已在桌面生成《送东阳马生序节选.docx》',
        openLoops: [],
        tags: ['古诗文'],
        artifactNames: ['送东阳马生序节选.docx'],
      },
      artifacts: [{
        originNodeId: 'mac2',
        originDeviceName: 'Mac2',
        originPath: '/Users/me/Desktop/送东阳马生序节选.docx',
        fileName: '送东阳马生序节选.docx',
        sha256: 'a'.repeat(64),
        bytes: 4096,
        smartPeek: longPeek,
        backupStatus: 'backed_up',
      }],
    })
    expect(concise.title).toBe('生成送东阳马生序 Word')
    expect(concise.summary.length).toBeLessThanOrEqual(140)
    expect(concise.summary).not.toContain('余幼时即嗜学')
  })
})
