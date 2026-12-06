import { describe, expect, it } from 'vitest'
import { RemoteExecBridge } from '../src/remote-exec-bridge.js'

const audit = { purpose: '测试命令' }

describe('RemoteExecBridge (TD-3 §4)', () => {
  it('returns exit code, stdout and stderr for a single-step command', async () => {
    const exec = new RemoteExecBridge()
    const result = await exec.run({ command: 'echo hello', audit })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('hello')
    expect(result.stderr).toBe('')
    expect(result.timedOut).toBe(false)
  })

  it('closes stdin and truncates oversized stdout to 64 KiB', async () => {
    const exec = new RemoteExecBridge()
    const command = process.platform === 'win32'
      ? 'for /L %i in (1,1,20000) do @echo xxxxxxxxxxxxxxxxxxxx'
      : "yes 'xxxxxxxxxxxxxxxxxxxx' | head -c 200000"
    const result = await exec.run({ command, audit })
    expect(result.stdoutTruncated).toBe(true)
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThan(70 * 1024)
  })

  it('terminates a long-running command at the timeout', async () => {
    const exec = new RemoteExecBridge()
    const command = process.platform === 'win32'
      ? 'ping -n 20 127.0.0.1 > NUL'
      : 'sleep 20'
    const result = await exec.run({ command, audit, timeoutMs: 500 })
    expect(result.timedOut).toBe(true)
    expect(result.durationMs).toBeLessThan(5_000)
  })

  it('rejects a read-only command that would leak credentials without blocking normal auth code paths', async () => {
    const exec = new RemoteExecBridge()
    await expect(exec.run({ command: 'cat ~/.ssh/id_rsa', audit }))
      .rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
    await expect(exec.run({ command: 'cat ~/.dsh/auth.json | head', audit }))
      .rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
    await expect(exec.run({ command: 'cat ~/.dsh/auth-tokens/token.json', audit }))
      .rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
    await expect(exec.run({ command: 'cat /proc/1234/environ', audit }))
      .rejects.toMatchObject({ code: 'SENSITIVE_PATH_DENIED' })
    // Normal source paths containing "auth" must not be falsely flagged.
    const ok = await exec.run({ command: 'echo src/auth.ts project/auth/ authors.md', audit })
    expect(ok.exitCode).toBe(0)
  })

  it('tokenizes PowerShell arguments without letting the shell re-split quotes', async () => {
    // Exported only for the Windows spawn path; assert the quoting rules.
    const { tokenizePowershellArgs } = await import('../src/remote-exec-bridge.js')
    expect(tokenizePowershellArgs('-NoProfile -Command "Write-Output 3"'))
      .toEqual(['-NoProfile', '-Command', 'Write-Output 3'])
    expect(tokenizePowershellArgs("-NoProfile -Command 'Write-Output 3'"))
      .toEqual(['-NoProfile', '-Command', 'Write-Output 3'])
    expect(tokenizePowershellArgs("-Command \"('x' * 200000)\""))
      .toEqual(['-Command', "('x' * 200000)"])
    expect(tokenizePowershellArgs("-Command 'it''s here'"))
      .toEqual(['-Command', "it's here"])
  })

  it('rejects invalid params with INVALID_MESSAGE', async () => {
    const exec = new RemoteExecBridge()
    await expect(exec.run({ command: '', audit })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(exec.run({ command: 'echo x' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  })
})
