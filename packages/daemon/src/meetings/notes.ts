// A meeting's notes (meeting-notetaker.md §6): one run once its transcript is complete, retried, and the link given to its conversation.
import type { AgentMeetingsSpec } from '@agentconnect.md/protocol'
import type { MeetingNotesJob } from '../notes/meeting.js'
import { meetingNotesTitle } from '../notes/meeting.js'
import type { NotesRunResult } from '../notes/watch.js'
import {
  MEETING_NOTES_MAX_ATTEMPTS,
  type MeetingNotesRow,
  type MeetingRecord,
  type MeetingRecords
} from '../store/meetings.js'
import { MEETING_NOTES_MAX_AGE_MS, meetingNotesNotice } from './service.js'

/** How long a failed run waits before the next. */
export const MEETING_NOTES_RETRY_MS = 5 * 60_000

export interface MeetingNotesDeps {
  records(): MeetingRecords
  /** Every agent this daemon has. */
  agents(): Iterable<{ id: string }>
  /** This daemon may run the agent's work now: it holds its duty, and the agent is neither paused nor draining. */
  mayRun(agentId: string): boolean
  /** Runs may start: the daemon is not draining and the Control Plane files meeting notes (`notes-meeting-v1`) and artifacts. */
  available(): boolean
  spec(agentId: string): AgentMeetingsSpec | undefined
  /** Run the work unless one of the agent's notes runs is under way; undefined when one is (one run at a time per agent). */
  exclusive(agentId: string, work: () => Promise<void>): Promise<void> | undefined
  run(job: MeetingNotesJob): Promise<NotesRunResult>
  /** The requester's time zone, for the notes' title. */
  zoneOf(meeting: MeetingRecord): Promise<string | undefined>
  /** Whether the Control Plane takes an invite's attendees (`notes-meeting-attendees-v1`). */
  attendeesServed(): boolean
  /** Give the meeting's conversation the link, as a system turn; false when it cannot take it now. */
  notify(meeting: MeetingRecord, text: string): Promise<boolean>
  notesLink(agentId: string, artifactId: string): string
  /** The meeting's notes are written or given up, so its recording is no longer needed. */
  notesEnded?(meetingId: string): void
  now(): number
  log: { info(message: string): void; warn(message: string): void }
}

export class MeetingNotes {
  private sweeping = false

  constructor(private readonly deps: MeetingNotesDeps) {}

  /** Give owed links, then start each agent's owed runs, one at a time per agent. */
  async sweep(): Promise<void> {
    if (this.sweeping) return
    this.sweeping = true
    try {
      const agentIds = [...this.deps.agents()].map((agent) => agent.id).filter((id) => this.deps.mayRun(id))
      if (agentIds.length === 0) return
      const since = this.deps.now() - MEETING_NOTES_MAX_AGE_MS
      for (const row of await this.deps.records().linksOwed({ agentIds, since })) await this.tell(row)
      if (!this.deps.available()) return
      const owed = await this.deps.records().notesOwed({
        agentIds,
        since,
        retryBefore: this.deps.now() - MEETING_NOTES_RETRY_MS
      })
      for (const agentId of new Set(owed.map((row) => row.agentId))) {
        const started = this.deps.exclusive(agentId, () => this.drain(agentId))
        void started?.catch((error: unknown) =>
          this.deps.log.warn(`meetings: notes for agent ${agentId} failed: ${messageOf(error)}`)
        )
      }
    } finally {
      this.sweeping = false
    }
  }

  // The agent's owed runs, oldest first, while it may still run them.
  private async drain(agentId: string): Promise<void> {
    for (;;) {
      if (!this.deps.available() || !this.deps.mayRun(agentId)) return
      const now = this.deps.now()
      const [row] = await this.deps.records().notesOwed({
        agentIds: [agentId],
        since: now - MEETING_NOTES_MAX_AGE_MS,
        retryBefore: now - MEETING_NOTES_RETRY_MS
      })
      if (!row) return
      await this.runOne(row)
    }
  }

  private async runOne(row: MeetingNotesRow): Promise<void> {
    const records = this.deps.records()
    const meeting = await records.get(row.agentId, row.meetingId)
    const spec = this.deps.spec(row.agentId)
    // Notes turned off, or Meetings with them: the transcript stays until retention and no notes are filed (§8.1).
    if (!meeting || spec?.notes !== true) {
      await records.notesRan(row.meetingId, { kind: 'failed', final: true }, this.deps.now())
      this.deps.notesEnded?.(row.meetingId)
      return
    }
    const zone = await this.deps.zoneOf(meeting).catch(() => undefined)
    const job: MeetingNotesJob = {
      agentId: row.agentId,
      meeting,
      title: meetingNotesTitle(meeting, zone),
      ...(row.artifactId ? { artifactId: row.artifactId } : {}),
      ...(meeting.attendees?.length && this.deps.attendeesServed() ? { attendees: meeting.attendees } : {})
    }
    const result = await this.deps.run(job).catch((error: unknown): NotesRunResult => {
      this.deps.log.warn(`meetings: notes run for ${row.meetingId} failed: ${messageOf(error)}`)
      return false
    })
    const now = this.deps.now()
    // A failed run, or deleted notes forgotten so the next run starts new ones; the last attempt gives them up.
    if (result === false || result === 'gone') {
      await records.notesRan(row.meetingId, result === false ? { kind: 'failed' } : { kind: 'gone' }, now)
      if (row.attempts + 1 >= MEETING_NOTES_MAX_ATTEMPTS) this.deps.notesEnded?.(row.meetingId)
      return
    }
    // A refused format is final: the same transcript would meet it again.
    if (result === 'refused') {
      await records.notesRan(row.meetingId, { kind: 'failed', final: true }, now)
      this.deps.notesEnded?.(row.meetingId)
      return
    }
    await records.notesRan(row.meetingId, { kind: 'covered', artifactId: result.artifactId ?? null }, now)
    // The revision carrying the recording is ready by now, or none of this run could carry it.
    this.deps.notesEnded?.(row.meetingId)
    this.deps.log.info(`meetings: ${row.meetingId} notes ${result.artifactId ? 'written' : 'not written'}`)
    const written = await records.notes(row.meetingId)
    if (written?.artifactId && written.notifiedAt === null) await this.tell(written)
  }

  // Give the meeting's conversation the link once; a conversation that cannot take it is tried again on a later sweep.
  private async tell(row: MeetingNotesRow): Promise<void> {
    if (!row.artifactId) return
    const records = this.deps.records()
    const meeting = await records.get(row.agentId, row.meetingId)
    if (!meeting) return
    const text = meetingNotesNotice(meeting, this.deps.notesLink(row.agentId, row.artifactId))
    const accepted = await this.deps.notify(meeting, text).catch((error: unknown) => {
      this.deps.log.warn(`meetings: ${row.meetingId} notes link not delivered: ${messageOf(error)}`)
      return false
    })
    if (accepted) await records.notesNotified(row.meetingId, this.deps.now())
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
