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

  it('migrates pre-v2 SQLite databases, maintains artifact_index, and supports trigram + 2-char CJK + alias recall', () => {
    const dir = tempDir()
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')
    const rawDb = new DatabaseSync(join(dir, 'super-memory.sqlite'))
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        origin_node_id TEXT NOT NULL,
        origin_device_name TEXT NOT NULL,
        session_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT,
        open_loops_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        search_text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE facts (
        id TEXT PRIMARY KEY,
        origin_node_id TEXT NOT NULL,
        origin_device_name TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        search_text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE oplog (
        origin_node_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        op_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        payload_json TEXT,
        PRIMARY KEY (origin_node_id, seq)
      );
      CREATE TABLE tombstones (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
        deleted_by TEXT NOT NULL,
        PRIMARY KEY (kind, target_id)
      );
    `)
    const oldArt = JSON.stringify([{
      originNodeId: 'mac-old',
      originDeviceName: '书房Mac',
      originPath: '/Users/me/legacy-plan.docx',
      fileName: 'legacy-plan.docx',
      sha256: 'c'.repeat(64),
      bytes: 2048,
      backupStatus: 'backed_up',
      backup: {
        deviceNodeId: 'win11',
        deviceName: 'Win11云电脑',
        backupPath: 'D:/Backups/legacy-plan.docx',
        sha256: 'c'.repeat(64),
        bytes: 2048,
        backedUpAt: 1000,
        mode: 'full',
        transferredBytes: 2048,
        savedBytes: 0,
      },
    }])
    rawDb.prepare(`
      INSERT INTO episodes (id, origin_node_id, origin_device_name, session_id, title, summary, artifacts_json, tags_json, search_text, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('ep-legacy-1', 'mac-old', '书房Mac', 'sess-old', '旧版规划文档', '整理了旧版商业计划书内容', oldArt, '["规划"]', '旧版规划文档 整理了旧版商业计划书内容 legacy-plan.docx 规划', 1000, 1000, 1)
    rawDb.close()

    const store = new SuperMemoryStore(dir, () => 'mac-node')
    try {
      // Backfilled artifact_index finds migrated file immediately.
      const artHits = store.searchArtifacts('legacy-plan', 5)
      expect(artHits).toHaveLength(1)
      expect(artHits[0]!.latestEpisodeId).toBe('ep-legacy-1')

      // Trigram finds >200-row-old Chinese substring (>=3 chars).
      for (let i = 0; i < 210; i += 1) {
        store.upsertEpisode({
          originDeviceName: 'Mac2',
          sessionId: `sess-filler-${i}`,
          title: `无关填充任务 ${i}`,
          summary: `执行常规检查批次 ${i}`,
          now: 2000 + i,
        })
      }
      const deepHit = store.search('商业计划书', 5)
      expect(deepHit.episodes.some(e => e.id === 'ep-legacy-1')).toBe(true)

      // 2-char Chinese word match + synonym alias recall.
      const reportEp = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-q4',
        title: '修改 Q4 汇报',
        summary: '更新了第四季度周报与预算表',
        aliases: ['季度总结', '年终PPT'],
        artifacts: [{
          originNodeId: 'mac-old',
          originDeviceName: '书房Mac',
          originPath: '/Users/me/legacy-plan.docx',
          fileName: 'legacy-plan.docx',
          sha256: 'd'.repeat(64),
          bytes: 4096,
          backupStatus: 'skipped',
        }],
        now: 9000,
      })
      // artifact_index updated to newer episode for same path.
      expect(store.searchArtifacts('legacy-plan', 1)[0]!.latestEpisodeId).toBe(reportEp.episode.id)
      // Deleting the newer episode backfills artifact_index to the earlier remaining episode!
      store.forgetItem('episode', reportEp.episode.id)
      expect(store.searchArtifacts('legacy-plan', 1)[0]!.latestEpisodeId).toBe('ep-legacy-1')

      const q4Again = store.upsertEpisode({
        originDeviceName: '书房Mac',
        sessionId: 'sess-q4-2',
        title: 'Q4 汇报终稿',
        summary: '完成了年度周报数据核对',
        aliases: ['季度总结', '年终PPT'],
        now: 10000,
      })
      expect(store.search('季度总结', 5).episodes[0]!.id).toBe(q4Again.episode.id)
      expect(store.search('周报', 5).episodes.some(e => e.id === q4Again.episode.id)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('supports 4-tier L0a stability/brace safety, L0b all-device radar, L1 gating/dedup, and L2 compact+get', () => {
    const store = new SuperMemoryStore(tempDir(), () => 'mac-node')
    try {
      store.upsertFact({ originDeviceName: 'Mac', category: 'profile', content: '用户叫老高，称呼你为小奥，使用 {{template}} 语法', now: 1000 })
      store.upsertFact({ originDeviceName: 'Mac', category: 'preference', content: '回复简洁直接，先给结论', now: 1100 })
      const projFact = store.upsertFact({ originDeviceName: 'Mac', category: 'project', content: '星辰项目接口域名为 api.star.example', now: 1200 })

      // L0a is stable, includes profile & preference (NOT project), and escapes double braces.
      const core1 = store.renderCoreSection()
      expect(core1).toContain('[profile]')
      expect(core1).toContain('[preference]')
      expect(core1).toContain('{ {template} }')
      expect(core1).not.toContain('{{template}}')
      expect(core1).not.toContain('星辰项目')
      expect(core1).toContain('VERIFIED_BACKUP')
      const core2 = store.renderCoreSection()
      expect(core2).toBe(core1)

      const epLocal = store.upsertEpisode({
        id: '11223344-aaaa-bbbb-cccc-000000000001',
        originNodeId: 'mac-node',
        originDeviceName: '书房Mac',
        sessionId: 'sess-prev-local',
        title: '整理预算方案',
        summary: '在本地完成了预算拆分表格',
        artifacts: [{
          originNodeId: 'mac-node',
          originDeviceName: '书房Mac',
          originPath: '/Users/me/Desktop/budget.xlsx',
          fileName: 'budget.xlsx',
          sha256: 'e'.repeat(64),
          bytes: 8192,
          smartPeek: '2027 部门预算明细与审批节点',
          backupStatus: 'backed_up',
          backup: {
            deviceNodeId: 'win11',
            deviceName: 'Win11云电脑',
            backupPath: 'D:/Backups/budget.xlsx',
            sha256: 'e'.repeat(64),
            bytes: 8192,
            backedUpAt: 3000,
            mode: 'full',
            transferredBytes: 8192,
            savedBytes: 0,
          },
        }],
        now: 3000,
      })
      const epCur = store.upsertEpisode({
        id: '99887766-aaaa-bbbb-cccc-000000000002',
        originNodeId: 'mac-node',
        originDeviceName: '书房Mac',
        sessionId: 'sess-current',
        title: '当前正在进行的会话',
        summary: '不应该出现在自己的工作雷达里',
        now: 5000,
      })

      // L0b (1A): includes earlier local session, excludes ONLY current sessionId, omits full paths/sha256.
      const radar = store.renderWorkRadar(['书房Mac(ONLINE, self)', 'Win11云电脑(ONLINE, backup)'], {
        excludeSessionId: 'sess-current',
      })
      expect(radar).toContain('ep:11223344')
      expect(radar).toContain('整理预算方案')
      expect(radar).toContain('备份✓Win11云电脑')
      expect(radar).not.toContain('ep:99887766')
      expect(radar).not.toContain('/Users/me/Desktop/budget.xlsx')
      expect(radar).not.toContain('eeeeeeee')

      // L1: ordinary unrelated turn triggers 0 chars.
      const quiet = store.recallForTurn('今天心情不错，讲个笑话吧', { excludeSessionId: 'sess-current' })
      expect(quiet.triggered).toBe(false)
      expect(quiet.promptBlock).toBe('')

      // L1: explicit cue hits budget episode and attaches VERIFIED_BACKUP.
      const recalled = store.recallForTurn('把刚才电脑上的预算方案发我', {
        excludeSessionId: 'sess-current',
        deviceNames: ['Win11云电脑'],
      })
      expect(recalled.triggered).toBe(true)
      expect(recalled.promptBlock).toContain('VERIFIED_BACKUP: Win11云电脑:D:/Backups/budget.xlsx')
      expect(recalled.injectedKeys).toContainEqual({ key: `episode:${epLocal.episode.id}`, revision: epLocal.episode.revision })

      // L1 session revision dedup: same revision not re-injected.
      const injectedMap = new Map(recalled.injectedKeys.map(k => [k.key, k.revision]))
      const deduped = store.recallForTurn('把刚才电脑上的预算方案发我', {
        excludeSessionId: 'sess-current',
        alreadyInjected: injectedMap,
      })
      expect(deduped.triggered).toBe(false)

      // L1 high-confidence project fact recall (without explicit cue words).
      const projRecall = store.recallForTurn('查一下星辰项目接口域名', { excludeSessionId: 'sess-current' })
      expect(projRecall.triggered).toBe(true)
      expect(projRecall.promptBlock).toContain(projFact.fact.content)

      // L2 searchCompact omits heavy fields; getItems supports short `ep:` prefix!
      const compact = store.searchCompact('预算方案')
      expect(compact.episodes).toHaveLength(1)
      expect(compact.episodes[0]!.files[0]).toEqual({ name: 'budget.xlsx', backedUp: true, backupDevice: 'Win11云电脑' })
      expect(JSON.stringify(compact)).not.toContain('/Users/me/Desktop/budget.xlsx')
      expect(JSON.stringify(compact)).not.toContain('eeeeeeee')

      const fetched = store.getItems(['ep:11223344', epCur.episode.id])
      expect(fetched).toHaveLength(2)
      expect(fetched[0]!.kind === 'episode' && fetched[0]!.artifacts[0]!.smartPeek).toContain('2027 部门预算明细')
    } finally {
      store.close()
    }
  })

  it('supports saveEpisode:false gating while extracting explicit facts and fact update actions', async () => {
    const { distillMemoryTurn, ruleBasedDistill } = await import('../src/memory-distiller.js')
    expect(ruleBasedDistill({
      deviceName: 'Phone',
      userText: '今天天气怎么样',
      assistantText: '今天晴天',
      artifacts: [],
    }).saveEpisode).toBe(false)

    const fakeLlm = {
      async *stream() {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            saveEpisode: false,
            title: '闲聊称呼更新',
            summary: '',
            openLoops: [],
            facts: [
              { action: 'update', targetId: 'f-name', category: 'profile', content: '用户叫老高，称呼你为小奥' },
              { action: 'add', category: 'preference', content: '习惯用 Markdown 写方案' },
            ],
            tags: [],
            aliases: [],
          }),
        }
      },
    }
    const res = await distillMemoryTurn({
      deviceName: 'Phone',
      userText: '对了以后别叫我高先生了叫我老高就行，我平时习惯用 Markdown 写方案',
      assistantText: '好的老高',
      artifacts: [],
      existingFacts: [{ id: 'f-name', category: 'profile', content: '用户叫高先生' }],
    }, fakeLlm, { provider: 'mock', model: 'm1' })
    expect(res.saveEpisode).toBe(false)
    expect(res.facts).toEqual([
      { action: 'update', targetId: 'f-name', category: 'profile', content: '用户叫老高，称呼你为小奥' },
      { action: 'add', category: 'preference', content: '习惯用 Markdown 写方案' },
    ])
  })
})
