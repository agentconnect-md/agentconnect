// The daemon's Codex permission profiles over ACP: shown under the Codex mode ids they stand in for, with Full access answered here.
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate
} from '@agentclientprotocol/sdk/unstable'
import type { Logger } from '../log.js'
import { CODEX_FULL_ACCESS_MODE } from './codex-permission-profiles.js'
import { permissionModeDisplayLabel } from './permission-modes.js'

/** Prefixes a mode the adapter reports outside the daemon profiles; no daemon mode id starts with it. */
const OUTSIDE_PROFILES = 'outside-profiles:'

/** The most MCP calls one session's server lookup remembers. */
const MAX_CALLS_PER_SESSION = 512

/** The question Codex's skill MCP dependency installer asks before it installs a server. */
const SKILL_MCP_DEPENDENCY_FIELD = 'skill_mcp_dependency_install'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Codex keys an ACP-declared MCP server by its name with whitespace replaced, as codex-acp sanitizes it. */
const codexServerName = (name: string): string => name.replace(/\p{White_Space}/gu, '_')

/** The session servers the adapter left out because a Codex config layer declares the name; undefined if it does not say. */
const skippedMcpServers = (responseMeta: unknown): string[] | undefined => {
  const codex = isObject(responseMeta) ? responseMeta.codex : undefined
  const skipped = isObject(codex) ? codex.skippedMcpServers : undefined
  return Array.isArray(skipped) && skipped.every((name) => typeof name === 'string') ? skipped : undefined
}

/** A prompt in flight: whether it started in Full access, and the mode revision it started under. */
interface PromptTurn {
  fullAccess: boolean
  revision: number
}

export interface CodexProfileModesOptions {
  /** The adapter's `permission-profile:` mode for each mode the daemon shows. */
  modes: Readonly<Record<string, string>>
  log?: Logger
}

/** One Codex adapter process's sessions under the daemon profiles. */
export class CodexProfileModes {
  private readonly daemonModes: Map<string, string>
  private readonly revisions = new Map<string, number>()
  private readonly turns = new Map<string, PromptTurn>()
  // Kept for the adapter process: Codex may keep a thread loaded, running an earlier open's servers.
  private readonly approvable = new Map<string, Set<string>>()
  private readonly mcpCalls = new Map<string, Map<string, string>>()
  private warnedUnreportedSkips = false

  constructor(private readonly opts: CodexProfileModesOptions) {
    this.daemonModes = new Map(Object.entries(opts.modes).map(([mode, runtimeMode]) => [runtimeMode, mode]))
  }

  /** The mode select with each offered profile mode under its daemon id, and no other mode. */
  publicOptions<T extends SessionConfigOption[] | null | undefined>(options: T): T {
    if (!options) return options
    return options.map((option) => {
      if (option.category !== 'mode' || option.type !== 'select') return option
      const offered = new Map(option.options.flatMap((o) => ('group' in o ? o.options : [o])).map((o) => [o.value, o]))
      const modes = Object.entries(this.opts.modes).flatMap(([mode, runtimeMode]) => {
        const profile = offered.get(runtimeMode)
        if (!profile) return []
        // The profile mode is named by its profile id, so the built-in mode it stands in for lends its name.
        const builtIn = offered.get(mode)
        return [
          {
            ...profile,
            value: mode,
            name: builtIn?.name ?? permissionModeDisplayLabel(mode),
            description: builtIn?.description ?? profile.description
          }
        ]
      })
      return { ...option, options: modes, currentValue: this.daemonMode(option.currentValue) }
    }) as T
  }

  /** A session update with its mode ids in daemon form. */
  publicUpdate(update: SessionUpdate): SessionUpdate {
    if (update.sessionUpdate === 'current_mode_update')
      return { ...update, currentModeId: this.daemonMode(update.currentModeId) }
    if (update.sessionUpdate === 'config_option_update')
      return { ...update, configOptions: this.publicOptions(update.configOptions) }
    return update
  }

  /** The adapter's id for a daemon mode. */
  runtimeMode(mode: string): string {
    return this.opts.modes[mode] ?? mode
  }

  /** Whether a mode is one of the daemon profiles, the only modes a session may run in. */
  protects(mode: string | undefined): boolean {
    return mode !== undefined && Object.hasOwn(this.opts.modes, mode)
  }

  /** A mode change was asked for or reported: it revokes Full access answers for the prompt in flight. */
  modeChanged(sessionId: string): void {
    this.revisions.set(sessionId, this.revision(sessionId) + 1)
  }

