// A meeting's notes while it runs (google-meeting-service.md §8.5): a page from the start, at most one revision a minute during the call, and the last text at once.
import type { MeetingSession } from '../store/meeting-service.js'

/** The shortest time between two revisions while the call runs. */
export const NOTES_REVISION_MS = 60_000
/** The title of the notes of a meeting whose name Meet does not show. */
export const NOTES_TITLE = 'Meeting'

export interface LiveNotesPort {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
  /** Have the service keep the meeting's files, which also proves the session owns the meeting; rejects when refused. */
  keep(session: MeetingSession): Promise<{ kept: boolean }>
  /** Meet's name for the meeting; undefined when it shows none. */
  title(session: MeetingSession): Promise<string | undefined>
  /** Publish one Markdown file as the meeting's notes, a new revision when they exist: its artifact id. */
  publish(session: MeetingSession, title: string, markdown: Buffer): Promise<string>
  /** The notes exist: name them on the session; false when they were named before. */
  name(session: MeetingSession, artifactId: string): Promise<boolean>
  /** Say in the conversation that asked where the notes are, once. */
  announce(session: MeetingSession, artifactId: string): Promise<void>
  log: { warn(message: string): void }
}

interface Page {
  /** One publish at a time, in the order they were asked for. */
  chain: Promise<unknown>
  publishedAt?: number
  kept?: boolean
  /** The newest text not published yet. */
  waiting?: Buffer
  timer?: unknown
  opening?: Promise<void>
}

export class LiveNotes {
  private readonly pages = new Map<string, Page>()

  constructor(private readonly port: LiveNotesPort) {}

  /** See that the page exists and that no text waits longer than it has to; what fails is tried again at the next call. */
  async ensure(session: MeetingSession): Promise<void> {
    const page = this.page(session)
    if (session.notesArtifactId) {
      if (page.waiting && page.timer === undefined)
        await this.publishWaiting(session, page, true).catch((error: unknown) => this.warn(session, error))
      return
    }
    page.opening ??= this.open(session, page)
      .catch((error: unknown) => this.warn(session, error))
      .finally(() => delete page.opening)
    await page.opening
  }

  /** Publish this text: at once, or, while the call runs, when the last revision is a minute old. */
  async save(session: MeetingSession, markdown: Buffer, inCall: boolean): Promise<{ kept: boolean }> {
    const page = this.page(session)
    if (page.opening) await page.opening
    page.waiting = markdown
    await this.publishWaiting(session, page, inCall)
    return { kept: page.kept !== false }
  }

  /** The call is over: what waits is published now. */
  async flush(session: MeetingSession): Promise<void> {
    await this.publishWaiting(session, this.page(session), false).catch((error: unknown) => this.warn(session, error))
  }

  /** Nothing more is written for this meeting during a call. */
  forget(session: MeetingSession): void {
    const page = this.pages.get(session.sessionKey)
    if (page?.timer !== undefined) this.port.clearTimeout(page.timer)
    this.pages.delete(session.sessionKey)
  }

  private page(session: MeetingSession): Page {
    let page = this.pages.get(session.sessionKey)
    if (!page) this.pages.set(session.sessionKey, (page = { chain: Promise.resolve() }))
    return page
  }

  /** An empty document, which a page has to be more than, so it starts with its title. */
  private async open(session: MeetingSession, page: Page): Promise<void> {
    const title = await this.titleOf(session)
    await this.publish(session, page, title, Buffer.from(`# ${title}\n`))
  }

  private async titleOf(session: MeetingSession): Promise<string> {
    return (await this.port.title(session).catch(() => undefined))?.trim() || NOTES_TITLE
  }

  /** Publish what waits; with `inCall`, set a timer instead while the last revision is less than a minute old. */
  private publishWaiting(session: MeetingSession, page: Page, inCall: boolean): Promise<void> {
    const run = page.chain
      .catch(() => undefined)
      .then(async () => {
        const markdown = page.waiting
        if (!markdown) return
        // Judged here, since a revision may have been on its way when this one was asked for.
        const wait =
          inCall && page.publishedAt !== undefined ? page.publishedAt + NOTES_REVISION_MS - this.port.now() : 0
        if (wait > 0) {
          page.timer ??= this.port.setTimeout(() => {
            delete page.timer
            void this.publishWaiting(session, page, true).catch((error: unknown) => this.warn(session, error))
          }, wait)
          return
        }
        if (page.timer !== undefined) this.port.clearTimeout(page.timer)
        delete page.timer
        await this.publish(session, page, await this.titleOf(session), markdown)
        // A text saved meanwhile is newer and waits for its own turn.
        if (page.waiting === markdown) delete page.waiting
      })
    page.chain = run
    return run
  }

  private async publish(session: MeetingSession, page: Page, title: string, markdown: Buffer): Promise<void> {
    // Before anything is published, so a session that does not own the meeting files nothing (§8.4).
    page.kept ??= (await this.port.keep(session)).kept
    const artifactId = await this.port.publish(session, title, markdown)
    page.publishedAt = this.port.now()
    if (await this.port.name(session, artifactId))
      await this.port.announce(session, artifactId).catch((error: unknown) => this.warn(session, error))
  }

  private warn(session: MeetingSession, error: unknown): void {
    this.port.log.warn(
      `meetings: the notes of meeting ${session.meetingId} were not published: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}
