// The daemon's answers about one meeting's approvals, shared by the pages that ask at once (google-meeting-service.md §8.5): in memory for 2 seconds, never stored.
import type { MeetingApprovalsResult } from '@agentconnect.md/protocol'
import type { Clock, TimerHandle } from '../domain/clock.js'

export const MEETING_APPROVALS_SHARED_MS = 2_000

export class MeetingApprovalReads {
  private readonly held = new Map<string, { answer: Promise<MeetingApprovalsResult>; expiry: TimerHandle }>()

  constructor(private readonly clock: Pick<Clock, 'setTimeout' | 'clearTimeout'>) {}

  /** The answer asked for less than 2 seconds ago, else a new one; a failure is shared too, so an absent daemon is not asked by every page. */
  read(key: string, ask: () => Promise<MeetingApprovalsResult>): Promise<MeetingApprovalsResult> {
    const held = this.held.get(key)
    if (held) return held.answer
    const answer = ask()
    // Let go by a timer, as nobody may ask again.
    const expiry = this.clock.setTimeout(() => this.held.delete(key), MEETING_APPROVALS_SHARED_MS)
    this.held.set(key, { answer, expiry })
    return answer
  }

  /** After a decision, the next page asks the daemon again. */
  drop(key: string): void {
    const held = this.held.get(key)
    // Its timer goes with it, or it would let go of the next answer early.
    if (held) this.clock.clearTimeout(held.expiry)
    this.held.delete(key)
  }

  /** How many meetings' answers are in memory. */
  get size(): number {
    return this.held.size
  }
}
