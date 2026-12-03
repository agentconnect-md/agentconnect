/**
 * Session-visibility gate push (docs/designs/session-visibility.md §5.1).
 *
 * Console read gates alone do not contain private content: managed memory is
 * agent-scoped and shared across users, so a private turn distilled into agent
 * memory would resurface to anyone who can view the agent. The daemon therefore
 * runs a per-session capture gate, and the CP — the authority on effective
 * visibility (§4.3 changes, §4.5 settlements and cascades) — pushes the single
 * privacy bit that drives it. This is control signaling, not content.
 *
 * Durability is the whole design problem. The WS correlator retransmits only
 * within one live connection and rejects everything on socket close, so a live
 * push alone would leave a change unapplied across a reconnect. Two mechanisms
 * close that:
 *
 *  - **`visibilityRev`** — a durable per-session counter bumped in the same
 *    transaction as every visibility change. It orders competing deliveries, so
 *    at-least-once is safe: the daemon acks a stale revision `superseded`
 *    instead of erroring, and `visibilityAckedRev` records what actually landed.
 *  - **The register-time snapshot** (`replayTo`) — the full current gate set for
 *    a (re)connecting daemon's sessions. This is load-bearing, not a nicety: it
 *    is what makes a push lost to a dropped socket eventually converge.
 *
 * Both are best-effort at the moment of the call. A daemon that is offline,
 * unplaced, or too old to know the frame simply does not ack — the §4.3 endpoint
 * reports the tighten as `pending` until it does, and the daemon meanwhile fails
 * closed (unknown gate state ⇒ capture excluded).
 */
import { PLACEMENT_ONLY, type PlacementResolver } from './placementResolver.js'
import { servedAgents, type DutyHeldAgentReader } from './servedAgents.js'
import {
  SESSION_VISIBILITY_FEATURE,
  SLACK_SESSION_AUDIENCE_FEATURE,
  type SessionVisibilityPush
} from '@agentconnect.md/protocol'
import type {
  AgentRepo,
  CronRepo,
  SessionMetaRecord,
  SessionRepo,
  SessionVisibilityState
} from '../persistence/ports.js'
import { CronId, DaemonId, SessionId, type AgentId, type OrgId } from '../domain/ids.js'
import { sharedMemoryExcluded, wireVisibility } from '../domain/session-visibility.js'
import { systemClock, type Clock } from '../domain/clock.js'
import { ConnectionClosed, type ConnectionRegistry } from '../ws/registry.js'
import { NoConnection, type ControlSender } from './outbound.js'

/** Entries per snapshot frame. The schema caps at 1000; stay well under the
 *  256 KiB frame ceiling. */
export const SNAPSHOT_CHUNK = 500
/** How long to wait before resuming a replay that stalled — i.e. one where the
 *  unacknowledged set stopped shrinking because new changes are landing as fast
 *  as we ack them. A pause, never an abandonment: the remaining gates are known
 *  to be stale, and `replayTo` otherwise only runs on register, which a daemon
 *  that stays connected may not do again for a long time. */
const REPLAY_RETRY_MS = 30_000

export interface VisibilityPushDeps {
  /** `cron` tells a `schedule` row's gate; absent pushes every such row as excluded. */
  repos: { session: SessionRepo; agent: AgentRepo; cron?: Pick<CronRepo, 'get'> }
  control: ControlSender
  connReg: ConnectionRegistry
  /** Resolves the member that serves each session's agent. Absent ⇒ placement alone. */
  placement?: Pick<PlacementResolver, 'servingDaemon'>
  /** The inverse read the replay pages by — which agents a member serves. Absent ⇒ placement
   *  alone, which is the pre-duty behavior. */
  duties?: DutyHeldAgentReader
  clock?: Clock
  log?: { warn(obj: unknown, msg?: string): void }
}

function toPush(s: SessionMetaRecord, scheduleEveryone: boolean): SessionVisibilityPush {
  return {
    sessionId: s.id,
    // The gate is keyed by (agent, ACP session id) on the daemon: ACP ids are
    // runtime-local, so the id alone would answer for a colliding neighbour.
    agentId: s.agentId,
    visibility: wireVisibility(s.visibility, scheduleEveryone),
    // An `external` session captures like `org`; a `private` or `editors` one excludes memory, and a `schedule` one unless set to Everyone (session-visibility.md §5.1, §4.6).
    sharedMemoryExcluded: sharedMemoryExcluded(s.visibility, scheduleEveryone),
    visibilityRev: s.visibilityRev
  }
}

