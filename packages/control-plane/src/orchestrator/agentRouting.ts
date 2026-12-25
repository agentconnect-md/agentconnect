/**
 * `convergeAgentRouting` — re-derive every projection that BAKES IN which daemon serves an agent.
 *
 * Most of the CP resolves that per use, through `PlacementResolver`. Three things cannot: the
 * compiled hook rules the relay dispatches on, the HTTP bot's `rc/bot-assign` table, and the
 * collaboration snapshot peers are woken through. Each is computed once and pushed, so each holds
 * a member id that was true only at compile time.
 *
 * A placement move has always re-converged them (`AgentMoveService.convergeDerived`, which now
 * calls this). A DUTY change never did — and that is the gap that made "the sweep re-granted it"
 * stop short of "it heals": the agent is installed on the new member while ingress keeps arriving
 * at the old one. A holder change moves who serves the agent exactly as a placement move does, so
 * it converges through the same code rather than a second, drifting copy of it.
 *
 * Deliberately NOT here: thread affinity and `SessionMeta.daemonId`. Those are per-conversation
 * provenance that a placement move does not invalidate either; they are a separate, pre-existing
 * question (`docs/designs/k8s-daemon-pool.md` §8) and inventing an answer for the duty path alone
 * would make the two disagree.
 */
import type { AgentId, OrgId } from '../domain/ids.js'
import type { AgentRepo, IntegrationRepo } from '../persistence/ports.js'
import type { Clock, TimerHandle } from '../domain/clock.js'

/** The three pushed projections, as the narrow surface each one is used through. */
export interface RoutingProjections {
  hooks: { rebroadcastForAgent(agentId: string): Promise<void> }
  collabRoutes: { broadcast(orgIds: readonly OrgId[]): Promise<void> }
  httpBot: { syncBot(botId: string): Promise<void> }
}

export interface RoutingConvergeLog {
  warn(obj: unknown, msg?: string): void
}

/** One agent's convergence inputs: the projections are keyed by agent, org and bot respectively. */
export interface RoutingTarget {
  agentId: string
  orgId: OrgId
  /** The agent's HTTP-transport bots — an `rc/bot-assign` names its members by daemon. */
  httpBotIds: readonly string[]
}

/** The repositories that answer "which `rc/bot-assign` tables name this agent's serving daemon". */
export interface HttpBotLookupDeps {
  integrations: Pick<IntegrationRepo, 'listForAgent'>
  bots: { getUnscoped(botId: string): Promise<{ transport: string } | null> }
}

/**
 * Resolve an agent's HTTP-transport bots — the `RoutingTarget.httpBotIds` for a caller that has no
 * move bundle to read them off. Anything that changes who serves an agent needs this, so it lives
 * beside the convergence rather than being re-derived per caller.
 */
export async function httpBotIdsForAgent(deps: HttpBotLookupDeps, agentId: AgentId): Promise<string[]> {
  const httpBotIds = new Set<string>()
  for (const integration of await deps.integrations.listForAgent(agentId)) {
    const bot = await deps.bots.getUnscoped(integration.botId)
    if (bot?.transport === 'http') httpBotIds.add(integration.botId)
  }
  return [...httpBotIds]
}

/** Push all three projections for a batch: HTTP bots first, then hook rules and one snapshot. Replay backs up each push, so a failure is logged and stops no other. */
export async function convergeAgentRouting(
  deps: RoutingProjections,
  targets: readonly RoutingTarget[],
  log?: RoutingConvergeLog
): Promise<void> {
  if (targets.length === 0) return
  const attempt = async (job: string, scope: object, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (err) {
      log?.warn({ err, ...scope, job }, 'agent routing convergence deferred')
    }
  }
  const agentIdsByBot = new Map<string, string[]>()
  for (const { agentId, httpBotIds } of targets) {
    for (const botId of httpBotIds) agentIdsByBot.set(botId, [...(agentIdsByBot.get(botId) ?? []), agentId])
  }
  for (const [botId, agentIds] of agentIdsByBot) {
    await attempt(`HTTP bot ${botId}`, { agentIds }, () => deps.httpBot.syncBot(botId))
  }
  const rebroadcastHooks = async (): Promise<void> => {
    for (const { agentId } of targets) {
      await attempt('hook routes', { agentId }, () => deps.hooks.rebroadcastForAgent(agentId))
    }
  }
  const orgIds = [...new Set(targets.map((target) => target.orgId))]
  // Side by side: a hook rule can wait on a daemon's ack, and the snapshot must not wait behind it.
  await Promise.all([
    rebroadcastHooks(),
    attempt('collaboration routes', { orgIds }, () => deps.collabRoutes.broadcast(orgIds))
  ])
}

/** The duty side's entry point: coalesced and fire-and-forget, because a heartbeat or a sweep tick must not block on a push. */
export class AgentRoutingConverger {
  private readonly pending = new Set<string>()
  private timer: TimerHandle | undefined
  private stopped = false
  /** The last queued push per bot and per agent. */
  private readonly tails = new Map<string, Promise<void>>()
  private readonly projections: RoutingProjections

  constructor(
    private readonly deps: RoutingProjections & {
      agents: Pick<AgentRepo, 'listByIds'>
      integrations: Pick<IntegrationRepo, 'listForAgent'>
      bots: { getUnscoped(botId: string): Promise<{ transport: string } | null> }
      clock: Clock
      /** Coalescing window; a burst covering one agent costs one convergence. */
      delayMs: number
      log?: RoutingConvergeLog
    }
  ) {
    this.projections = {
      httpBot: { syncBot: (botId) => this.inOrder(`bot ${botId}`, () => deps.httpBot.syncBot(botId)) },
      hooks: {
        rebroadcastForAgent: (agentId) =>
          this.inOrder(`agent ${agentId}`, () => deps.hooks.rebroadcastForAgent(agentId))
      },
      collabRoutes: deps.collabRoutes
    }
  }

  /** Batches overlap, so pushes for one key run one at a time: the last one to start reads the newest state and lands last. */
  private inOrder(key: string, push: () => Promise<void>): Promise<void> {
    const run = (this.tails.get(key) ?? Promise.resolve()).then(push, push)
    this.tails.set(key, run)
    const forget = (): void => {
      if (this.tails.get(key) === run) this.tails.delete(key)
    }
    run.then(forget, forget)
    return run
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      this.deps.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
    this.pending.clear()
  }

  kick(agentIds: Iterable<string>): void {
    if (this.stopped) return
    for (const agentId of agentIds) this.pending.add(agentId)
    if (this.pending.size === 0 || this.timer !== undefined) return
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = undefined
      const agentIds = [...this.pending]
      this.pending.clear()
      void this.converge(agentIds).catch((err) =>
        this.deps.log?.warn({ err, agentIds }, 'agent routing convergence kick failed')
      )
    }, this.deps.delayMs)
  }

  /** Exported for tests; the timer path calls exactly this. */
  async converge(agentIds: readonly string[]): Promise<void> {
    const targets: RoutingTarget[] = []
    for (const agent of await this.deps.agents.listByIds(agentIds as AgentId[])) {
      const httpBotIds = await httpBotIdsForAgent(this.deps, agent.id).catch((err: unknown) => {
        this.deps.log?.warn({ err, agentId: agent.id, job: 'HTTP bot lookup' }, 'agent routing convergence deferred')
        return []
      })
      targets.push({ agentId: agent.id, orgId: agent.orgId, httpBotIds })
    }
    await convergeAgentRouting(this.projections, targets, this.deps.log)
  }
}
