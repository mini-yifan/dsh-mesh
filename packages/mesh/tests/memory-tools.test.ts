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

describe('memory-tools preset plugin', () => {
  it('injects VERIFIED_BACKUP & routing rule normally, skips both when incognito', async () => {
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

    manager.store.upsertEpisode({
      originNodeId: 'mac',
      originDeviceName: '书房Mac',
      title: '编辑汇报文档',
      summary: '修改了市场分析部分',
      artifacts: [{
        originNodeId: 'mac',
        originDeviceName: '书房Mac',
        originPath: '/Users/me/report.docx',
        fileName: 'report.docx',
        sha256: 'b'.repeat(64),
        bytes: 4096,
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

    const sections: Array<{ name: string; text: (ctx: unknown) => string }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const tools: Array<{ name: string }> = []

    const fakeMesh = {
      superMemory: manager,
      memoryPrefs: () => prefs,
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
      tools: {
        register: (tool: { name: string }) => tools.push(tool),
      },
    }

    try {
      apply(fakeCtx as never)
      expect(tools.map(t => t.name)).toEqual(['backup_files', 'memory_note', 'memory_search'])
      expect(sections).toHaveLength(1)

      const prompt = sections[0]!.text({ agent: { id: 'sess-a' } })
      expect(prompt).toContain('VERIFIED_BACKUP: Win11云电脑')
      expect(prompt).toContain('NEVER blindly search the backup device')

      // Turn on incognito -> prompt injection empty and turn/end does not record.
      manager.setSessionIncognito(true, 'sess-incog')
      expect(sections[0]!.text({ agent: { id: 'sess-incog' } })).toBe('')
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

  it('captures DSH v4 events accurately, filters noise/child sessions, and performs rolling multi-turn merge', async () => {
    const stateDir = tempDir()
    // Place the mock user document outside OS temp dirs (/tmp, /var/folders) so
    // transient-path filtering accurately distinguishes real user files from temp chunks.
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
          yield { type: 'text-delta', text: '{"title":"撰写特氟龙文档","summary":"创建了 teflon.md 介绍 PTFE","openLoops":["转为 Word"],"facts":[],"tags":["特氟龙"]}' }
        } else {
          yield { type: 'text-delta', text: '{"title":"特氟龙文档与 Word 转换","summary":"创建了 teflon.md 并已转为 Word 交付","openLoops":[],"facts":[],"tags":["Word"]}' }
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

      // 1. Child session (delegationDepth > 0) MUST be ignored.
      emit(childSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '子代理内部任务' }] } })
      emit(childSession, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ path: createdDoc }) } })
      emit(childSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

      // 2. Realistic DSH v4 Turn 1: user prompt followed by runtime-context & frontmost window notice.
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

      // Wait for async worker queue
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

      // 3. Trivial "停止" turn MUST be skipped.
      emit(mainSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '停止' }] } })
      emit(mainSession, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
      await new Promise(r => setTimeout(r, 40))
      expect(capturedPrompts).toHaveLength(1)

      // 4. Turn 2 with sub-agent completion triggers rolling merge into SAME episode.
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

      // 5. Explicit backup_files inside the same session merges into the SAME episode.
      const bkTool = tools.get('backup_files')!
      await bkTool.execute({ paths: [createdDoc], note: '手动备份 teflon.md' }, { agent: { id: 'orb-agent', session: mainSession } })
      expect(manager.store.counts().episodes).toBe(1)

      // 6. Closing phrase + GUI hotkey MUST be skipped without invoking distiller or overwriting episode title/summary.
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
        yield { type: 'text-delta', text: '{"title":"查看手机文档","summary":"用户在手机端打开并查看李白古诗文档。","openLoops":[],"facts":[],"tags":["古诗文"]}' }
      },
    }

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const fakeCtx = {
      get: (name: string) => {
        if (name === 'mesh') return { superMemory: manager, memoryPrefs: () => prefs }
        if (name === 'llm') return fakeLlm
        // Intentionally omit agentDefaultModel to simulate Android dsh 0.2.2-rc.1!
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

      // Android runtime-context snapshot with no source.kind MUST be ignored (0 episodes!).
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

      // Real phone turn with assistant/message carrying source route + tool call -> triggers immediately & uses lastModelRoute.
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

      // Triggered only once we had a substantive turn (3-turn chat buffer or tool call — here toolAction isn't touchedFile,
      // so force flush via 2 more turns OR check after 3 turns).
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

      // Simulate unpair -> re-pair in the same process: SQLite stays open and active.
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
