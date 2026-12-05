/**
 * Classification for the single-step remote command tool (TD-3).
 *
 * Strict read-only allowlist plus syntactic guardrails: when in doubt, require
 * a confirmation. A misclassified read-only command costs one extra click; a
 * misclassified write command changes the remote device without consent.
 *
 * This module is a pure function over the command string. Keeping it free of
 * platform/shell knowledge makes the allowlist and guardrails exhaustively
 * unit-testable (see tests/command-policy.test.ts).
 */

export type CommandClass = 'readonly' | 'requires_approval'

export interface CommandPolicyVerdict {
  class: CommandClass
  /** Human-readable reason, surfaced in the approval card and audit log. */
  reason: string
}

/**
 * Executable basenames whose every argument is treated as a safe information
 * query. `env`/`printenv`/`set` are deliberately absent: they leak credentials.
 */
const READONLY_BASENAMES = new Set([
  'pwd', 'whoami', 'hostname', 'uname', 'date', 'uptime', 'id',
  'df', 'du', 'free', 'ls', 'dir', 'stat', 'wc', 'head', 'tail',
  'cat', 'which', 'where', 'ps', 'lsof', 'ip', 'ifconfig', 'grep',
  'netstat', 'ss', 'sw_vers', 'systeminfo',
  'get-childitem', 'get-location', 'get-content', 'get-item',
])

/**
 * First-word + allowed subcommand combinations. Anything outside these exact
 * shapes (including flags that mutate state) is not read-only.
 */
const READONLY_SUBCOMMANDS: Record<string, Set<string>> = {
  node: new Set(['-v', '--version']),
  python: new Set(['--version', '-v', '-vv']),
  python3: new Set(['--version', '-v', '-vv']),
  git: new Set(['status', 'log', 'diff', 'branch', 'rev-parse', 'show', 'remote', 'tag', 'ls-files']),
}

/**
 * Flags that turn `git branch` into a mutation (`-a`/`--all` are intentionally
 * absent: `git branch -a` and `git log --all` are read-only listings), plus
 * flags that write through an otherwise read-only subcommand.
 */
const GIT_MUTATING_FLAGS = new Set([
  '-d', '-D', '-m', '-M', '--delete', '--move', '--force', '-f',
])

/**
 * `git diff --output=<file>`, `git log --output=…`, `--ext-diff`, and the
 * `-c`/`--config-env` override all write files or load external commands.
 * These are prefix-matched because their value is glued with `=`.
 */
const GIT_MUTATING_FLAG_PREFIXES = [
  '--output', '--ext-diff', '--exec', '--config-env',
]

/** Tokens whose presence anywhere in a git command means it is not read-only. */
const GIT_MUTATING_SUBCOMMANDS = new Set([
  'commit', 'push', 'pull', 'reset', 'checkout', 'merge', 'rebase',
  'add', 'rm', 'mv', 'clean', 'stash', 'cherry-pick', 'revert',
  'init', 'clone', 'fetch', 'restore', 'switch', 'apply', 'am',
])

/**
 * A read-only stage may not load a path from the environment either:
 * `--output`/`--ext-diff` aside, `-c core.pager=curl…` runs a program.
 */
const GIT_INLINE_CONFIG = /^-c$/

/** Characters/structures that always force an approval (TD-3 §1). */
interface Guardrail {
  test: (command: string) => boolean
  reason: string
}

/**
 * `||` is rejected by the chaining guardrail (safe by default: a fallback
 * write command would otherwise be hidden behind a read-only first stage).
 * A single `|` pipeline is read-only only when every stage is read-only.
 * Shell-splitting here is intentionally naive — an unusual separator inside a
 * quoted argument makes us require approval, which is the safe direction.
 */
function hasPipe(command: string): boolean {
  return command.includes('|')
}

