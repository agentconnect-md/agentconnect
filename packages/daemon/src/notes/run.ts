// One notes run (notes.md §4.2–§4.5): a fresh headless session per run, fed what the daemon read, reported with its source and posting nowhere.
import type { NotesSource } from '@agentconnect.md/protocol'
import type { NormalizedMessage } from '../messages/normalized.js'
import { notesCoordinate } from './scope.js'
import { notesPrompt, readForNotes } from './prompt.js'
import type { NotesConnection, NotesJob, NotesRunResult } from './watch.js'

export interface NotesRunDeps {
  /** The platform of the bot the conversation was archived for. */
  platformOf(integrationId: string): string | undefined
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
  // Live runs' sessions whose notes the Control Plane refused as not one Markdown file.
  private readonly refused = new Set<string>()
  // Live runs' sessions told their notes no longer exist, as after an owner deleted them.
  private readonly gone = new Set<string>()
  // The notes each live run was told to fetch, by its session's outward id.
  private readonly given = new Map<string, string>()
  // The job and connection each live run reads its own conversation through, by its session's outward id.
  private readonly live = new Map<string, { job: NotesJob; conn: NotesConnection }>()

  constructor(private readonly deps: NotesRunDeps) {}

  async run(job: NotesJob, conn: NotesConnection): Promise<NotesRunResult> {
    const platform = this.deps.platformOf(job.integrationId)
    if (!platform) return false
    const reading = await readForNotes(conn, job)
    const runId = this.deps.newId()
    const msg = notesRunMessage(job, platform, runId, notesPrompt(job, reading), `Notes: ${reading.name}`)
    let sessionId: string | undefined
    try {
      const done = await this.deps.dispatch(job.agentId, msg, (id) => {
        sessionId = id
        this.published.set(id, undefined)
        this.live.set(id, { job, conn })
        if (job.artifactId) this.given.set(id, job.artifactId)
      })
      if (sessionId && this.refused.has(sessionId)) return 'refused'
      const artifactId = sessionId ? this.published.get(sessionId) : undefined
      if (done === null) return false
      return artifactId ? { artifactId } : sessionId && this.gone.has(sessionId) ? 'gone' : {}
    } finally {
      if (sessionId) this.published.delete(sessionId)
      if (sessionId) this.refused.delete(sessionId)
      if (sessionId) this.gone.delete(sessionId)
      if (sessionId) this.given.delete(sessionId)
      if (sessionId) this.live.delete(sessionId)
    }
  }

  /** The job and connection of the live run a session is, else undefined: what its history read may reach. */
  runOf(sessionId: string): { job: NotesJob; conn: NotesConnection } | undefined {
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

  /** An artifact a session published; kept only for a live notes run's session. */
  notePublished(sessionId: string, artifactId: string): void {
    if (this.published.has(sessionId)) this.published.set(sessionId, artifactId)
  }
}
