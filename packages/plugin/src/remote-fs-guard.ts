/**
 * Path safety guard for `mesh.fs.*` (TD-8.1).
 *
 * Enforced on the Host before any filesystem call. Lexical normalization and
 * realpath resolution (of the nearest existing parent for new paths) block
 * `..` traversal and symlink escapes. Credential directories are always
 * denied — the confirmation card on the initiator is not a security boundary
 * against prompt injection, so this check is unconditional (FR-3.3).
 */
import { homedir, platform } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { RpcError } from './safe-error.js'

export interface PathGuardOptions {
  /** Mesh stateDir: contains IdentityStore private keys and server credentials. */
  stateDir: string
  /** Extra roots the embedding product wants to protect. */
  extraDenied?: readonly string[]
}

function home(): string {
  return homedir()
}

/** Sensitive path segments/patterns relative to the user's home. */
function homeDenied(): string[] {
  const h = home()
  const common = [
    join(h, '.ssh'), join(h, '.gnupg'), join(h, '.aws'), join(h, '.kube'),
    join(h, '.docker', 'config.json'), join(h, '.npmrc'), join(h, '.netrc'),
    join(h, '.dsh', 'auth'),
  ]
  if (platform() === 'darwin') common.push(join(h, 'Library', 'Keychains'))
  if (platform() === 'linux') common.push('/etc/shadow')
  if (platform() === 'win32') {
    const appData = process.env.APPDATA
    if (appData !== undefined) common.push(join(appData, 'Microsoft', 'Credentials'))
  }
  // `/proc/self/environ` and `/proc/<pid>/environ` expose every API key and
  // token of the Host process to a read-only `cat`; the fs guard must refuse
  // them even though they are not under the user's home.
  common.push('/proc/self/environ', '/proc/environ')
  return common
}

/** `~/.dsh/auth*` files and directories: deny the whole credential family. */
function matchesAuthPrefix(candidate: string): boolean {
  const dir = join(home(), '.dsh')
  // Compare canonical, lower-cased forms so `~/.dsh/AUTH/…` and a symlinked
  // `~/.dsh` cannot slip past, and so a *directory* named `auth-tokens` is
  // covered exactly like the `auth.json` file.
  const canonical = nearestReal(normalize(resolve(candidate))).toLowerCase()
  const root = `${nearestReal(normalize(resolve(dir))).toLowerCase()}${sep.toLowerCase()}`
  return canonical.startsWith(root) && /^auth/i.test(canonical.slice(root.length))
}

/** Realpath of the nearest existing ancestor, with the missing tail re-appended. */
function nearestReal(absolute: string): string {
  let cursor = absolute
  const tail: string[] = []
  for (let i = 0; i < 64; i += 1) {
    try {
      return join(realpathSync(cursor), ...tail.reverse())
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) break
      tail.push(cursor.slice(parent.length).replace(/^[\\/]/, ''))
      cursor = parent
    }
  }
  return normalize(absolute)
}

export class RemoteFsGuard {
  private readonly denied: string[]

  constructor(private readonly options: PathGuardOptions) {
    this.denied = [
      ...homeDenied(),
      options.stateDir,
      ...(options.extraDenied ?? []),
    ].map(p => nearestReal(normalize(resolve(p))).toLowerCase())
  }

  /**
   * Resolve a requested path to a safe absolute path.
   *
   * For paths that do not exist yet, the nearest existing ancestor is
   * realpath-resolved so a symlinked parent cannot redirect a new write into a
   * credential directory. Throws `SENSITIVE_PATH_DENIED` or `INVALID_MESSAGE`.
   */
  resolve(requested: string): string {
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new RpcError('INVALID_MESSAGE', 'The path must be a non-empty string.')
    }
    const absolute = isAbsolute(requested) ? normalize(requested) : resolve(home(), requested)
    const canonical = this.canonicalize(absolute)
    this.assertNotSensitive(canonical)
    return canonical
  }

  /** Also verify a second path (move/copy destination) before use. */
  resolvePair(from: string, to: string): { from: string; to: string } {
    return { from: this.resolve(from), to: this.resolve(to) }
  }

  /**
   * True when a path is safe to touch, without throwing. Used by `search()`
   * while walking descendants: a protected directory must be skipped, not
   * abort the whole search.
   */
  allows(requested: string): boolean {
    try {
      this.assertNotSensitive(this.canonicalize(
        isAbsolute(requested) ? normalize(requested) : resolve(home(), requested),
      ))
      return true
    } catch {
      return false
    }
  }

  private canonicalize(absolute: string): string {
    // Walk up to the nearest existing ancestor, realpath it, then re-append the
    // missing tail. This blocks `existing-symlink/new-file` escapes.
    return nearestReal(absolute)
  }

  private assertNotSensitive(candidate: string): void {
    const lower = normalize(resolve(candidate)).toLowerCase()
    if (/^\/proc\/(?:self|[0-9]+)\/environ$/i.test(lower.replace(/\\/g, '/'))) {
      throw new RpcError('SENSITIVE_PATH_DENIED', 'The requested path is a protected credential location.')
    }
    if (matchesAuthPrefix(candidate)) {
      throw new RpcError('SENSITIVE_PATH_DENIED', 'The requested path is a protected credential location.')
    }
    for (const denied of this.denied) {
      if (lower === denied || lower.startsWith(`${denied}${sep.toLowerCase()}`)) {
        throw new RpcError('SENSITIVE_PATH_DENIED', 'The requested path is a protected credential location.')
      }
    }
  }
}