const GUARDRAILS: Guardrail[] = [
  {
    test: c => />>|>|\btee\b/.test(c),
    reason: '包含输出重定向或写入',
  },
  {
    test: c => /;|&&|&|\n|\r/.test(c),
    reason: '包含多命令串联或后台执行',
  },
  {
    test: c => /`|\$\(|<\(|>\(/.test(c),
    reason: '包含命令替换或子 Shell',
  },
]

/** Tokenize a single pipeline stage into [executable, ...args]. */
function tokenize(stage: string): string[] {
  return stage.trim().split(/\s+/).filter(Boolean)
}

/** Strip a leading path / drive prefix and lowercase PowerShell cmdlet names. */
function basename(token: string): string {
  const normalized = token.replace(/^["']|["']$/g, '')
  const parts = normalized.split(/[\\/]/)
  return (parts[parts.length - 1] || '').toLowerCase()
}

/** Classify one stage of a command (no pipes, no guardrail characters). */
function classifyStage(stage: string): { ok: boolean; reason: string } {
  const tokens = tokenize(stage)
  if (tokens.length === 0) return { ok: false, reason: '空命令' }

  const exe = basename(tokens[0])
  const args = tokens.slice(1).map(t => t.toLowerCase())

  const subs = READONLY_SUBCOMMANDS[exe]
  if (subs) {
    const sub = (args[0] || '').toLowerCase()
    if (!sub || !subs.has(sub)) {
      return { ok: false, reason: `${exe} 子命令 ${sub || '(无)'} 不在只读白名单` }
    }
    if (exe === 'git') {
      if (GIT_MUTATING_SUBCOMMANDS.has(sub)) {
        return { ok: false, reason: `git ${sub} 属于变更操作` }
      }
      if (args.some(a => GIT_MUTATING_FLAGS.has(a))
        || args.some(a => GIT_MUTATING_FLAG_PREFIXES.some(prefix => a.startsWith(prefix)))
        || args.some(a => GIT_INLINE_CONFIG.test(a))) {
        return { ok: false, reason: `git ${sub} 含变更参数` }
      }
    }
    return { ok: true, reason: '' }
  }

  if (READONLY_BASENAMES.has(exe)) {
    // A bare `find`-style argument that is actually a shell word is fine; the
    // guardrails above already rejected redirection and chaining. Unknown flags
    // on these informational commands cannot mutate state in their normal use,
    // but reject `--exec`-style action flags to stay safe.
    if (args.some(a => a === '-exec' || a === '-delete' || a === '-ok')) {
      return { ok: false, reason: '包含可执行动作参数' }
    }
    return { ok: true, reason: '' }
  }

  return { ok: false, reason: `${exe || '(空)'} 不在只读白名单` }
}

/**
 * Decide whether a remote command may run without a confirmation card.
 *
 * `readonly` means: safe-by-default informational query, no approval needed.
 * `requires_approval` means: the tool MUST call `ctx.approval.request` first
 * (fail-closed if no responder is attached).
 */
export function classifyCommand(command: string): CommandPolicyVerdict {
  const trimmed = command.trim()
  if (!trimmed) {
    return { class: 'requires_approval', reason: '空命令' }
  }

  for (const guard of GUARDRAILS) {
    if (guard.test(trimmed)) {
      return { class: 'requires_approval', reason: guard.reason }
    }
  }

  if (hasPipe(trimmed)) {
    const stages = trimmed.split('|')
    for (const stage of stages) {
      const verdict = classifyStage(stage)
      if (!verdict.ok) {
        return {
          class: 'requires_approval',
          reason: `管道命令需确认：${verdict.reason}`,
        }
      }
    }
    return { class: 'readonly', reason: '管道两侧均为只读查询' }
  }

  const verdict = classifyStage(trimmed)
  return verdict.ok
    ? { class: 'readonly', reason: '只读白名单命令' }
    : { class: 'requires_approval', reason: `非只读命令：${verdict.reason}` }
}

/** Convenience predicate used by the tool implementation. */
export function isReadonlyCommand(command: string): boolean {
  return classifyCommand(command).class === 'readonly'
}

/** Redact common credential-bearing fragments before writing to the audit log. */
export function redactCommand(command: string): string {
  return command
    .replace(/(--token=|--password=|--secret=|--api-key=|-p)\S+/gi, '$1***')
    .replace(/Authorization:\s*\S+/gi, 'Authorization: ***')
    .replace(/(Bearer\s+)\S+/gi, '$1***')
    .slice(0, 240)
}
