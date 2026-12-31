declare const DSH_REMOTE_DEFAULT_SERVER_VALUE: string | undefined

/**
 * The server a fresh install offers in its sign-in form.
 *
 * This is a build-time default, not a hardcoded endpoint: a distribution sets
 * `DSH_REMOTE_DEFAULT_SERVER` (or patches this constant) so the published source
 * tree never ships pointing at someone else's infrastructure. Empty means the
 * first-run form starts blank and the user must supply an address.
 */
const runtimeDefaultServer = typeof process !== 'undefined' ? process.env?.DSH_REMOTE_DEFAULT_SERVER : undefined
const compiledDefaultServer = typeof DSH_REMOTE_DEFAULT_SERVER_VALUE === 'string' ? DSH_REMOTE_DEFAULT_SERVER_VALUE : undefined
export const DEFAULT_REMOTE_SERVER_URL: string = (compiledDefaultServer ?? runtimeDefaultServer ?? '').trim()

/** Placeholder shown when no default is compiled in. */
export const SERVER_URL_PLACEHOLDER = 'https://your-mesh-server.example.com'
