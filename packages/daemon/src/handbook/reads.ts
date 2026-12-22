// The daemon's half of the Handbook read side (organization-handbook.md §5): a session's audience, what its standing context gets, and what the knowledge tools answer.
import type {
  HandbookAudience,
  HandbookMapOk,
  HandbookMapReq,
  HandbookSearchLine,
  HandbookTopicOk
} from '@agentconnect.md/protocol'
import type { Clock } from '@agentconnect.md/connection'
import type { PlaceAudience } from '../memory/layers.js'
import { CHANNELS_FILE, ORGANIZATION_FILE } from '../memory/organization-files.js'
import { recordSummary } from '../memory/organization-record.js'

/** How long a session start waits for the Handbook before it starts without it. */
export const HANDBOOK_STANDING_BUDGET_MS = 1_500
/** How long one agent's answer is kept, so sessions that start together ask once. */
export const HANDBOOK_STANDING_CACHE_MS = 60_000
const MAX_CACHED = 1024

/** The two core entries every agent gets a line for among members (§5.1); People is never one of them. */
export const HANDBOOK_CORE_FILES = [ORGANIZATION_FILE, CHANNELS_FILE] as const
export type HandbookCoreFile = (typeof HANDBOOK_CORE_FILES)[number]

const CORE_LABELS: Record<HandbookCoreFile, string> = { 'organization.md': 'About', 'channels.md': 'Channels' }

/** A conversation's audience as the Handbook frames state it, by People's rule (§5.1): outsiders when known, unknown until a platform confirms it or when it cannot be read. */
export function handbookAudienceOf(audience: PlaceAudience | undefined): HandbookAudience {
  if (!audience) return 'unknown'
  if (audience.external) return 'outsiders'
  return audience.confirmed === true ? 'members' : 'unknown'
}

/** What a session's standing context gets from the Handbook: the core entries' lines, and the map as the Control Plane rendered it. */
export interface HandbookStanding {
  core: string[]
  map: string
}

/** One core entry's line, in the shape the map's lines have. */
export function handbookCoreLine(file: HandbookCoreFile, content: string): string {
  return `- ${CORE_LABELS[file]}: ${recordSummary(file, content)}`
}

export interface HandbookStandingDeps {
  /** The rendered map for one agent, inside `budgetMs`; rejects when the Control Plane is out of reach or does not serve it. */
  map(req: HandbookMapReq, budgetMs: number): Promise<HandbookMapOk>
  /** One core entry's text for an agent whose memory does not carry the record; rejects with `SCOPE_DENIED` where the Control Plane refuses the read. */
  core(agentId: string, file: HandbookCoreFile): Promise<string>
  clock: Pick<Clock, 'now' | 'setTimeout' | 'clearTimeout'>
  log(message: string): void
}

type Settled<T> = { ok: true; value: T } | { ok: false; reason: string }

/** The core entries' lines that could be read, why one could not when that was an outage, and the entries the Control Plane refused. */
interface CoreLines {
  lines: string[]
  reason?: string
  refused: { label: string; why: string }[]
}

/** Whether a refusal is the Control Plane's answer rather than an outage: the entry is not this agent's to read. */
function refused(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'SCOPE_DENIED'
}

/** The Control Plane's own words for a refusal, as one short log line. */
function refusalOf(err: unknown): string {
  const said = err instanceof Error ? err.message.replace(/\s+/g, ' ').trim() : ''
  return said ? said.slice(0, 160) : 'SCOPE_DENIED'
}

/** Why a read failed, as a log may say it: an error's code or name, never its message. */
function reasonOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : err instanceof Error ? err.name : 'unknown'
}

/** The Handbook's part of a fresh session's standing context; never rejects and never waits past its budget. */
export class HandbookStandingSource {
  private readonly cache = new Map<string, { at: number; standing: HandbookStanding | undefined }>()
  private readonly inflight = new Map<string, Promise<HandbookStanding | undefined>>()
  private readonly failing = new Set<string>()
  private readonly refusedSaid = new Set<string>()

  constructor(private readonly deps: HandbookStandingDeps) {}

  /** The lines and the map for one agent and audience; undefined when there is nothing to add. `core` asks for About's and Channels' lines too. */
  standing(agentId: string, audience: HandbookAudience, core: boolean): Promise<HandbookStanding | undefined> {
    const key = `${agentId}\u001f${audience}\u001f${core ? 1 : 0}`
    const hit = this.cache.get(key)
    if (hit && this.deps.clock.now() - hit.at < HANDBOOK_STANDING_CACHE_MS) return Promise.resolve(hit.standing)
    let pending = this.inflight.get(key)
    if (!pending) {
      pending = this.read(agentId, audience, core, key).finally(() => this.inflight.delete(key))
      this.inflight.set(key, pending)
    }
    return pending
  }

