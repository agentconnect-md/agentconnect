// One notes run (notes.md §4.2–§4.5): a fresh headless session per run, fed what the daemon read, reported with its source and posting nowhere.
import type { NotesSource } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../messages/normalized.js'
import { notesCoordinate } from './scope.js'
import { notesPrompt, readForNotes } from './prompt.js'
import type { NotesConnection, NotesJob, NotesRunResult } from './watch.js'
import type { NotesLiveRun } from './history.js'
import {
  meetingNoTranscriptPrompt,
  meetingNotesPrompt,
  meetingNotesRunMessage,
  readMeetingForNotes,
  type MeetingNotesJob,
  type MeetingTranscriptReader
} from './meeting.js'

export interface NotesRunDeps {
  /** The platform of the bot the conversation was archived for. */
  platformOf(integrationId: string): string | undefined
  /** The platform a meeting's run is reported on. */
  meetingPlatform?(job: MeetingNotesJob): Promise<string>
  /** Where a meeting's transcript is read from. */
  meetingTranscript?: MeetingTranscriptReader
  /** Whether a meeting's notes carry its recording: the Control Plane files it, and this daemon holds one. */
  meetingRecording?(job: MeetingNotesJob): boolean
  /** Start the turn and await its end; the session's outward id arrives once it exists, null means no turn ran to its end. */
  dispatch(agentId: string, msg: NormalizedMessage, onSessionReady: (sessionId: string) => void): Promise<string | null>
  newId(): string
}

/** The message that starts a run: daemon-made, headless, on coordinates no conversation has, carrying its source. */
export function notesRunMessage(job: NotesJob, platform: string, runId: string, prompt: string, title: string) {
  const notesSource: NotesSource = {
    integrationId: job.integrationId,
    conversationId: job.conversationId,
    kind: job.direct ? 'direct' : 'group'
  }
  const msg: NormalizedMessage = {
    msgId: `notes:${runId}`,
    traceId: runId,
    source: 'system',
    platform,
    channel: `notes:${job.integrationId}`,
    thread: notesCoordinate(runId),
    sender: { id: `notes:${job.integrationId}`, name: 'Notes', isBot: false },
    text: prompt,
    initialSessionTitle: title,
    mentionedBots: [],
    isDm: false,
    trigger: 'auto',
    headless: true,
    syntheticChannel: true,
    notesSource
  }
  return msg
}

export class NotesRuns {
  // The artifact each live run's session published, by the session's outward id.
  private readonly published = new Map<string, string | undefined>()
  // Revisions a live run's session began and has not yet seen ready, by `artifactId:revision`, with the session.
  private readonly pending = new Map<string, string>()
  // Live runs' sessions whose notes the Control Plane refused as not one Markdown file.
  private readonly refused = new Set<string>()
  // Live runs' sessions told their notes no longer exist, as after an owner deleted them.
  private readonly gone = new Set<string>()
  // The notes each live run was told to fetch, by its session's outward id.
  private readonly given = new Map<string, string>()
  // What each live run reads its own conversation or meeting through, by its session's outward id.
  private readonly live = new Map<string, NotesLiveRun>()

  constructor(private readonly deps: NotesRunDeps) {}

  async run(job: NotesJob, conn: NotesConnection): Promise<NotesRunResult> {
    const platform = this.deps.platformOf(job.integrationId)
    if (!platform) return false
    const reading = await readForNotes(conn, job)
    const runId = this.deps.newId()
    const msg = notesRunMessage(job, platform, runId, notesPrompt(job, reading), `Notes: ${reading.name}`)
    return await this.dispatched(job.agentId, msg, job.artifactId, { kind: 'archive', job, conn })
  }

  /** A meeting's run over its stored transcript; with nothing transcribed it files only its recording's line, or covers nothing without one. */
  async runMeeting(job: MeetingNotesJob): Promise<NotesRunResult> {
    const read = this.deps.meetingTranscript
    if (!read || !this.deps.meetingPlatform) return false
    const reading = await readMeetingForNotes(read, job.meeting.meetingId)
    const recorded = reading.segments.length === 0 && this.deps.meetingRecording?.(job) === true
    if (reading.segments.length === 0 && !recorded) return {}
    const runId = this.deps.newId()
    const platform = await this.deps.meetingPlatform(job)
    const prompt = recorded ? meetingNoTranscriptPrompt(job) : meetingNotesPrompt(job, reading)
    const msg = meetingNotesRunMessage(job, platform, runId, prompt)
    return await this.dispatched(job.agentId, msg, job.artifactId, { kind: 'meeting', job, read })
  }

  private async dispatched(
    agentId: string,
    msg: NormalizedMessage,
    artifactId: string | undefined,
    live: NotesLiveRun
  ): Promise<NotesRunResult> {
    let sessionId: string | undefined
    try {
      const done = await this.deps.dispatch(agentId, msg, (id) => {
        sessionId = id
        this.published.set(id, undefined)
        this.live.set(id, live)
        if (artifactId) this.given.set(id, artifactId)
      })
      if (sessionId && this.refused.has(sessionId)) return 'refused'
      const published = sessionId ? this.published.get(sessionId) : undefined
      if (done === null) return false
      // A publish whose upload never completed is retried, so what it carried, such as a recording, is kept.
      if (sessionId && [...this.pending.values()].includes(sessionId)) return false
      return published ? { artifactId: published } : sessionId && this.gone.has(sessionId) ? 'gone' : {}
    } finally {
      if (sessionId) this.published.delete(sessionId)
      if (sessionId) this.refused.delete(sessionId)
      if (sessionId) this.gone.delete(sessionId)
      if (sessionId) this.given.delete(sessionId)
      if (sessionId) this.live.delete(sessionId)
      if (sessionId) for (const [key, owner] of this.pending) if (owner === sessionId) this.pending.delete(key)
    }
  }

  /** What the live run a session is reads through, else undefined: what its history read may reach. */
  runOf(sessionId: string): NotesLiveRun | undefined {
    return this.live.get(sessionId)
  }

  /** A `notes-format` refusal: final for this run, which the same document would meet again. */
  noteRefused(sessionId: string): void {
    if (this.published.has(sessionId)) this.refused.add(sessionId)
  }

  /** A `not-found` answer for the notes a live run was given: they were deleted, so the next run starts new ones. */
  noteGone(sessionId: string, artifactId: string | undefined): void {
    // Only the id the run was given: any other id a run asks for is not found too, and says nothing about its notes.
    if (artifactId !== undefined && this.given.get(sessionId) === artifactId) this.gone.add(sessionId)
  }

  /** A revision a session's publish made ready; kept only for a live notes run's session, and it settles that session's earlier pending ones. */
  notePublished(sessionId: string, artifactId: string): void {
    if (!this.published.has(sessionId)) return
    this.published.set(sessionId, artifactId)
    for (const [key, owner] of this.pending) if (owner === sessionId) this.pending.delete(key)
  }

  /** A revision a live run's session began, still uploading until its completion is noted. */
  notePending(sessionId: string, artifactId: string, revision: number): void {
    if (this.published.has(sessionId)) this.pending.set(`${artifactId}:${revision}`, sessionId)
  }

  /** A revision whose completion made it ready: the session that began it published it. */
  noteCompleted(artifactId: string, revision: number): void {
    const sessionId = this.pending.get(`${artifactId}:${revision}`)
    if (sessionId) this.notePublished(sessionId, artifactId)
  }
}
