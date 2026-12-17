// The meeting tools' session side (meeting-notetaker.md §5): who asks, who may leave, and what a call returns.
import { NOBODY, type ReadAsker, type TurnAskers } from '../assistant/place-access.js'
import type { SessionContext } from '../mcp/ops/context.js'
import { meetingCoordinateAllowed, type MeetingToolDeps } from '../mcp/ops/meetings.js'
import type { MeetingRecord } from '../store/meetings.js'
import { meetingView, type Meetings, type MeetingView } from './service.js'

export interface MeetingSessionDeps {
  meetings: Meetings
  /** The people the session's live turn speaks for, a follow-up's come-back included. */
  askers(ctx: SessionContext): Promise<TurnAskers>
  /** Whether the console user behind the asker owns the agent's organization; rejects when that cannot be answered. */
  ownsOrg(agentId: string, asker: ReadAsker): Promise<boolean>
  /** A display name for the asker, for the meeting chat line. */
  nameOf(ctx: SessionContext, asker: ReadAsker): Promise<string | undefined>
  /** The calling session's key and outward id. */
  session(ctx: SessionContext): Promise<{ key: string; id: string }>
  orgFor(agentId: string): string | undefined
}

/** Two askers are one person: the same console user, or the same member of the same bot. */
export function sameAsker(a: ReadAsker, b: ReadAsker): boolean {
  if (a.kind === 'console' || b.kind === 'console') return a.kind === b.kind && a.userId === b.userId
  return a.integrationId === b.integrationId && a.userId === b.userId
}

const STATE_HINTS: Record<MeetingRecord['state'], string> = {
  joining: 'The notetaker is starting its browser and asking to join.',
  waiting: 'The notetaker is in the waiting room; the host must admit it.',
  in_call: 'The notetaker is in the call, transcribing.',
  ended: 'The notetaker has left the meeting.',
  failed: 'The notetaker could not stay in the meeting; tell the people here the reason and what to do next.'
}

// What the notes of a meeting that ended say to the model.
function notesHint(notes: MeetingView['notes']): string[] {
  if (!notes) return []
  if (notes.state === 'written') return [`Its notes are in Notes: ${notes.link}`]
  if (notes.state === 'writing') return ['Its notes are being written; getMeeting returns their link once they are.']
  return ['No notes were written for it.']
}

/** The `meetings` port the bridge tools call, over the daemon's meetings. */
export class MeetingSessionTools implements NonNullable<MeetingToolDeps['meetings']> {
  constructor(private readonly deps: MeetingSessionDeps) {}

  offered(ctx: SessionContext): boolean {
    return meetingCoordinateAllowed(ctx.thread) && this.deps.meetings.available(ctx.agentId)
  }

  async join(ctx: SessionContext, args: { code: string; instructions?: string | undefined }): Promise<unknown> {
    // The turn's trusted person is the requester; a scheduled join's come-back reads as whoever asked for it (§5).
    const askers = await this.deps.askers(ctx).catch(() => NOBODY)
    const requester = askers.people[0]
    if (!requester)
      throw new Error(
        'joinMeeting needs a person who asked for it, and no one is behind this turn; a meeting is joined only at a person’s request.'
      )
    const requesterName = await this.deps.nameOf(ctx, requester).catch(() => undefined)
    return await this.deps.meetings.join({
      agentId: ctx.agentId,
      orgId: this.deps.orgFor(ctx.agentId),
      code: args.code,
      instructions: args.instructions,
      requester,
      requesterName,
      session: await this.deps.session(ctx)
    })
  }

  async get(ctx: SessionContext, meetingId: string): Promise<unknown> {
    const record = await this.record(ctx, meetingId)
    const notes = await this.deps.meetings.notesOf(record).catch(() => undefined)
    return { ...meetingView(record, notes), message: [STATE_HINTS[record.state], ...notesHint(notes)].join(' ') }
  }

  async leave(ctx: SessionContext, meetingId: string): Promise<unknown> {
    const record = await this.record(ctx, meetingId)
    if (record.state === 'ended' || record.state === 'failed')
      return { ...meetingView(record), message: 'The notetaker is no longer in this meeting.' }
    if (!(await this.mayLeave(ctx, record)))
      throw new Error('Only the person who asked for this notetaker or an organization owner can make it leave.')
    const left = await this.deps.meetings.leave(record)
    return { ...meetingView(left), message: STATE_HINTS[left.state] }
  }

  // The requester or an organization owner (§5).
  private async mayLeave(ctx: SessionContext, record: MeetingRecord): Promise<boolean> {
    const { people } = await this.deps.askers(ctx).catch(() => NOBODY)
    const requester = record.requester
    if (requester && people.some((person) => sameAsker(person, requester))) return true
    for (const person of people) {
      if (await this.deps.ownsOrg(ctx.agentId, person).catch(() => false)) return true
    }
    return false
  }

  private async record(ctx: SessionContext, meetingId: string): Promise<MeetingRecord> {
    const record = await this.deps.meetings.get(ctx.agentId, meetingId)
    if (!record) throw new Error(`No meeting ${meetingId} of yours; pass the meetingId joinMeeting returned.`)
    return record
  }
}
