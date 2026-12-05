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
      const child = process.platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/s', '/c', command], {
            cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true,
          })
        : spawn('/bin/sh', ['-c', command], {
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

      const timer = setTimeout(() => {
        timedOut = true
        // Kill the whole process group: shell children must not survive.
        try { process.kill(-child.pid!, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
        killTimer = setTimeout(() => {
          try { process.kill(-child.pid!, 'SIGKILL') } catch { /* gone */ }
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
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (timedOut && killTimer !== undefined) return // SIGKILL path finishes
        finish(code ?? -1, signal ?? undefined)
      })
    })
  }
}
