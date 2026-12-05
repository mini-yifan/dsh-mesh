/**
 * Host-side `mesh.exec.run` implementation (design doc §3.1 / TD-3 §4).
 *
 * Single-step, non-interactive command with stdin closed, bounded timeout and
 * capped stdout/stderr. The initiator classifies read-only commands before the
 * call and asks for confirmation on everything else; this side is a second
 * layer that never turns a request into an interactive session.
 */
import { spawn } from 'node:child_process'
import { z } from 'zod'
import { RpcError } from './safe-error.js'
import { execRunParams } from './remote-direct-contract.js'
import { assertNotSensitiveCommand } from './remote-fs-guard.js'

export interface InboundExecAudit {
  purpose: string
  action: 'exec'
  targetSummary: string
  outcome: 'ok' | 'error'
  errorCode?: string
  durationMs: number
}

export type InboundExecAuditSink = (entry: InboundExecAudit) => void

export interface RemoteExecBridgeOptions {
  audit?: InboundExecAuditSink
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 64 * 1024

export class RemoteExecBridge {
  constructor(private readonly options: RemoteExecBridgeOptions = {}) {}

  async run(rawParams: unknown): Promise<{
    exitCode: number
    signal?: string
    timedOut: boolean
    stdout: string
    stderr: string
    stdoutTruncated: boolean
    stderrTruncated: boolean
    durationMs: number
  }> {
    let params: z.infer<typeof execRunParams>
    try {
      params = execRunParams.parse(rawParams)
    } catch (error) {
      if (error instanceof z.ZodError) throw new RpcError('INVALID_MESSAGE', 'The mesh.exec request is invalid.')
      throw error
    }
    // FR-3.3: a whitelisted read-only `cat` must not become a credential leak.
    assertNotSensitiveCommand(params.command)
    const startedAt = Date.now()
    const timeoutMs = Math.min(params.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
    const purpose = params.audit.purpose
    try {
      const result = await this.execute(params.command, params.cwd, timeoutMs)
      this.options.audit?.({
        purpose, action: 'exec',
        targetSummary: `exec(${params.command.slice(0, 240)})`,
        outcome: 'ok', durationMs: Date.now() - startedAt,
      })
      return { ...result, durationMs: Date.now() - startedAt }
    } catch (error) {
      const code = error instanceof RpcError ? error.code : 'INTERNAL_ERROR'
      this.options.audit?.({
        purpose, action: 'exec',
        targetSummary: `exec(${params.command.slice(0, 240)})`,
        outcome: 'error', errorCode: code, durationMs: Date.now() - startedAt,
      })
      throw error
    }
  }

  private execute(command: string, cwd: string | undefined, timeoutMs: number): Promise<{
    exitCode: number
    signal?: string
    timedOut: boolean
    stdout: string
    stderr: string
    stdoutTruncated: boolean
    stderrTruncated: boolean
  }> {
    return new Promise((resolve) => {
      // A shell is required for pipelines and built-ins; stdin is closed so a
      // command can never block waiting for interactive input (TD-3 §4).
      //
      // Windows must NOT be detached: a detached cmd.exe hands its child .exe
      // (hostname, whoami, powershell…) a different console, and their stdout
      // never reaches our pipe even though cmd's own built-ins (echo) do.
      // The timeout path kills the tree with `taskkill /T` instead.
      const windows = process.platform === 'win32'
      const child = windows ? spawnWindows(command, cwd) : spawn('/bin/sh', ['-c', command], {
        cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      })
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let stdoutTruncated = false
      let stderrTruncated = false
      let settled = false
      let timedOut = false
      let killTimer: ReturnType<typeof setTimeout> | undefined

      const append = (current: Buffer<ArrayBufferLike>, chunk: Buffer): { buffer: Buffer<ArrayBufferLike>; truncated: boolean } => {
        if (current.length >= MAX_OUTPUT_BYTES) return { buffer: current, truncated: true }
        const room = MAX_OUTPUT_BYTES - current.length
        const next = Buffer.concat([current, chunk.subarray(0, room)])
        return { buffer: next, truncated: chunk.length > room }
      }

      const finish = (exitCode: number, signal?: string): void => {
        if (settled) return
        settled = true
        if (killTimer !== undefined) clearTimeout(killTimer)
        resolve({
          exitCode,
          ...(signal === undefined ? {} : { signal }),
          timedOut,
          stdout: stdoutTruncated
            ? `${stdout.toString('utf8')}\n[输出已截断至 64 KiB]`
            : stdout.toString('utf8'),
          stderr: stderrTruncated
            ? `${stderr.toString('utf8')}\n[输出已截断至 64 KiB]`
            : stderr.toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
        })
      }

      const killTree = (signal: 'SIGTERM' | 'SIGKILL'): void => {
        if (windows) {
          // `taskkill /T` walks the child tree; /F is the only reliable stop
          // for a cmd.exe console host, so the graceful step is skipped.
          try {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore', windowsHide: true,
            })
          } catch { /* already gone */ }
          return
        }
        // Kill the whole process group: shell children must not survive.
        try { process.kill(-child.pid!, signal) } catch { try { child.kill(signal) } catch { /* gone */ } }
      }

      const timer = setTimeout(() => {
        timedOut = true
        killTree('SIGTERM')
        killTimer = setTimeout(() => {
          killTree('SIGKILL')
          finish(-1, 'SIGKILL')
        }, 3_000)
        killTimer.unref?.()
      }, timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer) => {
        const result = append(stdout, chunk)
        stdout = result.buffer
        stdoutTruncated = stdoutTruncated || result.truncated
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const result = append(stderr, chunk)
        stderr = result.buffer
        stderrTruncated = stderrTruncated || result.truncated
      })
      child.on('error', () => finish(-1, 'SPAWN_FAILED'))
      // `close` (not `exit`): stdio may still be draining when `exit` fires.
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (timedOut && killTimer !== undefined) return // SIGKILL path finishes
        finish(code ?? -1, signal ?? undefined)
      })
    })
  }
}

