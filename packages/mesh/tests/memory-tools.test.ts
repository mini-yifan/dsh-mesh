import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/memory-tools.js'
import { SuperMemoryManager } from '../src/super-memory-manager.js'
import { defaultBackupPrefs, defaultMemoryPrefs } from '../src/memory-types.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mem-tools-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('memory-tools preset plugin (v2 4-tier architecture)', () => {
  it('wires L0a section, L0b context radar, L1 agent/pre-step recall with dedup, and L2 compact search/get/update', async () => {
    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone',
      selfDeviceName: () => '随身手机',
      nodes: () => [
        { nodeId: 'phone', name: '随身手机', platform: 'android', online: true, hostDeviceId: 'phone', self: true },
        { nodeId: 'mac', name: '书房Mac', platform: 'darwin', online: false, hostDeviceId: 'mac' },
        { nodeId: 'win11', name: 'Win11云电脑', platform: 'win32', online: true, hostDeviceId: 'win11' },
      ],
      memoryPrefs: () => prefs,
      backupPrefs: () => ({ ...defaultBackupPrefs(), enabled: true, targetNodeId: 'win11' }),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    const savedProfile = manager.store.upsertFact({
      originNodeId: 'phone',
      originDeviceName: '随身手机',
      category: 'profile',
      content: '用户叫老高，称呼你为小奥',
    })
    const ep = manager.store.upsertEpisode({
      originNodeId: 'mac',
      originDeviceName: '书房Mac',
      sessionId: 'sess-mac-1',
      title: '编辑汇报文档',
      summary: '修改了市场分析部分',
      artifacts: [{
        originNodeId: 'mac',
        originDeviceName: '书房Mac',
        originPath: '/Users/me/report.docx',
        fileName: 'report.docx',
        sha256: 'b'.repeat(64),
        bytes: 4096,
        smartPeek: '市场份额增长 18%',
        backupStatus: 'backed_up',
        backup: {
          deviceNodeId: 'win11',
          deviceName: 'Win11云电脑',
          backupPath: 'D:/Backups/report.docx',
          sha256: 'b'.repeat(64),
          bytes: 4096,
          backedUpAt: Date.now(),
          mode: 'full',
          transferredBytes: 4096,
          savedBytes: 0,
        },
      }],
    })

    const sections: Array<{ name: string; interpolate?: boolean; text: (ctx: unknown) => string }> = []
    const contexts: Array<{ name: string; interpolate?: boolean; text: (ctx: unknown) => string }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const tools = new Map<string, { name: string; execute: (args: Record<string, unknown>, exec: unknown) => Promise<string> }>()

    const fakeMesh = {
      superMemory: manager,
      memoryPrefs: () => prefs,
    }
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return fakeMesh
        if (name === 'systemPrompt') {
          return {
            section: (s: { name: string; interpolate?: boolean; text: (ctx: unknown) => string }) => sections.push(s),
            context: (c: { name: string; interpolate?: boolean; text: (ctx: unknown) => string }) => contexts.push(c),
          }
        }
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: {
        register: (tool: { name: string; execute: (args: Record<string, unknown>, exec: unknown) => Promise<string> }) => {
          tools.set(tool.name, tool)
        },
      },
    }

    try {
      apply(fakeCtx as never)
      expect([...tools.keys()]).toEqual(['backup_files', 'memory_note', 'memory_search', 'memory_get'])
      expect(sections).toHaveLength(1)
      expect(sections[0]!.interpolate).toBe(false)
      expect(contexts).toHaveLength(1)
      expect(contexts[0]!.interpolate).toBe(false)

      // L0a: static routing rule + core profile facts only (no volatile episode paths).
      const corePrompt = sections[0]!.text({ agent: { id: 'sess-a' } })
      expect(corePrompt).toContain('用户叫老高')
      expect(corePrompt).toContain('VERIFIED_BACKUP')
      expect(corePrompt).not.toContain('report.docx')

      // L0b: compact 1-line device status + recent headline (no full paths/sha256).
      const radar = contexts[0]!.text({ agent: { id: 'sess-a' } })
      expect(radar).toContain('Paired devices:')
      expect(radar).toContain('编辑汇报文档')
      expect(radar).toContain('备份✓Win11云电脑')
      expect(radar).not.toContain('/Users/me/report.docx')
      expect(radar).not.toContain('bbbbbbbb')

      // L1 agent/pre-step: ordinary turn adds nothing; explicit recall turn appends frozen recall message ONCE.
      const preStep = listeners.get('agent/pre-step')![0] as (payload: unknown, next: () => Promise<unknown>) => Promise<{ kind: string; messages: Array<{ content: Array<{ text: string }>; source: { kind: string; form?: string } }> }>
      const quietMsg = { source: { kind: 'user' }, content: [{ type: 'text', text: '今天天气不错' }] }
      const quietRes = await preStep(
        { agent: { id: 'sess-a', session: { id: 'sess-a', header: { delegationDepth: 0 } } }, messages: [quietMsg] },
        async () => ({ kind: 'enter', messages: [quietMsg] }),
      )
      expect(quietRes.messages).toHaveLength(1)

      const recallMsg = { source: { kind: 'user' }, content: [{ type: 'text', text: '把刚才电脑上的汇报文档发我' }] }
      const recalledRes = await preStep(
        { agent: { id: 'sess-a', session: { id: 'sess-a', header: { delegationDepth: 0 } } }, messages: [recallMsg] },
        async () => ({ kind: 'enter', messages: [recallMsg] }),
      )
      expect(recalledRes.messages).toHaveLength(2)
      expect(recalledRes.messages[1]!.source).toEqual({ kind: 'super-memory', form: 'recall' })
      expect(recalledRes.messages[1]!.content[0]!.text).toContain('VERIFIED_BACKUP: Win11云电脑:D:/Backups/report.docx')
      expect(Object.isFrozen(recalledRes.messages[1])).toBe(true)

      // Second identical prompt in the same session MUST be deduped (not re-injected).
      const recalledAgain = await preStep(
        { agent: { id: 'sess-a', session: { id: 'sess-a', header: { delegationDepth: 0 } } }, messages: [recallMsg] },
        async () => ({ kind: 'enter', messages: [recallMsg] }),
      )
      expect(recalledAgain.messages).toHaveLength(1)

      // L2 tools: compact search -> memory_get drill-down -> memory_note update.
      const searchOut = JSON.parse(await tools.get('memory_search')!.execute({ query: '汇报文档' }, {}))
      expect(searchOut.episodes).toHaveLength(1)
      expect(searchOut.hint).toContain('memory_get')
      expect(JSON.stringify(searchOut)).not.toContain('/Users/me/report.docx')

      const getOut = JSON.parse(await tools.get('memory_get')!.execute({ ids: [`ep:${ep.episode.id.slice(0, 8)}`] }, {}))
      expect(getOut.items).toHaveLength(1)
      expect(getOut.items[0].artifacts[0].smartPeek).toBe('市场份额增长 18%')

      const updateOut = JSON.parse(await tools.get('memory_note')!.execute({
        action: 'update',
        id: savedProfile.fact.id,
        category: 'profile',
        content: '用户叫高一凡，称呼你为小奥，从事 AI 产品架构',
      }, {}))
      expect(updateOut.updated).toBe(true)
      expect(sections[0]!.text({ agent: { id: 'sess-a' } })).toContain('用户叫高一凡')

      // Turn on incognito -> L0a, L0b, L1 empty and turn/end does not record.
      manager.setSessionIncognito(true, 'sess-incog')
      expect(sections[0]!.text({ agent: { id: 'sess-incog' } })).toBe('')
      expect(contexts[0]!.text({ agent: { id: 'sess-incog' } })).toBe('')
      const incogRes = await preStep(
        { agent: { id: 'sess-incog', session: { id: 'sess-incog', header: { delegationDepth: 0 } } }, messages: [recallMsg] },
        async () => ({ kind: 'enter', messages: [recallMsg] }),
      )
      expect(incogRes.messages).toHaveLength(1)

      const beforeCount = manager.store.counts().episodes
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ id: 'sess-incog' }, { type: 'user/message', data: { text: '秘密测试' } })
        fn({ id: 'sess-incog' }, { type: 'turn/end', data: {} })
      }
      await new Promise(r => setTimeout(r, 30))
      expect(manager.store.counts().episodes).toBe(beforeCount)
    } finally {
      manager.close()
    }
  })

  it('ignores super-memory recall messages in session/event capture and persists facts even when saveEpisode is false', async () => {
    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone-2',
      selfDeviceName: () => '随身手机',
      nodes: () => [{ nodeId: 'phone-2', name: '随身手机', platform: 'android', online: true, hostDeviceId: 'phone-2', self: true }],
      memoryPrefs: () => prefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    const initialFact = manager.store.upsertFact({
      originDeviceName: '随身手机',
      category: 'profile',
      content: '用户叫老高',
    })

    const fakeLlm = {
      async *stream() {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            saveEpisode: false,
            title: '称呼修改',
            summary: '',
            openLoops: [],
            facts: [{ action: 'update', targetId: initialFact.fact.id, category: 'profile', content: '用户叫阿凡，称呼你为小奥' }],
            tags: [],
            aliases: [],
          }),
        }
      },
    }

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return { superMemory: manager, memoryPrefs: () => prefs }
        if (name === 'llm') return fakeLlm
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'm1' }) }
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: { register: () => {} },
    }
    const emit = (session: unknown, ev: unknown) => {
      for (const fn of listeners.get('session/event') ?? []) fn(session, ev)
    }

    try {
      apply(fakeCtx as never)
      const sess = { id: 'sess-chat', header: { delegationDepth: 0 } }
      // L1 recall message emitted as session/event MUST be ignored (no re-distillation).
      emit(sess, { type: 'user/message', data: { source: { kind: 'super-memory', form: 'recall' }, content: [{ type: 'text', text: 'Recalled cross-device context for this turn: old stuff' }] } })
      emit(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 30))
      expect(manager.store.counts().episodes).toBe(0)

      // Flush 3 chat turns -> saveEpisode: false skips episode, STILL updates the profile fact in place!
      for (const text of ['以后别叫我老高了，叫我阿凡吧', '你叫小奥记住哈', '平时聊天轻松一点']) {
        emit(sess, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
        emit(sess, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的。' }] } } })
        emit(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      await new Promise(r => setTimeout(r, 120))
      expect(manager.store.counts().episodes).toBe(0)
      expect(manager.store.counts().facts).toBe(1)
      expect(manager.store.getFact(initialFact.fact.id)?.content).toBe('用户叫阿凡，称呼你为小奥')
    } finally {
      manager.close()
    }
  })

  it('captures DSH v4 events accurately, filters noise/child sessions, and performs rolling multi-turn merge', async () => {
    const stateDir = tempDir()
    const docDir = mkdtempSync(join(process.cwd(), '.mem-test-doc-'))
    dirs.push(docDir)
    const createdDoc = join(docDir, 'teflon.md')
    writeFileSync(createdDoc, '# 特氟龙简介\nPTFE 表面能极低。')
    const tempChunk = '/tmp/dsh-orb-send/dsh-orb-0.3.4.tgz.part00'

    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir,
      selfNodeId: () => 'mac2',
      selfDeviceName: () => 'Mac2',
      nodes: () => [{ nodeId: 'mac2', name: 'Mac2', platform: 'darwin', online: true, hostDeviceId: 'mac2', self: true }],
      memoryPrefs: () => prefs,
      backupPrefs: () => ({ ...defaultBackupPrefs(), enabled: false }),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    const capturedPrompts: string[] = []
    const fakeLlm = {
      async *stream(options: { messages: readonly { content: readonly { text: string }[] }[] }) {
        const prompt = options.messages[0]?.content[0]?.text ?? ''
        capturedPrompts.push(prompt)
        yield { type: 'reasoning-delta', text: 'fake thinking {"title":"BAD"}' }
        if (capturedPrompts.length === 1) {
          yield { type: 'text-delta', text: '{"saveEpisode":true,"title":"撰写特氟龙文档","summary":"创建了 teflon.md 介绍 PTFE","openLoops":["转为 Word"],"facts":[],"tags":["特氟龙"],"aliases":["PTFE文档"]}' }
        } else {
          yield { type: 'text-delta', text: '{"saveEpisode":true,"title":"特氟龙文档与 Word 转换","summary":"创建了 teflon.md 并已转为 Word 交付","openLoops":[],"facts":[],"tags":["Word"],"aliases":[]}' }
        }
      },
    }

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: unknown) => Promise<string> }>()
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return { superMemory: manager, memoryPrefs: () => prefs }
        if (name === 'llm') return fakeLlm
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'm1' }) }
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: {
        register: (tool: { name: string; execute: (args: Record<string, unknown>, exec: unknown) => Promise<string> }) => {
          tools.set(tool.name, tool)
        },
      },
    }

    const emit = (session: unknown, ev: unknown) => {
      for (const fn of listeners.get('session/event') ?? []) fn(session, ev)
    }

    try {
      apply(fakeCtx as never)
      const mainSession = { id: 'sess-v4', header: { delegationDepth: 0 } }
      const childSession = { id: 'sess-child', header: { delegationDepth: 1 } }

      emit(childSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '子代理内部任务' }] } })
      emit(childSession, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ path: createdDoc }) } })
      emit(childSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

      emit(mainSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '写一个特氟龙简介文档' }] } })
      emit(mainSession, { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }] } })
      emit(mainSession, { type: 'user/message', data: { source: { kind: 'computer-use', summary: 'Frontmost window attached' }, content: [{ type: 'text', text: 'Current frontmost window. <frontmost_app>访达</frontmost_app>' }] } })
      emit(mainSession, {
        type: 'tool/call',
        data: { name: 'bash', arguments: JSON.stringify({ command: `cat > "${createdDoc}" <<'EOF'\nhi\nEOF\ncp "${tempChunk}" /tmp/x` }) },
      })
      emit(mainSession, {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'SECRET_REASONING_SHOULD_NOT_LEAK' },
              { type: 'text', text: `已创建 [teflon.md](${createdDoc})，介绍不粘原理。` },
            ],
          },
        },
      })
      emit(mainSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

      await new Promise(r => setTimeout(r, 80))
      expect(capturedPrompts).toHaveLength(1)
      expect(capturedPrompts[0]).toContain('写一个特氟龙简介文档')
      expect(capturedPrompts[0]).not.toContain('frontmost_app')
      expect(capturedPrompts[0]).not.toContain('system-reminder')
      expect(capturedPrompts[0]).toContain('已创建 [teflon.md]')
      expect(capturedPrompts[0]).not.toContain('SECRET_REASONING_SHOULD_NOT_LEAK')
      expect(capturedPrompts[0]).toContain('teflon.md [skipped]')
      expect(capturedPrompts[0]).not.toContain('part00')

      expect(manager.store.counts().episodes).toBe(1)

      emit(mainSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '停止' }] } })
      emit(mainSession, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
      await new Promise(r => setTimeout(r, 40))
      expect(capturedPrompts).toHaveLength(1)

      emit(mainSession, {
        type: 'user/message',
        data: {
          source: { kind: 'computer-use', summary: 'Code agent session-99 finished' },
          content: [{ type: 'text', text: 'Background Code agent session session-99 finished this task: 转为 Word 完成' }],
        },
      })
      emit(mainSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 80))

      expect(capturedPrompts).toHaveLength(2)
      expect(capturedPrompts[1]).toContain('Previous session memory')
      expect(capturedPrompts[1]).toContain('创建了 teflon.md 介绍 PTFE')
      expect(capturedPrompts[1]).toContain('Sub-agent completion:')
      expect(manager.store.counts().episodes).toBe(1)
      const ep = manager.store.getLatestSessionEpisode('sess-v4')
      expect(ep?.title).toBe('特氟龙文档与 Word 转换')
      expect(ep?.tags).toContain('特氟龙')
      expect(ep?.tags).toContain('Word')
      expect(ep?.aliases).toContain('PTFE文档')

      const bkTool = tools.get('backup_files')!
      await bkTool.execute({ paths: [createdDoc], note: '手动备份 teflon.md' }, { agent: { id: 'orb-agent', session: mainSession } })
      expect(manager.store.counts().episodes).toBe(1)

      const beforeClosing = manager.store.getLatestSessionEpisode('sess-v4')
      const promptsBeforeClosing = capturedPrompts.length
      emit(mainSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '嗯，可以了，先关掉吧。' }] } })
      emit(mainSession, { type: 'tool/call', data: { name: 'hotkey', arguments: JSON.stringify({ keys: ['cmd', 'w'] }) } })
      emit(mainSession, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '文档已关闭。' }] } } })
      emit(mainSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 50))
      expect(capturedPrompts.length).toBe(promptsBeforeClosing)
      expect(manager.store.getLatestSessionEpisode('sess-v4')?.title).toBe(beforeClosing?.title)
      expect(manager.store.getLatestSessionEpisode('sess-v4')?.summary).toBe(beforeClosing?.summary)
    } finally {
      manager.close()
    }
  })

  it('ignores Android Current runtime context messages and falls back to lastModelRoute from assistant/message', async () => {
    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'phone-1',
      selfDeviceName: () => '主力手机22',
      nodes: () => [{ nodeId: 'phone-1', name: '主力手机22', platform: 'android', online: true, hostDeviceId: 'phone-1', self: true }],
      memoryPrefs: () => prefs,
      backupPrefs: () => ({ ...defaultBackupPrefs(), enabled: false }),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    const usedRoutes: Array<{ provider: string; model: string }> = []
    const fakeLlm = {
      async *stream(options: { provider: string; model: string }) {
        usedRoutes.push({ provider: options.provider, model: options.model })
        yield { type: 'text-delta', text: '{"saveEpisode":true,"title":"查看手机文档","summary":"用户在手机端打开并查看李白古诗文档。","openLoops":[],"facts":[],"tags":["古诗文"],"aliases":[]}' }
      },
    }

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return { superMemory: manager, memoryPrefs: () => prefs }
        if (name === 'llm') return fakeLlm
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: { register: () => {} },
    }
    const emit = (session: unknown, ev: unknown) => {
      for (const fn of listeners.get('session/event') ?? []) fn(session, ev)
    }

    try {
      apply(fakeCtx as never)
      const phoneSess = { id: 'phone-sess-1', header: { delegationDepth: 0 } }

      emit(phoneSess, {
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots. Current working directory: "/root/workspace".' }],
        },
      })
      emit(phoneSess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 40))
      expect(manager.store.counts().episodes).toBe(0)
      expect(usedRoutes).toHaveLength(0)

      emit(phoneSess, {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把电脑上的李白古诗发到手机并打开' }] },
      })
      emit(phoneSess, {
        type: 'tool/call',
        data: { name: 'remote_fs_copy', arguments: JSON.stringify({ from_device: 'Mac2', from_path: '/Users/x/Desktop/libai.docx', to_device: 'local', to_path: '/sdcard/Download/libai.docx' }) },
      })
      emit(phoneSess, {
        type: 'assistant/message',
        data: {
          message: {
            source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
            content: [{ type: 'text', text: '已将文档传到手机下载目录并打开。' }],
          },
        },
      })
      emit(phoneSess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 80))

      emit(phoneSess, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '顺便记一下我习惯在手机上看文档' }] } })
      emit(phoneSess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      emit(phoneSess, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我确认一下保存位置是不是 Download 目录' }] } })
      emit(phoneSess, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(r => setTimeout(r, 100))

      expect(usedRoutes.length).toBeGreaterThanOrEqual(1)
      expect(usedRoutes[0]).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash' })
      expect(manager.store.counts().episodes).toBe(1)
      expect(manager.store.getLatestSessionEpisode('phone-sess-1')?.summary).toContain('李白古诗')
    } finally {
      manager.close()
    }
  })

  it('stays dormant when interconnect is unpaired and stays usable after resetForUnpair()', async () => {
    let paired = false
    const prefs = defaultMemoryPrefs()
    const manager = new SuperMemoryManager({
      stateDir: tempDir(),
      selfNodeId: () => 'mac2',
      selfDeviceName: () => 'Mac2',
      nodes: () => [{ nodeId: 'mac2', name: 'Mac2', platform: 'darwin', online: true, hostDeviceId: 'mac2', self: true }],
      memoryPrefs: () => prefs,
      backupPrefs: () => defaultBackupPrefs(),
      backupTarget: () => undefined,
      peerMemoryClient: () => undefined,
    })

    manager.store.upsertFact({
      originNodeId: 'mac2',
      originDeviceName: 'Mac2',
      category: 'preference',
      content: '回答优先给出三点式结论',
    })

    const sections: Array<{ name: string; text: (ctx: unknown) => string }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const fakeMesh = {
      superMemory: manager,
      memoryPrefs: () => prefs,
      status: () => ({ paired }),
    }
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return fakeMesh
        if (name === 'systemPrompt') return { section: (s: { name: string; text: (ctx: unknown) => string }) => sections.push(s) }
        return undefined
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      tools: { register: () => {} },
    }

    const emit = (session: unknown, event: unknown) => {
      for (const fn of listeners.get('session/event') ?? []) fn(session, event)
    }

    try {
      apply(fakeCtx as never)
      expect(sections[0]!.text({ agent: { id: 'sess-unpaired' } })).toBe('')
      for (let i = 0; i < 3; i++) {
        emit({ id: 'sess-unpaired' }, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `未配对测试 ${i}：整理周报` }] } })
        emit({ id: 'sess-unpaired' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      await new Promise(r => setTimeout(r, 40))
      expect(manager.store.counts().episodes).toBe(0)

      manager.resetForUnpair()
      paired = true
      expect(sections[0]!.text({ agent: { id: 'sess-paired' } })).toContain('三点式结论')
      for (let i = 0; i < 3; i++) {
        emit({ id: 'sess-paired' }, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `已配对测试 ${i}：整理周报重点` }] } })
        emit({ id: 'sess-paired' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已整理完成。' }] } } })
        emit({ id: 'sess-paired' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      await new Promise(r => setTimeout(r, 80))
      expect(manager.store.counts().episodes).toBe(1)
    } finally {
      manager.close()
    }
  })
})
