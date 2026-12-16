// The Notes watch (notes.md §4.1): which archived conversations have gone quiet with activity their notes do not cover, per each bot's archive setting, one run at a time per agent.
import { NOTES_V1_FEATURE, type NotesSetting } from '@agentconnect.md/protocol'
import type { PlatformChannelRef, PlatformConnection } from '../platforms/contract.js'
import type { NotesConversationRow, NotesRecords } from '../store/notes-records.js'

/** How often a bot's archive is looked at. */
export const NOTES_LOOK_INTERVAL_MS = 5 * 60_000
/** Runs for the same activity before a conversation waits for its next message. */
export const NOTES_MAX_ATTEMPTS = 3
// How far before the last look a listing reaches back, since the archive is pulled minutes behind its messages.
const ARCHIVE_LAG_MS = 60 * 60_000

/** The part of a connection the watch and the run use: the listing and history ports of an archive. */
export type NotesConnection = Pick<PlatformConnection, 'listChannels' | 'getChannelInfo' | 'getUserProfile'> &
  Required<Pick<PlatformConnection, 'getChannelHistory'>> &
  Pick<PlatformConnection, 'archiveGap' | 'isArchivedConversation' | 'nameArchivedConversation' | 'notesSetting'>

/** Whether a live connection serves archived conversations through the read ports. */
export function servesArchive(conn: unknown): conn is NotesConnection {
  const c = conn as Partial<PlatformConnection> | undefined
  return typeof c?.getChannelHistory === 'function' && typeof c.isArchivedConversation === 'function'
}

/** Whether the CP serves artifacts and keeps a notes run's session and artifact to owners; an older CP would show them to the organization. */
export function notesServed(
  cp: { supportsArtifacts?(): boolean; supportsServerFeature?(feature: string): boolean } | undefined
): boolean {
  return cp?.supportsArtifacts?.() === true && cp.supportsServerFeature?.(NOTES_V1_FEATURE) === true
}

/** Whether a conversation is due: quiet for the interval, newer than its notes, and not yet failed out for this activity. */
export function notesDue(row: NotesConversationRow, now: number, quietMinutes: number): boolean {
  return (
    row.activityAt > row.coveredAt && row.activityAt <= now - quietMinutes * 60_000 && row.attempts < NOTES_MAX_ATTEMPTS
  )
}

/** One run's work: the conversation, the messages after `since` (0 for its first notes) up to its last activity. */
export interface NotesJob {
  agentId: string
  integrationId: string
  conversationId: string
  direct: boolean
  since: number
  activityAt: number
  /** The conversation's notes, where a run already published them. */
  artifactId?: string
  /** The conversation as the listing last named it, with its people. */
  ref: PlatformChannelRef
}

/** How a run ended: false on an error, `refused` when its notes were not one Markdown file, else the notes it published, if any. */
export type NotesRunResult = false | 'refused' | 'gone' | { artifactId?: string }

export interface NotesWatchDeps {
  now(): number
  /** Every agent this daemon has, with its bots. */
  agents(): Iterable<{ id: string; integrations: readonly { id: string }[] }>
  /** This daemon may run the agent's work now: it holds its duty, and the agent is neither paused nor draining. */
  mayRun(agentId: string): boolean
  /** Runs may start at all: the daemon is not draining and the Control Plane serves artifacts. */
  available(): boolean
  /** The bot's live connection where this daemon holds it. */
  connection(integrationId: string): unknown
  records: Pick<
    NotesRecords,
    'watch' | 'looked' | 'forgetWatch' | 'saw' | 'uncovered' | 'covered' | 'failed' | 'forget'
  >
  run(job: NotesJob, conn: NotesConnection): Promise<NotesRunResult>
  log: { warn(message: string): void }
}

export class NotesWatch {
  private readonly running = new Set<string>()
  // The latest listing ref of each conversation, by agent, bot and id; a restart falls back to the id and kind.
  private readonly refs = new Map<string, PlatformChannelRef>()
  private sweeping = false

  constructor(private readonly deps: NotesWatchDeps) {}

  /** One look over every watched bot whose interval has passed, then a run for each idle agent with a due conversation. */
  async sweep(): Promise<void> {
    if (this.sweeping || !this.deps.available()) return
    this.sweeping = true
    try {
      for (const agent of this.deps.agents()) {
        if (!this.deps.mayRun(agent.id)) continue
        let looked = false
        for (const integration of agent.integrations) if (await this.look(agent.id, integration.id)) looked = true
        if (looked) this.next(agent.id)
      }
    } finally {
      this.sweeping = false
    }
  }