export class SessionVisibilityPushService {
  /** daemonId → pending resume of a replay that stalled (see `scheduleRetry`). */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  /** Resumed replays already running — awaited by `settle()` so shutdown cannot
   *  disconnect the database underneath one that has already fired. */
  private readonly inFlight = new Set<Promise<void>>()
  private stopped = false

  constructor(private readonly deps: VisibilityPushDeps) {}

  /** Stop scheduling and drop pending resumes (shutdown / test teardown). A run
   *  already in progress observes the flag at its next page boundary. */
  stop(): void {
    this.stopped = true
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
  }

  /** Wait for any already-fired resume to finish — the shutdown counterpart to
   *  `stop()`, so Prisma is not disconnected mid-query. */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.inFlight])
  }

  /**
   * A daemon can only be pushed to if it is connected AND advertises the
   * feature. An older daemon would fail to decode the frame and NAK
   * `UNKNOWN_FRAME`, which the correlator surfaces as a rejection — feature
   * gating keeps that off the §4.3 endpoint's pending/applied bookkeeping.
   */
  /** Absent (tests / no pool) ⇒ placement alone, which is the pre-duty behavior. */
  private placement(): Pick<PlacementResolver, 'servingDaemon'> {
    return this.deps.placement ?? PLACEMENT_ONLY
  }

  /** The agents this member serves — `pinned-to-me ∪ duties I hold`, the inverse of the resolver
   *  the live push uses, so a replay covers exactly the sessions that member can capture from. */
  private async servedAgentIds(daemonId: DaemonId): Promise<string[]> {
    const { agents } = await servedAgents(daemonId, {
      agents: this.deps.repos.agent,
      ...(this.deps.duties ? { duties: this.deps.duties } : {}),
      now: new Date((this.deps.clock ?? systemClock).now())
    })
    return agents.map((agent) => agent.id as string)
  }

  private supports(daemonId: string): boolean {
    const c = this.deps.connReg.get(daemonId)
    return c?.capabilities?.features?.includes(SESSION_VISIBILITY_FEATURE) ?? false
  }

  private supportsExternal(daemonId: string): boolean {
    const c = this.deps.connReg.get(daemonId)
    return c?.capabilities?.features?.includes(SLACK_SESSION_AUDIENCE_FEATURE) ?? false
  }

  /**
   * Push the current gate state for these sessions to whichever daemons run
   * them, recording each ack. Descendants of a cascade legitimately live on
   * different daemons, so placement is resolved per row — via the AGENT (1 agent
   * : 1 machine), not `SessionMeta.daemonId`, which is provenance and may lag a
   * move.
   */
  async notifySessions(sessions: SessionMetaRecord[]): Promise<void> {
    // Resolved, not read: a pool agent's gate belongs on whichever member holds it, and
    // `agent.daemonId` names no machine for one — the whole session set would silently skip.
    const byAgent = new Map<string, string | null>()
    // A `schedule` row's gate is its schedule's setting now, read once per schedule per call.
    const everyone = new Map<string, Promise<boolean>>()
    const scheduleEveryone = (s: SessionMetaRecord): Promise<boolean> => {
      if (s.visibility !== 'schedule' || !s.cronId || !this.deps.repos.cron) return Promise.resolve(false)
      const key = `${s.orgId}\u0000${s.cronId}`
      let read = everyone.get(key)
      if (!read) {
        read = this.deps.repos.cron.get(s.orgId, CronId(s.cronId)).then(
          (cron) => cron?.visibility === 'org',
          () => false
        )
        everyone.set(key, read)
      }
      return read
    }
    for (const s of sessions) {
      if (!byAgent.has(s.agentId)) {
        const agent = await this.deps.repos.agent.getUnscoped(s.agentId)
        byAgent.set(s.agentId, agent ? await this.placement().servingDaemon(agent) : null)
      }
      const daemonId = byAgent.get(s.agentId)
      if (!daemonId || !this.supports(daemonId) || (s.externalProvider != null && !this.supportsExternal(daemonId))) {
        continue
      }
      try {
        const ok = await this.deps.control.sessionVisibility(daemonId, s.orgId, toPush(s, await scheduleEveryone(s)))
        await this.deps.repos.session.recordVisibilityAck(SessionId(ok.sessionId), ok.visibilityRev)
      } catch (err) {
        if (err instanceof NoConnection) continue // offline → the register snapshot carries it
        this.deps.log?.warn(
          { sessionId: s.id, daemonId, err: (err as Error).message },
          'session visibility push failed'
        )
      }
    }
  }

  /** Push a schedule's Everyone↔Selected switch to its unacknowledged runs in register-replay-sized frames; a missed one converges at register (§4.6). */
  async notifySchedule(orgId: OrgId, cronId: string): Promise<void> {
    const serving = new Map<string, string | null>()
    const daemonFor = async (agentId: AgentId): Promise<string | null> => {
      if (!serving.has(agentId)) {
        const agent = await this.deps.repos.agent.getUnscoped(agentId)
        const daemonId = agent ? await this.placement().servingDaemon(agent) : null
        serving.set(agentId, daemonId && this.supports(daemonId) ? daemonId : null)
      }
      return serving.get(agentId) ?? null
    }
    let afterId: string | undefined
    for (;;) {
      if (this.stopped) return
      const page = await this.deps.repos.session.scheduleVisibilityPage(orgId, cronId, SNAPSHOT_CHUNK, afterId)
      if (page.length === 0) return
      const byDaemon = new Map<string, SessionVisibilityState[]>()
      for (const entry of page) {
        const daemonId = await daemonFor(entry.agentId)
        if (!daemonId) continue
        byDaemon.set(daemonId, [...(byDaemon.get(daemonId) ?? []), entry])
      }
      for (const [daemonId, entries] of byDaemon) await this.sendSnapshotChunk(DaemonId(daemonId), entries)
      if (page.length < SNAPSHOT_CHUNK) return
      afterId = page.at(-1)!.sessionId
    }
  }

  /**
   * Replay the whole gate set to a (re)connecting daemon. Idempotent by
   * revision, so it runs on EVERY register: reconnect is convergence, not
   * replay. Failure is swallowed — the next register tries again.
   */
  async replayTo(daemonId: DaemonId): Promise<void> {
    this.cancelRetry(daemonId)
    if (this.stopped || !this.supports(daemonId)) return
    try {
      await this.replayPages(daemonId)
    } catch (err) {
      // A repo read can reject outside `sendSnapshotChunk`'s catch. Abandoning
      // here would strand exactly the gates we know are stale, so treat it like
      // any other non-convergence: resume shortly.
      this.deps.log?.warn({ daemonId, err: (err as Error).message }, 'session visibility replay failed')
      this.scheduleRetry(daemonId, 'failed')
    }
  }

  /**
   * TWO phases, because one watermark cannot answer both questions.
   *
   * The unacked phase converges what the CP knows is outstanding; the private phase converges what
   * it cannot know, because `visibilityAckedRev` is per SESSION and not per daemon — once duty can
   * move a session's server, an ack from the previous holder marks a gate "delivered" to a member
   * that never saw it. The second phase runs only if the first drained normally; an abort already
   * armed a resume that redoes both.
   */
  private async replayPages(daemonId: DaemonId): Promise<void> {
    const includeExternal = this.supportsExternal(daemonId)
    // What phase 1 already put on the wire, so phase 2 re-sends only what it did not cover.
    const sent = new Set<string>()
    if (!(await this.replayUnackedPages(daemonId, includeExternal, sent))) return
    await this.replayPrivatePages(daemonId, includeExternal, sent)
  }

  /**
   * Page until nothing is left unacknowledged. Ordering alone is not enough:
   * with more unacked rows than one page holds, a single pass would ack the
   * first page and leave the rest carrying a stale gate until some LATER
   * register — which, for a daemon that stays connected, may never come.
   *
   * Bounded by PROGRESS, not by a round count: each page acks its entries, so
   * the unacknowledged set strictly shrinks and the loop ends. A fixed cap would
   * instead walk away from gates we KNOW are stale, which is the privacy gap
   * this replay exists to close.
   *
   * Returns whether it drained rather than aborted — false means a resume is armed, or the daemon
   * is gone and its next register starts over.
   */
  private async replayUnackedPages(daemonId: DaemonId, includeExternal: boolean, sent: Set<string>): Promise<boolean> {
    let previousUnacked = Number.POSITIVE_INFINITY
    for (;;) {
      if (this.stopped) return false // shutdown: the next process converges on register
      // Re-resolved each round: a duty granted mid-replay widens the set the very next page.
      const agentIds = await this.servedAgentIds(daemonId)
      const page = await this.deps.repos.session.visibilitySnapshotForAgents(agentIds, SNAPSHOT_CHUNK, includeExternal)
      if (page.length === 0) return true
      const outcome = await this.sendSnapshotChunk(daemonId, page)
      if (outcome === 'sent') for (const entry of page) sent.add(entry.sessionId)
      if (outcome === 'gone') return false // disconnected: its next register replays
      if (outcome === 'retry') {
        // Still connected, but this page did not land. Nothing else is coming
        // back for the tail on its own, so resume it ourselves.
        this.scheduleRetry(daemonId, 'failed')
        return false
      }
      if (page.length < SNAPSHOT_CHUNK) return true // the page was not full: nothing behind it
      const unacked = await this.deps.repos.session.countUnackedVisibilityForAgents(agentIds, includeExternal)
      if (unacked === 0) return true
      if (unacked >= previousUnacked) {
        // Not converging — new changes are arriving at least as fast as we ack.
        // Yield and resume rather than spin, and rather than leave it to chance.
        this.scheduleRetry(daemonId, unacked)
        return false
      }
      previousUnacked = unacked
    }
  }

  /**
   * Re-send every currently-private gate of the served agents, cursored and blind to the ack
   * watermark.
   *
   * A member that never heard of a session already fails closed, so the only way capture reopens is
   * a stale NON-private gate left over from an earlier hold — and duty revocation deliberately
   * preserves that local state. So the set that has to land is exactly the private one, which is
   * the explicitly-reclassified minority rather than every session ever recorded. Idempotent by
   * revision on the daemon: a member that already holds the gate answers `superseded`.
   */
  private async replayPrivatePages(daemonId: DaemonId, includeExternal: boolean, sent: Set<string>): Promise<void> {
    let afterId: string | undefined
    for (;;) {
      if (this.stopped) return
      const agentIds = await this.servedAgentIds(daemonId)
      const page = await this.deps.repos.session.privateVisibilityPage(
        agentIds,
        SNAPSHOT_CHUNK,
        includeExternal,
        afterId
      )
      if (page.length === 0) return
      // Filter AFTER the page is in hand: the cursor walks raw rows, so a page covered entirely by
      // phase 1 still advances it instead of stalling the walk.
      const fresh = page.filter((entry) => !sent.has(entry.sessionId))
      if (fresh.length > 0) {
        const outcome = await this.sendSnapshotChunk(daemonId, fresh)
        if (outcome === 'gone') return
        if (outcome === 'retry') {
          this.scheduleRetry(daemonId, 'failed')
          return
        }
      }
      if (page.length < SNAPSHOT_CHUNK) return
      afterId = page.at(-1)!.sessionId // keyset on the id this page ordered by
    }
  }

  /** Resume a stalled or failed replay later. One outstanding timer per daemon;
   *  unref'd so it never holds the process open, cancelled by the next
   *  `replayTo`, and never armed once `stop()` has run. The resumed run is
   *  tracked so `settle()` can await it during shutdown. */
  private scheduleRetry(daemonId: DaemonId, unacked: number | 'failed'): void {
    if (this.stopped) return
    this.deps.log?.warn(
      { daemonId, unacked, retryMs: REPLAY_RETRY_MS },
      'session visibility replay incomplete — resuming shortly'
    )
    if (this.retries.has(daemonId)) return
    const timer = setTimeout(() => {
      this.retries.delete(daemonId)
      // `replayTo` handles its own failures, but keep the promise observed and
      // tracked: an unhandled rejection here would be invisible, and shutdown
      // must be able to wait for a run that has already fired.
      const run = this.replayTo(daemonId).catch(() => {})
      this.inFlight.add(run)
      void run.finally(() => this.inFlight.delete(run))
    }, REPLAY_RETRY_MS)
    timer.unref?.()
    this.retries.set(daemonId, timer)
  }

  private cancelRetry(daemonId: DaemonId): void {
    const timer = this.retries.get(daemonId)
    if (timer) {
      clearTimeout(timer)
      this.retries.delete(daemonId)
    }
  }

  /**
   * One snapshot frame + its acks.
   *
   *  - `sent` — delivered and recorded; keep paging.
   *  - `gone` — the daemon disconnected. Its next register replays from scratch,
   *    so a timer here would be redundant.
   *  - `retry` — anything else: a correlator timeout, a refused ack, or a
   *    failure recording the acks. The daemon is still connected, so nothing
   *    else will come back for the tail — the caller must schedule a resume.
   *    Collapsing these into `gone` was how a known-stale tail got stranded.
   */
  private async sendSnapshotChunk(
    daemonId: DaemonId,
    chunk: SessionVisibilityState[]
  ): Promise<'sent' | 'gone' | 'retry'> {
    const byOrg = new Map<string, SessionVisibilityState[]>()
    for (const entry of chunk) {
      const entries = byOrg.get(entry.orgId) ?? []
      entries.push(entry)
      byOrg.set(entry.orgId, entries)
    }
    for (const [orgId, entries] of byOrg) {
      try {
        const payload = entries.map(({ orgId: _orgId, scheduleEveryone, ...entry }) => ({
          ...entry,
          visibility: wireVisibility(entry.visibility, scheduleEveryone)
        }))
        const ack = await this.deps.control.sessionVisibilitySnapshot(daemonId, orgId, payload)
        if (!ack.ok) {
          this.deps.log?.warn({ daemonId, orgId, reason: ack.reason }, 'session visibility snapshot rejected')
          return 'retry'
        }
        for (const entry of entries) {
          await this.deps.repos.session.recordVisibilityAck(entry.sessionId, entry.visibilityRev)
        }
      } catch (err) {
        if (err instanceof NoConnection || err instanceof ConnectionClosed) return 'gone'
        this.deps.log?.warn({ daemonId, orgId, err: (err as Error).message }, 'session visibility snapshot failed')
        return 'retry'
      }
    }
    return 'sent'
  }

  /**
   * Has every affected daemon applied this change (§5.1)? The memory boundary
   * takes effect at ACK, so the §4.3 endpoint reports `pending` until then.
   *
   * A row still on its initial §4.2 classification (`visibilitySource ===
   * 'default'`, revision 0) has no cutover in flight: nothing was pushed at
   * ingest (the daemon classified the turn locally — layer 1 — or fails
   * closed), so its `-1` watermark is bookkeeping that converges at the next
   * register replay, not a pending change. Once a policy transition bumps that
   * row's revision, it must wait for the daemon ACK like every other cutover.
   *
   * Only an UNPLACED agent counts as vacuously applied: nothing is running it,
   * so nothing can capture. A placed daemon that is merely offline is still
   * `pending` — daemons keep serving established sessions while the CP is down
   * (that graceful degradation is the whole point of the edge), so its gate may
   * genuinely still be `org`. Claiming `applied` there would promise a boundary
   * that is not in force; it converges when the daemon reconnects and replays.
   */
  async isApplied(sessions: SessionMetaRecord[]): Promise<boolean> {
    for (const s of sessions) {
      if (s.visibilitySource === 'default' && s.visibilityRev === 0) continue // initial classification — nothing staged
      if (s.visibilityAckedRev >= s.visibilityRev) continue
      const agent = await this.deps.repos.agent.getUnscoped(s.agentId)
      // Nothing SERVING it ⇒ nothing to stop. Placement alone would read a held pool agent as
      // unplaced and call a pending cutover vacuously applied.
      if (!agent || !(await this.placement().servingDaemon(agent))) continue
      return false
    }
    return true
  }
}