/**
 * Windows command host.
 *
 * `cmd.exe` re-parses its `/c` line, which mangles a quoted PowerShell
 * argument (`powershell -Command "Write-Output 3"` reaches PowerShell as the
 * literal text). When the command starts with `powershell`/`pwsh` we spawn it
 * directly and pass everything after the executable name through unchanged;
 * otherwise `cmd /d /s /c` keeps the familiar `dir`, `for /L` and `&&` syntax.
 *
 * A bare cmdlet name (`Get-ChildItem …`) is not a cmd.exe command at all, so
 * it is routed to PowerShell — otherwise the read-only allowlist would offer
 * commands that the command host then rejects.
 */
function spawnWindows(command: string, cwd: string | undefined) {
  const options = { cwd, stdio: ['ignore', 'pipe', 'pipe'] as Array<'ignore' | 'pipe'>, windowsHide: true }
  const match = /^\s*(powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+([\s\S]*)$/i.exec(command)
  if (match !== null) {
    const exe = match[1]!
    const rest = match[2]!
    // Split only the leading switches from the payload so `-Command "a b"`
    // stays one argument; anything without -Command/-File is passed verbatim.
    const args = tokenizePowershellArgs(rest)
    return spawn(exe, args, options)
  }
  const first = command.trim().split(/\s+/, 1)[0] ?? ''
  if (POWERSHELL_CMDLETS.test(stripQuotes(first))) {
    return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
  }
  return spawn('cmd.exe', ['/d', '/s', '/c', command], options)
}

/** Verb-Noun cmdlet names that are safe to route to Windows PowerShell. */
const POWERSHELL_CMDLETS = /^(?:get|select|measure|where|sort|format|out|test|resolve|convertto|convertfrom|write|find|compare|join|split|group)-[a-z]+$/i

function stripQuotes(token: string): string {
  return token.replace(/^["']|["']$/g, '')
}

/** Split a PowerShell argument string, honouring single and double quotes. */
export function tokenizePowershellArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!
    if (quote !== undefined) {
      if (char === quote) {
        // A doubled quote inside a single-quoted PowerShell string is an escape.
        if (quote === "'" && input[i + 1] === "'") { current += "'"; i += 1; continue }
        quote = undefined
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; started = true; continue }
    if (/\s/.test(char)) {
      if (started || current !== '') { args.push(current); current = ''; started = false }
      continue
    }
    current += char
    started = true
  }
  if (started || current !== '') args.push(current)
  return args
}