  /** The adapter opened a session with these MCP servers; those it did not skip for a Codex config's server of that name stay approvable. */
  opened(sessionId: string, mcpServers: readonly McpServer[], responseMeta: unknown): void {
    // The adapter reports nothing for a session with no servers, as there is nothing to approve.
    const skipped = mcpServers.length === 0 ? [] : skippedMcpServers(responseMeta)
    // An adapter that does not report what it skipped may run a config's server under a declared name, so it gets no approval.
    if (skipped === undefined && !this.warnedUnreportedSkips) {
      this.warnedUnreportedSkips = true
      this.opts.log?.warn(
        'acp: the Codex adapter does not report skipped MCP servers, so Full access refuses every MCP tool approval; update the runtime'
      )
    }
    const declared = new Set(skipped === undefined ? [] : mcpServers.map((server) => codexServerName(server.name)))
    for (const name of skipped ?? []) declared.delete(codexServerName(name))
    const earlier = this.approvable.get(sessionId)
    this.approvable.set(sessionId, earlier ? new Set([...earlier].filter((name) => declared.has(name))) : declared)
  }

  /** Remember which server each MCP call names, for its approval request that names only the call. */
  observe(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call' || !isObject(update.rawInput)) return
    const { server, tool } = update.rawInput
    if (typeof server !== 'string' || typeof tool !== 'string') return
    let calls = this.mcpCalls.get(sessionId)
    if (!calls) this.mcpCalls.set(sessionId, (calls = new Map()))
    calls.set(update.toolCallId, server)
    for (const old of calls.keys()) {
      if (calls.size <= MAX_CALLS_PER_SESSION) break
      calls.delete(old)
    }
  }

  forget(sessionId: string): void {
    this.mcpCalls.delete(sessionId)
  }

  /** Track one prompt; returns the call that ends it. */
  beginPrompt(sessionId: string, mode: string | undefined): () => void {
    const turn = { fullAccess: mode === CODEX_FULL_ACCESS_MODE, revision: this.revision(sessionId) }
    this.turns.set(sessionId, turn)
    return () => {
      if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId)
    }
  }

  /** A Full access prompt's answer: an MCP call to a server the daemon declared is allowed once, and anything else refused. */
  permission(
    sessionId: string,
    params: RequestPermissionRequest,
    mode: string | undefined
  ): RequestPermissionResponse | undefined {
    const turn = this.turns.get(sessionId)
    if (!turn?.fullAccess) return undefined
    const server = this.approvalServer(sessionId, params)
    const approved =
      server !== undefined &&
      mode === CODEX_FULL_ACCESS_MODE &&
      turn.revision === this.revision(sessionId) &&
      this.approvable.get(sessionId)?.has(server) === true
    // Allow once, never always: a remembered answer would outlive a change of mode.
    const allow = approved ? params.options.find((option) => option.kind === 'allow_once') : undefined
    if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    this.opts.log?.debug(
      `acp: Full access refused permission request ${params.toolCall.toolCallId} on ${sessionId}${server === undefined ? '' : ` (MCP server "${server}")`}`
    )
    const reject = params.options.find((option) => option.kind === 'reject_once')
    return reject
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  /** A Full access prompt declines Codex's offer to install a skill's MCP dependencies. */
  elicitation(sessionId: string, params: CreateElicitationRequest): CreateElicitationResponse | undefined {
    if (!this.turns.get(sessionId)?.fullAccess) return undefined
    const schema = (params as { requestedSchema?: unknown }).requestedSchema
    const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : undefined
    return properties && SKILL_MCP_DEPENDENCY_FIELD in properties ? { action: 'decline' } : undefined
  }

  private daemonMode(runtimeMode: string): string {
    return this.daemonModes.get(runtimeMode) ?? `${OUTSIDE_PROFILES}${runtimeMode}`
  }

  private revision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0
  }

  /** The server of an MCP tool approval: from the call it correlates to, else from its own standalone input. */
  private approvalServer(sessionId: string, params: RequestPermissionRequest): string | undefined {
    if (!isObject(params._meta) || params._meta.is_mcp_tool_approval !== true) return undefined
    const recorded = this.mcpCalls.get(sessionId)?.get(params.toolCall.toolCallId)
    if (recorded !== undefined) return recorded
    const input = params.toolCall.rawInput
    return isObject(input) && typeof input.serverName === 'string' ? input.serverName : undefined
  }
}
