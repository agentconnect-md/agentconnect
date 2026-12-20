// The edits promotion makes to a topic page's text (organization-handbook.md §4.4, §6.4, §6.5).
import { describe, expect, it } from 'vitest'
import { parseFactLines } from './handbook-facts.js'
import {
  appendFactLine,
  factLineReadsBack,
  markLinesDisputed,
  newTopicContent,
  newTopicNameOk,
  normalizeTopicName,
  removeLines,
  renderFactLine,
  topicTitleOf
} from './handbook-page-text.js'

const tuesday = { text: 'Production releases are cut on Tuesdays', source: '#release-train', date: '2026-12-10' }

describe('a fact line', () => {
  it('is rendered in the shape the core entries use and reads back as given', () => {
    expect(renderFactLine(tuesday)).toBe('- Production releases are cut on Tuesdays (#release-train, 2026-12-10)')
    expect(factLineReadsBack(tuesday)).toBe(true)
    expect(factLineReadsBack({ ...tuesday, source: '"Release process"' })).toBe(true)
    expect(factLineReadsBack({ ...tuesday, text: '发布在周二 (每周)' })).toBe(true)
  })

  it('is refused when it would read back as something else', () => {
    // A sentence that only mentions a marker keeps it as text.
    expect(factLineReadsBack({ ...tuesday, text: 'Releases are cut on Tuesdays (old, 2026-01-01) (disputed)' })).toBe(
      true
    )
    expect(factLineReadsBack({ ...tuesday, source: 'x, 2026-01-01) (disputed' })).toBe(false)
    expect(factLineReadsBack({ ...tuesday, text: 'two\nlines' })).toBe(false)
    expect(factLineReadsBack({ ...tuesday, date: '2026-02-30' })).toBe(false)
    expect(factLineReadsBack({ ...tuesday, source: 'a (b)' })).toBe(false)
  })
})

describe('a topic name', () => {
  it('is stored in one form and may start a page only as letters and digits joined by hyphens', () => {
    expect(normalizeTopicName(' Releases ')).toBe('releases')
    expect(normalizeTopicName('Ｏｎ-Call')).toBe('on-call')
    expect(newTopicNameOk('on-call')).toBe(true)
    expect(newTopicNameOk('发布流程')).toBe(true)
    expect(newTopicNameOk('on call')).toBe(false)
    expect(newTopicNameOk('x'.repeat(65))).toBe(false)
    expect(topicTitleOf('on-call')).toBe('On call')
    expect(newTopicContent('On call')).toBe('# On call\n')
  })
})

describe('the page edits', () => {
  it('append a line at the end and say where it stands', () => {
    const first = appendFactLine(newTopicContent('Releases'), renderFactLine(tuesday))
    expect(first.content).toBe('# Releases\n\n- Production releases are cut on Tuesdays (#release-train, 2026-12-10)\n')
    expect(first.line).toBe(3)
    const second = appendFactLine(`${first.content}\n\n`, '- Hotfixes skip the train (#release-train, 2026-12-11)')
    expect(second.line).toBe(4)
    expect(parseFactLines('topic', second.content).map((fact) => fact.line)).toEqual([3, 4])
    expect(appendFactLine('', renderFactLine(tuesday))).toEqual({ content: `${renderFactLine(tuesday)}\n`, line: 1 })
  })

  it('mark a fact line disputed once, keeping its text, and leave other lines alone', () => {
    const page = '# Releases\n\n- A (#a, 2026-12-10)\n- B (#b, 2026-12-10) (inferred)\nprose\n'
    const marked = markLinesDisputed(page, [4, 5])
    expect(marked).toBe('# Releases\n\n- A (#a, 2026-12-10)\n- B (#b, 2026-12-10) (inferred) (disputed)\nprose\n')
    expect(markLinesDisputed(marked, [4])).toBe(marked)
    const facts = parseFactLines('topic', marked)
    expect(facts.map((fact) => [fact.text, fact.disputed])).toEqual([
      ['A', false],
      ['B', true]
    ])
  })

  it('remove exactly the lines named', () => {
    const page = '# Releases\n\n- A (#a, 2026-12-10)\n- B (#b, 2026-12-10)\n'
    expect(removeLines(page, [3])).toBe('# Releases\n\n- B (#b, 2026-12-10)\n')
    expect(removeLines(page, [])).toBe(page)
  })
})
