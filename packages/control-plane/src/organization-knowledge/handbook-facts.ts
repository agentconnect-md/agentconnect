// The Handbook's fact lines and the plan that keeps `handbook_fact` in step with a page's revisions (organization-handbook.md §4.4, §7).
import { createHash } from 'node:crypto'

/** The pages whose lines are indexed: the three core entries, for search only, and topic pages. */
export const HANDBOOK_PAGE_KINDS = ['organization', 'channels', 'people', 'topic'] as const
export type HandbookPageKind = (typeof HANDBOOK_PAGE_KINDS)[number]
export type HandbookFactStatus = 'active' | 'disputed' | 'stale' | 'retired'

/** A topic page's size cap, the one `organization.md` has (§4.4). */
export const TOPIC_PAGE_MAX_BYTES = 16 * 1024

/** How one revision of a page is named where texts are filed by revision. */
export const handbookRevisionKey = (pageId: string, revision: number) => `${pageId}:${revision}`

/** One fact line of a page revision; `line` counts from 1 in the whole text. */
export interface ParsedFactLine {
  line: number
  subject: string
  key: string
  text: string
  source: string
  date: string
  web: boolean
  inferred: boolean
  disputed: boolean
}

// The tail a fact line ends in: "(<source>, <YYYY-MM-DD>)", then its markers; §4.4 adds `(disputed)` to the two the core entries have.
const TAIL = /^(.*\S)\s+\(("[^"\n]+"|[^()"\n]+), (\d{4}-\d{2}-\d{2})\)((?:\s+\((?:web|inferred|disputed)\))*)\s*$/
const HEADING = /^(#{1,6})\s+(.*?)\s*$/
const BULLET = /^\s*[-*]\s+/
const PERSON_KEY = /`([^`\s]+)`\s*$/

function realDate(date: string): boolean {
  const at = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === date
}

/** The text a key is taken from: case, width and spacing do not make a different statement. */
export function normalizeFactText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** A line's key: the hash of its normalized text, without source, date or markers; it matches lines and is no identity. */
export function factKey(text: string): string {
  return createHash('sha256').update(normalizeFactText(text)).digest('hex')
}

/** A heading's subject: a person's key on People, the section's name elsewhere. */
function subjectOf(kind: HandbookPageKind, heading: string): string {
  if (kind !== 'people') return heading
  return PERSON_KEY.exec(heading)?.[1] ?? heading
}

/** A heading line's depth and text, or undefined when the line is no heading. */
export function headingOf(line: string): { level: number; text: string } | undefined {
  const heading = HEADING.exec(line)
  return heading ? { level: heading[1]!.length, text: heading[2]! } : undefined
}

/** One line's fact, or undefined when it is not one. */
function factOf(line: number, subject: string, content: string): ParsedFactLine | undefined {
  const body = content.replace(BULLET, '').trim()
  // Only a line ending in ")" can carry a tail, so the backtracking match never runs on one that cannot.
  const tail = body.endsWith(')') ? TAIL.exec(body) : null
  if (!tail) return undefined
  const [, text, source, date, rawMarkers] = tail
  if (!realDate(date!)) return undefined
  const markers = new Set([...rawMarkers!.matchAll(/\((web|inferred|disputed)\)/g)].map((m) => m[1]!))
  return {
    line,
    subject,
    key: factKey(text!),
    text: text!,
    source: source!.trim(),
    date: date!,
    web: markers.has('web'),
    inferred: markers.has('inferred'),
    disputed: markers.has('disputed')
  }
}

/** Every fact line of a page's text; a line that is no fact is skipped, since the write paths check the shape. */
export function parseFactLines(kind: HandbookPageKind, text: string): ParsedFactLine[] {
  const all = text.split('\n').map((content) => content.replace(/\r$/, ''))
  let start = 0
  if (all[0] === '---') {
    const end = all.findIndex((content, i) => i > 0 && content.trimEnd() === '---')
    start = end < 0 ? all.length : end + 1
  }
  const facts: ParsedFactLine[] = []
  let subject = ''
  for (let i = start; i < all.length; i++) {
    const content = all[i]!
    if (content.trim() === '') continue
    const heading = HEADING.exec(content)
    if (heading) {
      // The page's own "# " title names no section.
      if (heading[1]!.length > 1) subject = subjectOf(kind, heading[2]!)
      continue
    }
    const fact = factOf(i + 1, subject, content)
    if (fact) facts.push(fact)
  }
  return facts
}

/** A fact row as the index holds it. */
export interface IndexedFact {
  id: string
  subject: string
  key: string
  text: string
  source: string
  date: string
  status: HandbookFactStatus
  protectedBy: string | null
  retiredAt: Date | null
  retiredBy: string | null
  firstSeenAt: Date
}

/** Who wrote a revision: a person in the console, the witness rule, or a writer the index knows nothing about. */
export type FactWriter = { kind: 'person'; userId: string } | { kind: 'evidence' } | undefined

/** A revision's writer, read from its provenance: a person's write is `manual` with a user, a promotion is evidence. */
export function writerOfRevision(revision: { source: string; createdByUserId: string | null }): FactWriter {
  if (revision.source === 'manual' && revision.createdByUserId)
    return { kind: 'person', userId: revision.createdByUserId }
  return revision.source === 'promotion' ? { kind: 'evidence' } : undefined
}

export interface FactIndexPlan {
  /** Facts the revision adds. */
  create: IndexedFact[]
  /** Facts that keep their id and change a column. */
  update: IndexedFact[]
  /** Core-entry facts whose line left the revision. */
  remove: string[]
  /** Every fact line of the revision, by fact. */
  locations: { factId: string; line: number }[]
}

const sameInstant = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null)

function changed(before: IndexedFact, after: IndexedFact): boolean {
  return (
    before.text !== after.text ||
    before.source !== after.source ||
    before.date !== after.date ||
    before.status !== after.status ||
    before.protectedBy !== after.protectedBy ||
    before.retiredBy !== after.retiredBy ||
    !sameInstant(before.retiredAt, after.retiredAt)
  )
}

const slot = (subject: string, key: string) => `${subject}\u0000${key}`

/** Match a revision's lines to the page's facts by subject and key (§7): a match keeps its id, a reworded line is a new fact, a line that left retires its fact on a topic page and deletes it on a core entry. */
export function planFactIndex(input: {
  takesEvidence: boolean
  existing: readonly IndexedFact[]
  lines: readonly ParsedFactLine[]
  /** The fact lines of the revision this one replaces: the only place a line's `(web)` and `(inferred)` markers are kept. */
  previous?: readonly ParsedFactLine[]
  writer?: FactWriter
  now: Date
  newId: () => string
}): FactIndexPlan {
  const { takesEvidence, writer, now } = input
  const person = writer?.kind === 'person' ? writer.userId : undefined
  const bySlot = new Map(input.existing.map((fact) => [slot(fact.subject, fact.key), fact]))
  const wasMarked = new Map<string, ParsedFactLine>()
  for (const line of input.previous ?? []) {
    const at = slot(line.subject, line.key)
    if (!wasMarked.has(at)) wasMarked.set(at, line)
  }
  const plan: FactIndexPlan = { create: [], update: [], remove: [], locations: [] }
  const seen = new Map<string, string>()
  for (const line of input.lines) {
    const at = slot(line.subject, line.key)
    // The same statement twice under one subject is one fact at two places.
    const earlier = seen.get(at)
    if (earlier) {
      plan.locations.push({ factId: earlier, line: line.line })
      continue
    }
    const before = bySlot.get(at)
    if (!before) {
      const id = input.newId()
      seen.set(at, id)
      plan.locations.push({ factId: id, line: line.line })
      plan.create.push({
        id,
        subject: line.subject,
        key: line.key,
        text: line.text,
        source: line.source,
        date: line.date,
        status: line.disputed ? 'disputed' : 'active',
        // Protection comes from a person's edit or restore, on a page that takes evidence.
        protectedBy: takesEvidence && person ? person : null,
        retiredAt: null,
        retiredBy: null,
        firstSeenAt: now
      })
      continue
    }
    seen.set(at, before.id)
    plan.locations.push({ factId: before.id, line: line.line })
    const returning = before.status === 'retired'
    const status: HandbookFactStatus = line.disputed
      ? 'disputed'
      : before.status === 'disputed' || returning
        ? 'active'
        : before.status
    const after: IndexedFact = {
      ...before,
      text: line.text,
      source: line.source,
      date: line.date,
      status,
      retiredAt: null,
      retiredBy: null
    }
    const was = wasMarked.get(at)
    // No column holds these two markers, so a line whose only change is one of them is told by the text it replaces.
    const remarked = was !== undefined && (was.web !== line.web || was.inferred !== line.inferred)
    // A line a person brought back or changed is theirs; one they left alone keeps whose it was.
    if (takesEvidence && person && (remarked || changed(before, after))) after.protectedBy = person
    if (remarked || changed(before, after)) plan.update.push(after)
  }
  for (const fact of input.existing) {
    if (seen.has(slot(fact.subject, fact.key))) continue
    if (!takesEvidence) plan.remove.push(fact.id)
    else if (fact.status !== 'retired')
      plan.update.push({
        ...fact,
        status: 'retired',
        retiredAt: now,
        retiredBy: person ? `user:${person}` : writer?.kind === 'evidence' ? 'evidence' : null
      })
  }
  return plan
}

export type FactChangeKind = 'fact_added' | 'fact_changed' | 'fact_disputed' | 'fact_retired' | 'fact_restored'

/** One fact a revision changed, as Recent changes lists it (§9.1), with the fact as the revision left it. */
export interface FactChange {
  kind: FactChangeKind
  fact: IndexedFact
}

/** What a plan did to the facts it found (§9.1): a new line, a line marked disputed, retired or brought back, and any other change to one; a line that only moved is none. */
export function factChangesOf(existing: readonly IndexedFact[], plan: FactIndexPlan): FactChange[] {
  const before = new Map(existing.map((fact) => [fact.id, fact]))
  const changes: FactChange[] = plan.create.map((fact) => ({ kind: 'fact_added', fact }))
  for (const fact of plan.update) {
    const was = before.get(fact.id)
    if (!was) continue
    const kind: FactChangeKind | undefined =
      fact.status === 'retired'
        ? was.status === 'retired'
          ? undefined
          : 'fact_retired'
        : was.status === 'retired'
          ? 'fact_restored'
          : fact.status === 'disputed' && was.status !== 'disputed'
            ? 'fact_disputed'
            : 'fact_changed'
    if (kind) changes.push({ kind, fact })
  }
  return changes
}

/** One stored revision of a page, oldest first in a rebuild. */
export interface PageRevision {
  revision: number
  content: string
  createdAt: Date
  source: string
  createdByUserId: string | null
}

export interface FactRebuildPlan {
  create: IndexedFact[]
  update: IndexedFact[]
  remove: string[]
  /** The whole derived table for the page: every fact line of every revision. */
  locations: { factId: string; revision: number; line: number }[]
}

/** Derive a page's locations again from its revisions (§7): no existing fact changes its id, protection or history; a line no fact remembers gets its fact by replaying the revisions. */
export function planFactRebuild(input: {
  kind: HandbookPageKind
  existing: readonly IndexedFact[]
  revisions: readonly PageRevision[]
  now: Date
  newId: () => string
}): FactRebuildPlan {
  const takesEvidence = input.kind === 'topic'
  const revisions = [...input.revisions].sort((a, b) => a.revision - b.revision)
  const current = revisions[revisions.length - 1]
  if (!current) return { create: [], update: [], remove: input.existing.map((fact) => fact.id), locations: [] }
  const parsed = revisions.map((revision) => ({ revision, lines: parseFactLines(input.kind, revision.content) }))
  const known = new Map(input.existing.map((fact) => [slot(fact.subject, fact.key), fact]))
  // Lines no fact remembers are replayed revision by revision, so each ends as a write at the time would have left it.
  let replayed: IndexedFact[] = []
  for (const [i, { revision, lines }] of parsed.entries()) {
    const plan = planFactIndex({
      takesEvidence,
      existing: replayed,
      lines: lines.filter((line) => !known.has(slot(line.subject, line.key))),
      previous: parsed[i - 1]?.lines ?? [],
      writer: writerOfRevision(revision),
      now: revision.createdAt,
      newId: input.newId
    })
    const updated = new Map(plan.update.map((fact) => [fact.id, fact]))
    replayed = [
      ...replayed.filter((fact) => !plan.remove.includes(fact.id)).map((fact) => updated.get(fact.id) ?? fact),
      ...plan.create
    ]
  }
  // The facts the index holds are only brought in step with the current revision.
  const held = planFactIndex({
    takesEvidence,
    existing: input.existing,
    lines: parsed[parsed.length - 1]!.lines.filter((line) => known.has(slot(line.subject, line.key))),
    writer: writerOfRevision(current),
    now: input.now,
    newId: input.newId
  })
  const ids = new Map<string, string>()
  for (const fact of input.existing) if (!held.remove.includes(fact.id)) ids.set(slot(fact.subject, fact.key), fact.id)
  for (const fact of replayed) ids.set(slot(fact.subject, fact.key), fact.id)
  const locations: FactRebuildPlan['locations'] = []
  for (const { revision, lines } of parsed)
    for (const line of lines) {
      const factId = ids.get(slot(line.subject, line.key))
      if (factId) locations.push({ factId, revision: revision.revision, line: line.line })
    }
  return { create: replayed, update: held.update, remove: held.remove, locations }
}
