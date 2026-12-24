// The daemon's answers about one meeting's approvals, shared by the pages that ask at once (google-meeting-service.md §8.5): in memory for 2 seconds, never stored.
import type { MeetingApprovalsResult } from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'

export const MEETING_APPROVALS_SHARED_MS = 2_000

export class MeetingApprovalReads {
  private readonly held = new Map<string, { at: number; answer: Promise<MeetingApprovalsResult> }>()

  constructor(private readonly clock: Pick<Clock, 'now'>) {}

  /** The answer asked for less than 2 seconds ago, else a new one; a failure is shared too, so an absent daemon is not asked by every page. */
  read(key: string, ask: () => Promise<MeetingApprovalsResult>): Promise<MeetingApprovalsResult> {
    const now = this.clock.now()
    for (const [other, { at }] of this.held) if (now - at >= MEETING_APPROVALS_SHARED_MS) this.held.delete(other)
    const held = this.held.get(key)
    if (held) return held.answer
    const answer = ask()
    this.held.set(key, { at: now, answer })
    return answer
  }

  /** After a decision, the next page asks the daemon again. */
  drop(key: string): void {
    this.held.delete(key)
  }
}
