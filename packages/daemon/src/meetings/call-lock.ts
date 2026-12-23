// How a meeting's locked session is kept to its own tools (google-meeting-service.md §8.5), per runtime, and which adapter versions that was checked on.

/** The runtimes whose session the daemon can lock. */
export type LockedRuntime = 'claude' | 'codex'

/** A locked session that must not open; the message is the reason its owner conversation shows. */
export class CallLockError extends Error {
  override name = 'CallLockError'
}

/** The first adapter version the lock was checked on; Codex's list of features to turn off is checked per version, so a newer one waits for a newer daemon. */
export const LOCK_VERSIONS: Readonly<Record<LockedRuntime, { first: string; last?: string }>> = {
  claude: { first: '0.119.2' },
  codex: { first: '2.17.0-agentconnect.1', last: '2.17.0-agentconnect.1' }
}

/** Claude Code's session options: an allow-list of no built-in tool, no settings file, and no MCP server but the ones the session names. */
export const CLAUDE_LOCK_OPTIONS = { tools: [], settingSources: [], strictMcpConfig: true } as const

/** Codex's features that would give the session a tool or run something of the machine's. */
export const CODEX_LOCKED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'view_image',
  'image_generation',
  'apps',
  'plugins',
  'multi_agent',
  'browser_use',
  'computer_use',
  'hooks',
  'memories',
  'js_repl',
  'code_mode'
] as const

/** The models measured to tell a question for them from one for a colleague (§8.5); any other answers only to a name. Add one only after §18's measurement. */
export const JUDGING_MODELS: ReadonlySet<string> = new Set(['claude-opus-5-6', 'claude-sonnet-5-6', 'gpt-6-3-astra'])

/** Whether a session on `model` may answer without its name said: the model as the runtime reported it, a provider's prefix and a variant or date after it aside. */
export function judgesUnnamed(model: string | null | undefined): boolean {
  const id = (model ?? '').trim().toLowerCase().split('/').at(-1)!
  return JUDGING_MODELS.has(
    id
      .replace(/\[[^\]]*\]$/, '')
      .replace(/[-@]\d{8}$/, '')
      .replaceAll('.', '-')
  )
}

export function lockedRuntimeOf(runtime: string | undefined): LockedRuntime | undefined {
  if (runtime === 'claude-acp' || runtime === 'claude') return 'claude'
  if (runtime === 'codex-acp' || runtime === 'codex') return 'codex'
  return undefined
}

/** A `CODEX_CONFIG` with the lock laid over whatever it held; throws when it is not a JSON object, so nothing starts unlocked. */
export function codexConfigWithCallLock(raw: string | undefined): string {
  const config = raw?.trim() ? (JSON.parse(raw) as unknown) : {}
  if (!isRecord(config)) throw new Error('CODEX_CONFIG must be a JSON object')
  const features = config.features ?? {}
  if (!isRecord(features)) throw new Error('CODEX_CONFIG.features must be a JSON object')
  return JSON.stringify({
    ...config,
    features: { ...features, ...Object.fromEntries(CODEX_LOCKED_FEATURES.map((name) => [name, false])) },
    web_search: 'disabled',
    project_doc_max_bytes: 0
  })
}

/** Why the lock cannot be trusted on this adapter, or undefined when it can. */
export function lockRefusal(runtime: LockedRuntime, version: string | undefined): string | undefined {
  const name = runtime === 'claude' ? 'Claude Code' : 'Codex'
  const { first, last } = LOCK_VERSIONS[runtime]
  const at = parse(version)
  if (!at) return `the version of the ${name} adapter is unknown.`
  if (compare(at, parse(first)!) < 0)
    return `the ${name} adapter is ${version}, older than ${first}, the first one checked.`
  if (last !== undefined && compare(at, parse(last)!) > 0)
    return `the ${name} adapter is ${version}, newer than ${last}, the last one this daemon was checked with; it needs a daemon update.`
  return undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Major, minor, patch, then our own build number, 0 for an upstream build; undefined for anything else, a prerelease included. */
function parse(version: string | undefined): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-agentconnect\.(\d+))?$/.exec(version?.trim() ?? '')
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : undefined
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}