  /** List the bot's conversations active since its last look, at most once per interval; true when it looked. */
  private async look(agentId: string, integrationId: string): Promise<boolean> {
    const conn = this.deps.connection(integrationId)
    if (!servesArchive(conn)) return false
    // A bot whose Notes are off is not watched, so turning them on again starts afresh.
    if (!notesOf(conn)) {
      await this.deps.records.forgetWatch(agentId, integrationId)
      return false
    }
    const now = this.deps.now()
    const watch = await this.deps.records.watch(agentId, integrationId, now)
    if (watch.lookedAt > 0 && now - watch.lookedAt < NOTES_LOOK_INTERVAL_MS) return false
    // The first look lists every conversation the archive holds, so conversations from before Notes came on get notes too.
    const activeSince = watch.lookedAt > 0 ? new Date(watch.lookedAt - ARCHIVE_LAG_MS).toISOString() : undefined
    try {
      const refs = await conn.listChannels({ archived: 'all', ...(activeSince ? { activeSince } : {}) })
      for (const ref of refs) {
        const at = ref.lastActivityAt ? Date.parse(ref.lastActivityAt) : NaN
        if (!ref.readOnly || !Number.isFinite(at)) continue
        this.refs.set(`${agentId}\0${integrationId}\0${ref.id}`, ref)
        await this.deps.records.saw({ agentId, integrationId, conversationId: ref.id }, ref.direct === true, at)
      }
      await this.deps.records.looked(agentId, integrationId, Math.max(now, 1))
      return true
    } catch (err) {
      this.deps.log.warn(
        `notes: listing archived conversations failed for integration ${integrationId}: ${errText(err)}`
      )
      return false
    }
  }

  /** Run other notes work of the agent, such as a meeting's, unless one of its runs is under way; undefined when one is. */
  exclusive<T>(agentId: string, work: () => Promise<T>): Promise<T> | undefined {
    if (this.running.has(agentId)) return undefined
    this.running.add(agentId)
    return work().finally(() => this.running.delete(agentId))
  }

  /** Start the agent's longest-quiet due conversation unless one of its runs is under way; the next follows a success, a retry waits for a later look. */
  private next(agentId: string): void {
    if (this.running.has(agentId)) return
    this.running.add(agentId)
    void this.drain(agentId).finally(() => this.running.delete(agentId))
  }

  private async drain(agentId: string): Promise<void> {
    for (;;) {
      const agent = [...this.deps.agents()].find((a) => a.id === agentId)
      if (!agent || !this.deps.available() || !this.deps.mayRun(agentId)) return
      const now = this.deps.now()
      const rows = await this.deps.records.uncovered(agentId)
      const held = new Set(agent.integrations.map((i) => i.id))
      // A bot whose connection is away or whose Notes are off leaves its conversations pending and does not hold up the agent's other bots.
      const notes = (id: string) => (held.has(id) ? notesOf(this.deps.connection(id)) : undefined)
      const row = rows.find((r) => {
        const setting = notes(r.integrationId)
        return setting !== undefined && notesDue(r, now, setting.quietMinutes)
      })
      if (!row) return
      const conn = this.deps.connection(row.integrationId)
      if (!servesArchive(conn)) return
      const job: NotesJob = {
        agentId,
        integrationId: row.integrationId,
        conversationId: row.conversationId,
        direct: row.direct,
        // A conversation without notes is read from its start: its first notes cover all the archive holds.
        since: row.artifactId ? row.coveredAt : 0,
        activityAt: row.activityAt,
        ref: this.refs.get(`${agentId}\0${row.integrationId}\0${row.conversationId}`) ?? {
          id: row.conversationId,
          direct: row.direct
        }
      }
      if (row.artifactId) job.artifactId = row.artifactId
      const ok = await this.deps.run(job, conn).catch((err: unknown): NotesRunResult => {
        this.deps.log.warn(`notes: run for ${row.conversationId} failed: ${errText(err)}`)
        return false
      })
      // A refused format is not retried: the conversation waits for its next activity, as after the last failed attempt.
      if (ok === 'refused') return await this.deps.records.failed(row, row.activityAt, NOTES_MAX_ATTEMPTS)
      // Deleted notes are forgotten and the activity stays uncovered, so the next run writes a new document.
      if (ok === 'gone') {
        await this.deps.records.forget(row)
        return await this.deps.records.failed(row, row.activityAt)
      }
      // First notes are always published, so a run that published none failed, however little there was to note.
      if (ok && !ok.artifactId && !row.artifactId) {
        this.deps.log.warn(`notes: run for ${row.conversationId} published no first notes`)
        return await this.deps.records.failed(row, row.activityAt)
      }
      if (ok) await this.deps.records.covered(row, row.activityAt, ok.artifactId)
      else return await this.deps.records.failed(row, row.activityAt)
    }
  }
}

/** The bot's Notes setting where its connection serves an archive with Notes on. */
function notesOf(conn: unknown): NotesSetting | undefined {
  if (!servesArchive(conn)) return undefined
  const setting = conn.notesSetting?.()
  return setting?.enabled ? setting : undefined
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