/** How much of a subtree one cutover-state read evaluates. A subtree larger than
 *  this reports `pending` rather than claiming a cutover it did not verify. */
const SUBTREE_LIMIT = 500

/**
 * The §4.3 cutover state for a session AND everything a tightening cascade would
 * have rewritten under it. The root's daemon acking first must not flip the UI to
 * `applied` while a descendant's daemon is still behind — the descendant holds
 * text copied from the root, and its capture is exactly what the change was for.
 */
export async function visibilityStateOf(
  push: SessionVisibilityPushService | undefined,
  repos: { session: SessionRepo },
  sessionIds: SessionId[]
): Promise<'pending' | 'applied'> {
  if (!push) return 'applied'
  const rows = new Map<string, SessionMetaRecord>()
  for (const id of sessionIds) {
    // One over the cap: if the extra row exists the subtree is larger than we
    // will evaluate, and an unseen descendant may still be behind — so the
    // honest answer is `pending`, not an `applied` based on a partial read.
    const page = await repos.session.visibilitySubtree(id, SUBTREE_LIMIT + 1)
    if (page.length > SUBTREE_LIMIT) return 'pending'
    for (const row of page) rows.set(row.id, row)
  }
  return (await push.isApplied([...rows.values()])) ? 'applied' : 'pending'
}
