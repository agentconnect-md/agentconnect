import { AsyncLocalStorage } from 'node:async_hooks'

// Per-agent admission, first come first served: exclusive work runs alone, and up to `sharedLimit` sessions with their own isolation prepare side by side, one preparation per session.

type Kind = 'exclusive' | 'shared'

interface Waiter {
  kind: Kind
  /** The session a shared operation prepares; two of one session never overlap. */
  sessionKey?: string
  /** Exclusive work that may run beside a stalled preparation, because it leaves the sessions' own directories alone. */
  pastStalled?: boolean
  start: () => void
  fail: (error: Error) => void
}

interface AgentLane {
  queue: Waiter[]
  runningSessions: Set<string>
  /** Running sessions past the stall limit: they still hold their own session, but no longer a shared slot. */
  stalledSessions: Set<string>
  runningExclusive: boolean
  /** Settles when the lane has no queued or running work left. */
  idle?: { promise: Promise<void>; resolve: () => void }
}

export class AgentWorkspaceScheduler {
  private readonly lanes = new Map<string, AgentLane>()

  constructor(
    private readonly sharedLimit: number,
    private readonly stallMs = Number.POSITIVE_INFINITY
  ) {}

  /** Work that needs the agent's roots to itself. Past a stalled preparation it fails, unless `pastStalled` says it leaves the sessions' own directories alone. */
  exclusive<T>(agentId: string, operation: () => Promise<T>, opts: { pastStalled?: boolean } = {}): Promise<T> {
    return this.admit(agentId, 'exclusive', undefined, operation, opts.pastStalled)
  }

  shared<T>(agentId: string, sessionKey: string, operation: () => Promise<T>): Promise<T> {
    return this.admit(agentId, 'shared', sessionKey, operation)
  }

  /** Whether the agent has queued or running workspace work. */
  busy(agentId: string): boolean {
    return this.lanes.has(agentId)
  }

  /** Settles once the agent has no queued or running workspace work. */
  async idle(agentId: string): Promise<void> {
    while (true) {
      const lane = this.lanes.get(agentId)
      if (!lane) return
      lane.idle ??= deferred()
      await lane.idle.promise
    }
  }

  /** Settles once no agent has queued or running workspace work. */
  async allIdle(): Promise<void> {
    while (this.lanes.size > 0) await Promise.all([...this.lanes.keys()].map((agentId) => this.idle(agentId)))
  }

  private admit<T>(
    agentId: string,
    kind: Kind,
    sessionKey: string | undefined,
    operation: () => Promise<T>,
    pastStalled = false
  ): Promise<T> {
    let lane = this.lanes.get(agentId)
    if (!lane) {
      lane = { queue: [], runningSessions: new Set(), stalledSessions: new Set(), runningExclusive: false }
      this.lanes.set(agentId, lane)
    }
    const admitted = lane
    // Nothing says when a stalled preparation lets go of its directory, so a retry fails now rather than wait on it unseen.
    if (sessionKey !== undefined && admitted.stalledSessions.has(sessionKey))
      return Promise.reject(new WorkspacePreparationStalledError(sessionKey, this.stallMs))
    // A queued operation starts from the settle of the one before it, so it is run in its submitter's async context instead.
    const inSubmitterContext = AsyncLocalStorage.snapshot()
    return new Promise<T>((resolve, reject) => {
      admitted.queue.push({
        kind,
        ...(sessionKey === undefined ? {} : { sessionKey }),
        pastStalled,
        fail: reject,
        start: () => {
          if (sessionKey === undefined) admitted.runningExclusive = true
          else admitted.runningSessions.add(sessionKey)
          // Started on the next microtask, as a chained tail would: callers register what they report before the work begins.
          const run = Promise.resolve().then(() => inSubmitterContext(operation))
          // A session preparation that never settles would hold its shared slot for good: past the limit it gives the slot back and fails its caller.
          const stall =
            sessionKey !== undefined && Number.isFinite(this.stallMs)
              ? setTimeout(() => {
                  admitted.stalledSessions.add(sessionKey)
                  const stalled = new WorkspacePreparationStalledError(sessionKey, this.stallMs)
                  reject(stalled)
                  const retries = admitted.queue.filter((waiter) => waiter.sessionKey === sessionKey)
                  admitted.queue = admitted.queue.filter((waiter) => waiter.sessionKey !== sessionKey)
                  for (const retry of retries) retry.fail(stalled)
                  this.pump(agentId, admitted)
                }, this.stallMs)
              : undefined
          stall?.unref?.()
          run.then(resolve, reject).finally(() => {
            clearTimeout(stall)
            if (sessionKey === undefined) admitted.runningExclusive = false
            else {
              admitted.runningSessions.delete(sessionKey)
              admitted.stalledSessions.delete(sessionKey)
            }
            this.pump(agentId, admitted)
          })
        }
      })
      this.pump(agentId, admitted)
    })
  }

  private pump(agentId: string, lane: AgentLane): void {
    let index = 0
    while (index < lane.queue.length && !lane.runningExclusive) {
      const next = lane.queue[index]!
      if (next.kind === 'exclusive' && lane.runningSessions.size - lane.stalledSessions.size > 0) break
      // A stalled preparation can still write to its session's directory, so work that may remove one fails for its caller to retry; waiting would hold every cold gate behind it.
      if (next.kind === 'exclusive' && !next.pastStalled && lane.stalledSessions.size > 0) {
        lane.queue.splice(index, 1)
        next.fail(new WorkspacePreparationStalledError([...lane.stalledSessions][0]!, this.stallMs))
        continue
      }
      if (next.kind === 'shared' && lane.runningSessions.size - lane.stalledSessions.size >= this.sharedLimit) break
      // A session's retry waits for its own stale preparation, which an aborted caller leaves running in the same directory; the sessions behind it go ahead.
      if (next.sessionKey !== undefined && lane.runningSessions.has(next.sessionKey)) {
        index++
        continue
      }
      lane.queue.splice(index, 1)
      next.start()
    }
    if (lane.queue.length === 0 && !lane.runningExclusive && lane.runningSessions.size === 0) {
      if (this.lanes.get(agentId) === lane) this.lanes.delete(agentId)
      lane.idle?.resolve()
    }
  }
}

export class WorkspacePreparationStalledError extends Error {
  constructor(sessionKey: string, stallMs: number) {
    super(`workspace preparation for ${sessionKey} did not finish within ${Math.round(stallMs / 1000)}s`)
    this.name = 'WorkspacePreparationStalledError'
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}
