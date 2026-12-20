// The mechanical edits promotion makes to a topic page's text (organization-handbook.md §4.4, §6.4, §6.5): one fact line appended, marked disputed, or removed.
import { HANDBOOK_NEW_TOPIC_NAME, HANDBOOK_NEW_TOPIC_NAME_MAX } from '@agentconnect.md/protocol'
import { parseFactLines } from './handbook-facts.js'

/** A fact as its line shows it. */
export interface FactLineParts {
  text: string
  source: string
  /** `YYYY-MM-DD`. */
  date: string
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