  private async read(
    agentId: string,
    audience: HandbookAudience,
    core: boolean,
    key: string
  ): Promise<HandbookStanding | undefined> {
    const [map, lines] = await Promise.all([
      this.within(this.deps.map({ agentId, audience }, HANDBOOK_STANDING_BUDGET_MS)),
      // The extension to every agent holds only among the organization's members (§5.1).
      core && audience === 'members' ? this.coreLines(agentId) : Promise.resolve<CoreLines | undefined>(undefined)
    ])
    const coreLines = lines?.lines ?? []
    // An outage answers nothing, so it neither repeats a refusal nor clears one already said.
    if (lines && (lines.refused.length || lines.reason === undefined)) this.sayRefused(agentId, lines.refused)
    // Only a members' conversation is given the map, whatever a Control Plane answers for another audience.
    const text = map.ok && audience === 'members' && !map.value.withheld ? map.value.text.trim() : ''
    const standing = text || coreLines.length ? { core: coreLines, map: text } : undefined
    const reason = map.ok ? lines?.reason : map.reason
    if (reason === undefined) {
      this.failing.delete(agentId)
      this.cache.delete(key)
      this.cache.set(key, { at: this.deps.clock.now(), standing })
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!)
    } else if (!this.failing.has(agentId)) {
      // Said once per agent until a read succeeds again: the session has started without it either way.
      this.failing.add(agentId)
      this.deps.log(`handbook: agent "${agentId}" starts sessions without the Handbook for now (${reason})`)
    }
    return standing
  }

  /** Says once per agent, until its core reads are all answered again, which entries the Control Plane refused it. */
  private sayRefused(agentId: string, entries: CoreLines['refused']): void {
    if (!entries.length) {
      this.refusedSaid.delete(agentId)
      return
    }
    if (this.refusedSaid.has(agentId)) return
    this.refusedSaid.add(agentId)
    const labels = entries.map((entry) => entry.label).join(' and ')
    const why = [...new Set(entries.map((entry) => entry.why))].join('; ')
    this.deps.log(
      `handbook: agent "${agentId}" starts sessions without ${labels}: the Control Plane refused the read (${why})`
    )
  }

  /** About's and Channels' lines; an entry the Control Plane refuses adds no line and is no outage, but is reported. */
  private async coreLines(agentId: string): Promise<CoreLines> {
    const read = await Promise.all(
      HANDBOOK_CORE_FILES.map(async (file): Promise<{ line?: string; reason?: string; refusal?: string }> => {
        const got = await this.within(
          this.deps.core(agentId, file).then(
            (content) => ({ content }),
            (err: unknown) => {
              if (refused(err)) return { refusal: refusalOf(err) }
              throw err
            }
          )
        )
        if (!got.ok) return { reason: got.reason }
        return 'content' in got.value
          ? { line: handbookCoreLine(file, got.value.content) }
          : { refusal: got.value.refusal }
      })
    )
    const reason = read.find((entry) => entry.reason !== undefined)?.reason
    return {
      lines: read.flatMap((entry) => (entry.line !== undefined ? [entry.line] : [])),
      refused: read.flatMap((entry, i) =>
        entry.refusal !== undefined ? [{ label: CORE_LABELS[HANDBOOK_CORE_FILES[i]!], why: entry.refusal }] : []
      ),
      ...(reason !== undefined ? { reason } : {})
    }
  }

  /** A read's answer inside the session-start budget; a late or failed one is a reason, never a rejection. */
  private within<T>(read: Promise<T>): Promise<Settled<T>> {
    return new Promise<Settled<T>>((resolve) => {
      const timer = this.deps.clock.setTimeout(
        () => resolve({ ok: false, reason: 'timeout' }),
        HANDBOOK_STANDING_BUDGET_MS
      )
      read.then(
        (value) => {
          this.deps.clock.clearTimeout(timer)
          resolve({ ok: true, value })
        },
        (err: unknown) => {
          this.deps.clock.clearTimeout(timer)
          resolve({ ok: false, reason: reasonOf(err) })
        }
      )
    })
  }
}

/** One fact line as `findKnowledge` returns it: the page it stands on, the topic's name when the page is one, its source and date. */
export interface HandbookLineResult {
  page: string
  topic?: string
  section?: string
  text: string
  source: string
  date: string
  status?: 'disputed' | 'stale'
}

export function handbookLineResult(line: HandbookSearchLine): HandbookLineResult {
  return {
    page: line.title,
    ...(line.slug ? { topic: line.slug } : {}),
    ...(line.section ? { section: line.section } : {}),
    text: line.text,
    source: line.source,
    date: line.date,
    ...(line.status !== 'active' ? { status: line.status } : {})
  }
}

/** What `findKnowledge` says beside its documents when the fact lines could not be searched. */
export const HANDBOOK_LINES_UNAVAILABLE =
  'Handbook fact lines could not be searched right now; `items` holds the matching documents only.'

/** What a read of a topic page says where the audience withholds it (§5.1). */
export const HANDBOOK_TOPIC_WITHHELD =
  'Topic pages are not read in a conversation with people from outside the organization, or one whose audience is not known yet.'

/** What a read of a topic page says for a name this agent reads no page under. */
export const HANDBOOK_TOPIC_NOT_FOUND = (name: string) =>
  `No topic page named "${name}" is readable here. Search with \`query\` to find a page's name.`

/** A topic page read as `findKnowledge` returns it: the page whole, or one plain line saying why there is none. */
export function handbookTopicResult(name: string, answer: HandbookTopicOk): Record<string, unknown> {
  if (answer.status === 'ok' && answer.page) {
    const { slug, title, description, revision, updatedAt, content } = answer.page
    return { status: 'ok', topic: { name: slug, title, description, revision, updatedAt, content } }
  }
  return answer.status === 'withheld'
    ? { status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD }
    : { status: 'not_found', message: HANDBOOK_TOPIC_NOT_FOUND(name) }
}
