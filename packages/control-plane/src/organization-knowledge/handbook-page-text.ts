// The mechanical edits promotion makes to a topic page's text (organization-handbook.md §4.4, §6.4, §6.5): one fact line appended, marked disputed, or removed.
import {
  HANDBOOK_FACT_SOURCE_MAX_BYTES,
  HANDBOOK_NEW_TOPIC_NAME,
  HANDBOOK_NEW_TOPIC_NAME_MAX,
  HANDBOOK_OBSERVATION_MAX_BYTES
} from '@agentconnect.md/protocol'
import { headingOf, parseFactLines, TOPIC_PAGE_MAX_BYTES } from './handbook-facts.js'

/** A fact as its line shows it. */
export interface FactLineParts {
  text: string
  source: string
  /** `YYYY-MM-DD`. */
  date: string
}

/** The longest line an observation can become: its sentence and source at their caps, the date, the punctuation between them and the line break. */
export const FACT_LINE_MAX_BYTES = HANDBOOK_OBSERVATION_MAX_BYTES + HANDBOOK_FACT_SOURCE_MAX_BYTES + 18

/** Whether a page of this size is at its limit (§4.4): a fact line of the greatest length no longer fits, so an observation for it can be held until a person makes room. */
export function topicPageFull(bytes: number): boolean {
  return bytes + FACT_LINE_MAX_BYTES > TOPIC_PAGE_MAX_BYTES
}

/** One fact line in the shape the core entries use (§4.4). */
export function renderFactLine(fact: FactLineParts): string {
  return `- ${fact.text} (${fact.source}, ${fact.date})`
}

/** Whether a sentence, source and date make exactly one fact line that reads back as given, with no marker of its own. */
export function factLineReadsBack(fact: FactLineParts): boolean {
  const line = renderFactLine(fact)
  if (line.includes('\n') || line.includes('\r')) return false
  const parsed = parseFactLines('topic', line)
  const only = parsed[0]
  return (
    parsed.length === 1 &&
    only !== undefined &&
    only.text === fact.text &&
    only.source === fact.source &&
    only.date === fact.date &&
    !only.web &&
    !only.inferred &&
    !only.disputed
  )
}

/** A topic's name as stored: one form whatever the width or case it was typed in. */
export function normalizeTopicName(name: string): string {
  return name.normalize('NFKC').toLowerCase().trim()
}

/** Whether a name may start a new topic page. */
export function newTopicNameOk(name: string): boolean {
  return [...name].length <= HANDBOOK_NEW_TOPIC_NAME_MAX && HANDBOOK_NEW_TOPIC_NAME.test(name)
}

/** A new page's title, from its name. */
export function topicTitleOf(name: string): string {
  const words = name.replace(/-/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** A new topic page: its title, then nothing but fact lines. */
export function newTopicContent(title: string): string {
  return `# ${title}\n`
}

const split = (content: string) => content.replace(/\r\n/g, '\n').split('\n')

/** Append one fact line to a page's end; `line` is where it stands, counted from 1. */
export function appendFactLine(content: string, factLine: string): { content: string; line: number } {
  const lines = split(content)
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  // A line that follows a heading directly reads better after a blank one.
  if (lines.length > 0 && /^#{1,6}\s/.test(lines[lines.length - 1]!)) lines.push('')
  lines.push(factLine)
  return { content: `${lines.join('\n')}\n`, line: lines.length }
}

/** Mark the fact lines at `at` (counted from 1) disputed; a line that already carries the marker, or is no fact, is left as it is. */
export function markLinesDisputed(content: string, at: readonly number[]): string {
  const lines = split(content)
  const facts = new Map(parseFactLines('topic', content).map((fact) => [fact.line, fact]))
  for (const line of at) {
    const fact = facts.get(line)
    if (fact && !fact.disputed) lines[line - 1] = `${lines[line - 1]!.trimEnd()} (disputed)`
  }
  return lines.join('\n')
}

/** Remove the lines at `at` (counted from 1). */
export function removeLines(content: string, at: readonly number[]): string {
  const gone = new Set(at)
  return split(content)
    .filter((_, index) => !gone.has(index + 1))
    .join('\n')
}

/** Why a person's text is no topic page (§4.4): the first line that is neither a heading nor a fact line; undefined when every line is one. */
export function topicShapeRefusal(content: string): string | undefined {
  const lines = split(content)
  const facts = new Set(parseFactLines('topic', content).map((fact) => fact.line))
  // A frontmatter header would hide its lines from the fact index.
  const at =
    lines[0] === '---' ? 0 : lines.findIndex((line, i) => line.trim() !== '' && !headingOf(line) && !facts.has(i + 1))
  return at < 0
    ? undefined
    : `line ${at + 1}: every line of a topic page is a heading or a fact that ends in its source and date, as in "- <fact> (<source>, YYYY-MM-DD)"`
}

const MARKER_TAIL = /\s+\((web|inferred|disputed)\)\s*$/

/** A fact line without its disputed marker; its other markers stay in their order. */
function withoutDisputed(line: string): string {
  const kept: string[] = []
  let rest = line.trimEnd()
  for (let marker = MARKER_TAIL.exec(rest); marker; marker = MARKER_TAIL.exec(rest)) {
    if (marker[1] !== 'disputed') kept.unshift(`(${marker[1]})`)
    rest = rest.slice(0, marker.index)
  }
  return [rest, ...kept].join(' ')
}

/** Take the disputed marker off the fact lines at `at` (counted from 1); a line that does not carry it is left as it is. */
export function clearDisputedMarks(content: string, at: readonly number[]): string {
  const lines = split(content)
  const facts = new Map(parseFactLines('topic', content).map((fact) => [fact.line, fact]))
  for (const line of at) if (facts.get(line)?.disputed) lines[line - 1] = withoutDisputed(lines[line - 1]!)
  return lines.join('\n')
}

/** A stored fact line as it returns to a page: without the disputed marker it may have left with. */
export function returningFactLine(line: string): string {
  return parseFactLines('topic', line)[0]?.disputed ? withoutDisputed(line) : line.trimEnd()
}

/** Put one fact line back under the section it stood in, after that section's last line; a section the page no longer has is started again at its end. `line` is where it stands, counted from 1. */
export function insertFactLine(content: string, subject: string, factLine: string): { content: string; line: number } {
  const lines = split(content)
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  // The first section of that name; the lines before any section have the empty one.
  let current = ''
  let found = subject === ''
  let last = -1
  for (let i = 0; i < lines.length; i++) {
    const heading = headingOf(lines[i]!)
    if (heading && heading.level > 1) {
      if (found && current === subject) break
      current = heading.text
      if (current === subject) {
        found = true
        last = i
      }
      continue
    }
    if (current === subject && lines[i]!.trim() !== '') last = i
  }
  if (!found) {
    if (lines.length > 0) lines.push('')
    lines.push(`## ${subject}`)
    last = lines.length - 1
  }
  const added = last >= 0 && headingOf(lines[last]!) && lines[last + 1]?.trim() !== '' ? ['', factLine] : [factLine]
  const at = last >= 0 && headingOf(lines[last]!) && lines[last + 1]?.trim() === '' ? last + 2 : last + 1
  // A heading that follows directly reads better after a blank line.
  if (lines[at] !== undefined && lines[at].trim() !== '') added.push('')
  lines.splice(at, 0, ...added)
  return { content: `${lines.join('\n')}\n`, line: at + added.indexOf(factLine) + 1 }
}
