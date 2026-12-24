// Where the session that answers in a call runs and what is left of the agent there (google-meeting-service.md §8.5): an empty directory, a home of its own, and none of the agent's own configuration.
import { chmod, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '../agents/agent-schema.js'
import { hostKeySessionKey, sessionKeyDirName, type HostKey } from '../acp/host-key.js'
import { isCallSessionKey } from '../session/subsession-coordinate.js'
import type { WorkspaceFs } from '../workspace/workspace-fs.js'
import { privateHomeDirs } from '../runtimes/runtime-home.js'

/** An in-call session that must not open; the message is the reason its owner conversation shows. */
export class CallPlaceError extends Error {
  override name = 'CallPlaceError'
}

/** Claude Code looks above its empty directory for MCP servers, instructions and settings: it takes no server but ours, and no file. */
export const CALL_CLAUDE_OPTIONS = { settingSources: [], strictMcpConfig: true } as const

/** In the agent's workspace its settings and instruction files apply, as in the agent's other sessions, but the servers it names do not. */
export const CALL_WORKSPACE_CLAUDE_OPTIONS = { strictMcpConfig: true } as const

/** Codex reads a project's own configuration, the servers it names included, only where the project is trusted. */
export function codexConfigDistrusting(raw: string | undefined, directories: readonly string[]): string {
  const config = (raw ? JSON.parse(raw) : {}) as { projects?: Record<string, unknown> }
  const distrusted = directories.map((path) => [path, { trust_level: 'untrusted' }] as const)
  return JSON.stringify({ ...config, projects: { ...config.projects, ...Object.fromEntries(distrusted) } })
}

/** The parent of every in-call session's directory, under the agent's own. */
export const CALLS_DIR = 'calls'

/** One in-call session's directory under `root`: `home` and the empty `cwd`. */
export function callDirIn(root: string, sessionKey: string): string {
  return join(root, CALLS_DIR, sessionKeyDirName(sessionKey))
}

/** The private runtime home of an in-call session's host; undefined for any other host. */
export function callHomeIn(agentDir: string, hostKey: HostKey | undefined): string | undefined {
  const sessionKey = hostKey === undefined ? undefined : hostKeySessionKey(hostKey)
  return sessionKey !== undefined && isCallSessionKey(sessionKey)
    ? join(callDirIn(agentDir, sessionKey), 'home')
    : undefined
}

/** The agent as its in-call session runs it: its runtime, model and effort, without instructions, memory, connectors, secrets or repositories. */
export function callAgent<T extends Agent>(agent: T): T {
  const { secrets: _secrets, ...overrides } = agent.runtimeOverrides ?? {}
  return {
    ...agent,
    description: undefined,
    permissionMode: 'default',
    liveSecrets: undefined,
    modelSelection: undefined,
    repositorySelector: undefined,
    mcpServers: [],
    // Managed turns a runtime's own memory off where it can; `none` refuses a runtime that has no checked switch for it.
    memory: { provider: 'managed' },
    workspace: { mode: 'from-scratch', path: agent.workspace.path },
    runtimeOverrides: overrides
  }
}

/** Make the session's empty working directory on this disk and answer it; anything that stops that opens no session. */
export async function makeCallCwd(agentDir: string, sessionKey: string): Promise<string> {
  const cwd = join(callDirIn(agentDir, sessionKey), 'cwd')
  try {
    await rm(cwd, { recursive: true, force: true })
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    await chmod(callDirIn(agentDir, sessionKey), 0o700)
    return cwd
  } catch (error) {
    throw noPlace(error)
  }
}

/** The same in a pool agent's pod, its runtime home beside it, since no launch there seeds one. */
export async function makePodCallCwd(
  fs: WorkspaceFs,
  root: string,
  sessionKey: string,
  runtimeId: string
): Promise<string> {
  const dir = callDirIn(root, sessionKey)
  const cwd = join(dir, 'cwd')
  try {
    await fs.rmTree(cwd)
    await fs.mkdir(cwd, 0o700)
    const home = join(dir, 'home')
    for (const path of [home, ...privateHomeDirs(runtimeId, home)]) await fs.mkdir(path, 0o700)
    if ((await fs.readdir(cwd)).length > 0) throw new Error('it is not empty')
    return cwd
  } catch (error) {
    throw noPlace(error)
  }
}

const noPlace = (error: unknown): CallPlaceError =>
  new CallPlaceError(
    `its empty working directory could not be made (${error instanceof Error ? error.message : String(error)}).`
  )
