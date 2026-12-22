// What a topic page's text must be for the Control Plane to accept an edit (organization-handbook.md §4.4), checked as the person types; mirrors `topicShapeRefusal` in the Control Plane.

export const TOPIC_PAGE_MAX_BYTES = 16 * 1024
export const TOPIC_DESCRIPTION_MAX_BYTES = 200

const TAIL = /^(.*\S)\s+\(("[^"\n]+"|[^()"\n]+), (\d{4}-\d{2}-\d{2})\)((?:\s+\((?:web|inferred|disputed)\))*)\s*$/
const HEADING = /^#{1,6}\s+.*$/
const BULLET = /^\s*[-*]\s+/
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/

export const utf8Bytes = (text: string) => new TextEncoder().encode(text).length

function realDate(date: string): boolean {
  const at = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === date
}

/** Whether a line is a fact: text that ends in its source and a real date, then its markers. */
function isFactLine(line: string): boolean {
  const body = line.replace(BULLET, '').trim()
  const tail = body.endsWith(')') ? TAIL.exec(body) : null
  return !!tail && realDate(tail[3]!)
}

/** One line the Control Plane would refuse, counted from 1. */
export interface TopicLineProblem {
  line: number
  text: string
}

/** Every line that is neither blank, a heading nor a fact line, in page order. */
export function topicLineProblems(content: string): TopicLineProblem[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  // A frontmatter header would hide its lines from the fact index.
  if (lines[0] === '---') return [{ line: 1, text: lines[0] }]
  return lines.flatMap((text, at) =>
    text.trim() === '' || HEADING.test(text) || isFactLine(text) ? [] : [{ line: at + 1, text }]
  )
}

export type TopicDescriptionProblem = 'multiline' | 'tooLong'

/** Why a description is not the one line the topic map shows; an empty one clears it and is fine. */
export function topicDescriptionProblem(description: string): TopicDescriptionProblem | null {
  const value = description.trim()
  if (CONTROL.test(value)) return 'multiline'
  return utf8Bytes(value) > TOPIC_DESCRIPTION_MAX_BYTES ? 'tooLong' : null
}

/** The topic's name as agents read it, when the title no longer says it; a title that is the name in words needs no second label. */
export function topicNameBesideTitle(topic: { slug: string; title: string }): string | null {
  const named = topic.title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, '-')
  return named === topic.slug ? null : topic.slug
}
