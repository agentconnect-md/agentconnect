// Whether an agent's organization has Handbook learning on (organization-handbook.md §6.4), as the Control Plane last said; a session is offered the write tool only while it is.

/** How long an answer stands before a turn asks again, so a changed switch reaches a running session on its next turn. */
export const HANDBOOK_LEARNING_FRESH_MS = 15_000
/** How long a turn's start waits for the answer before it goes by the last one. */
export const HANDBOOK_LEARNING_BUDGET_MS = 1_500
/** How long an answer that learning is off stops a turn's statements before one is sent again to ask. */
export const HANDBOOK_LEARNING_RECHECK_MS = 10 * 60_000

export interface HandbookLearningDeps {
  /** The switch for one agent's organization, inside `budgetMs`; undefined from a Control Plane that does not say, and a rejection when there is no answer. */
  ask(agentId: string, budgetMs: number): Promise<boolean | undefined>
  now(): number
}

export class HandbookLearning {
  private readonly known = new Map<string, { on: boolean; at: number }>()
  private readonly asked = new Map<string, number>()
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(private readonly deps: HandbookLearningDeps) {}

  /** Take what any reply said about the switch. */
  note(agentId: string, on: boolean): void {
    this.known.set(agentId, { on, at: this.deps.now() })
  }

  /** Whether the Control Plane last said learning is on; an unanswered question counts as off. */
  on(agentId: string): boolean {
    return this.known.get(agentId)?.on === true
  }

  /** Whether it said off recently enough that a statement is not worth sending. */
  stopped(agentId: string): boolean {
    const last = this.known.get(agentId)
    return last?.on === false && this.deps.now() - last.at <= HANDBOOK_LEARNING_RECHECK_MS
  }

  /** Ask again when the last question is no longer fresh; never rejects. A failed one keeps the last answer, and one that does not say drops an earlier on. */
  refresh(agentId: string): Promise<void> {
    const pending = this.inflight.get(agentId)
    if (pending) return pending
    const at = this.asked.get(agentId)
    if (at !== undefined && this.deps.now() - at < HANDBOOK_LEARNING_FRESH_MS) return Promise.resolve()
    this.asked.set(agentId, this.deps.now())
    const asking = this.deps
      .ask(agentId, HANDBOOK_LEARNING_BUDGET_MS)
      .then((on) => {
        if (on !== undefined) this.note(agentId, on)
        else if (this.on(agentId)) this.known.delete(agentId)
      })
      .catch(() => {})
      .finally(() => this.inflight.delete(agentId))
    this.inflight.set(agentId, asking)
    return asking
  }
}