/** Best-effort MIME/type detection used by stat and image direct-read. */
export function fileKind(name: string): { mime?: string; isText: boolean; isImage: boolean } {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  const images: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  }
  if (images[ext] !== undefined) return { mime: images[ext], isText: false, isImage: true }
  const text = new Set([
    'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
    'log', 'csv', 'tsv', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts',
    'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'sh',
    'bash', 'zsh', 'ps1', 'bat', 'sql', 'rb', 'php', 'swift', 'scala', 'lua',
    'env', 'gitignore', 'lock', 'properties', 'gradle', 'vue', 'svelte',
  ])
  return { isText: text.has(ext) || ext === '', isImage: false }
}

/** Android shared-storage status from the engine env (TD-6). */
export type AndroidStorageStatus = 'granted_mounted' | 'permission_denied' | 'restart_required'

export function androidStorageStatus(platformName: string): AndroidStorageStatus {
  if (platformName !== 'android') return 'granted_mounted'
  const granted = process.env.DSH_PHONE_STORAGE_GRANTED
  const mounted = process.env.DSH_PHONE_STORAGE_MOUNTED
  if (granted === undefined || mounted === undefined) {
    // Legacy APK: fall back to probing the /root/手机存储 shortcut and /sdcard.
    try {
      if (statSync('/sdcard').isDirectory()) return 'granted_mounted'
    } catch {
      // fall through
    }
    return 'permission_denied'
  }
  if (granted !== '1') return 'permission_denied'
  if (mounted !== '1') return 'restart_required'
  return 'granted_mounted'
}

/**
 * Credential-bearing path fragments that must never appear in a remote command
 * (TD-8.1 / FR-3.3). A read-only `cat ~/.ssh/id_rsa` is in the exec whitelist,
 * so the command text itself needs its own guard: the fs guard cannot see it.
 *
 * The file-name patterns use an explicit boundary instead of `$`: a trailing
 * argument or a pipeline (`cat ~/.dsh/auth.json | head`) must still match, and
 * that shape is exactly what the read-only pipeline rule would otherwise wave
 * through without confirmation.
 */
const SENSITIVE_COMMAND_PATTERNS: RegExp[] = [
  /(?:\.ssh|\.gnupg|\.aws|\.kube)(?:[\/\\]|$|\s|['";|&])/i,
  /\.npmrc|\.netrc/i,
  /(?:^|[\/\\])\.dsh[\/\\]auth[^\/\\\s'";|&]*(?:$|\s|['";|&])/i,
  // `~/.dsh/auth-tokens/...`: the credential family is a *directory* too.
  /(?:^|[\/\\])\.dsh[\/\\]auth[^\/\\\s'";|&]*[\/\\]/i,
  /(?:Library[\/\\]Keychains|Microsoft[\/\\]Credentials)/i,
  /etc[\/\\]shadow/i,
  /\.docker[\/\\]config\.json/i,
  /server-credentials|identity-store|trusted-peers/i,
  // Mesh's own state (server URL, node ids, prefs) and device profile.
  /(?:^|[\/\\])\.dsh-mesh(?:[\/\\]|$|\s|['";|&])|(?:^|[\/\\])state\.json(?:$|\s|['";|&])|device-profile/i,
  // Process environments carry API keys, tokens and database URLs.
  /(?:^|[\/\\])proc[\/\\](?:self|[0-9]+|\*)[\/\\]environ(?:$|\s|['";|&])/i,
  /\/proc\/environ(?:$|\s|['";|&])/i,
]

/** Fail closed on commands that could exfiltrate credentials, even read-only ones. */
export function assertNotSensitiveCommand(command: string): void {
  if (SENSITIVE_COMMAND_PATTERNS.some(pattern => pattern.test(command))) {
    throw new RpcError('SENSITIVE_PATH_DENIED', 'The command references a protected credential location.')
  }
}

/** Reject access to shared storage when Android has not granted/mounted it. */
export function assertAndroidStorage(path: string, platformName: string): void {
  if (platformName !== 'android') return
  const normalized = path.replace(/\\/g, '/')
  if (!/^\/sdcard(\/|$)|^\/storage(\/|$)/i.test(normalized)) return
  const status = androidStorageStatus(platformName)
  if (status === 'permission_denied') {
    throw new RpcError(
      'ANDROID_STORAGE_PERMISSION_DENIED',
      '手机端尚未开启「访问所有文件」系统权限，无法访问手机共享存储。',
      { storageStatus: status },
    )
  }
  if (status === 'restart_required') {
    throw new RpcError(
      'ANDROID_STORAGE_RESTART_REQUIRED',
      '手机端已开启存储权限，但引擎尚未挂载 /sdcard，请在手机端重启引擎后重试。',
      { storageStatus: status },
    )
  }
}
