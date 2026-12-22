// The edits promotion makes to a topic page's text (organization-handbook.md §4.4, §6.4, §6.5).
import { describe, expect, it } from 'vitest'
import { parseFactLines } from './handbook-facts.js'
import {
  appendFactLine,
  clearDisputedMarks,
  factLineReadsBack,
  insertFactLine,
  markLinesDisputed,
  newTopicContent,
  newTopicNameOk,
  normalizeTopicName,
  removeLines,
  renderFactLine,
  topicPageFull,
  topicShapeRefusal,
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

describe("a person's edits to a topic page (§6.5, §7)", () => {
  const TUESDAY = '- Production releases are cut on Tuesdays (#release-train, 2026-12-10)'
  const STAGING =
    '- The staging database is reset every night (example-org/example-service runbook, 2026-11-30) (inferred)'
  const PAGE = `# Releases\n\n${TUESDAY}\n\n## Environments\n${STAGING}\n`

  it('accepts a title, sections and fact lines, and names the first line that is none of them', () => {
    expect(topicShapeRefusal(PAGE)).toBeUndefined()
    expect(topicShapeRefusal(`${PAGE}\n## Empty section\n`)).toBeUndefined()
    expect(topicShapeRefusal(PAGE.replace(TUESDAY, `${TUESDAY} (disputed)`))).toBeUndefined()
    expect(topicShapeRefusal(`# Releases\n\nReleases go out weekly.\n${TUESDAY}\n`)).toMatch(/^line 3:/)
    expect(topicShapeRefusal(`# Releases\n- No source on this one\n`)).toMatch(/^line 2:/)
    expect(topicShapeRefusal(`---\ntitle: x\n---\n${TUESDAY}\n`)).toMatch(/^line 1:/)
    expect(topicShapeRefusal(`${TUESDAY.replace('2026-12-10', '2026-13-40')}\n`)).toMatch(/^line 1:/)
  })

  it('takes the disputed marker off the named lines and leaves the other markers and lines alone', () => {
    const disputed = `# Releases\n\n${TUESDAY} (disputed)\n\n## Environments\n${STAGING} (disputed)\n`
    expect(clearDisputedMarks(disputed, [3])).toBe(disputed.replace(`${TUESDAY} (disputed)`, TUESDAY))
    expect(clearDisputedMarks(disputed, [6])).toBe(disputed.replace(`${STAGING} (disputed)`, STAGING))
    expect(clearDisputedMarks(`${TUESDAY} (disputed) (web)\n`, [1])).toBe(`${TUESDAY} (web)\n`)
    expect(clearDisputedMarks(PAGE, [3, 6])).toBe(PAGE)
    // A sentence that only mentions the marker keeps it.
    const mention = '- The old line read (disputed) for a week (#ops, 2026-12-01)\n'
    expect(clearDisputedMarks(mention, [1])).toBe(mention)
  })

  it("puts a line back under the section it stood in, after that section's last line", () => {
    const without = `# Releases\n\n## Environments\n${STAGING}\n`
    const back = insertFactLine(without, '', TUESDAY)
    expect(back.content).toBe(`# Releases\n\n${TUESDAY}\n\n## Environments\n${STAGING}\n`)
    expect(parseFactLines('topic', back.content).find((f) => f.line === back.line)).toMatchObject({
      subject: '',
      text: 'Production releases are cut on Tuesdays'
    })

    const other = '- Staging runs on the old cluster (#ops, 2026-12-02)'
    const under = insertFactLine(PAGE, 'Environments', other)
    expect(under.content).toBe(`${PAGE}${other}\n`)
    expect(parseFactLines('topic', under.content).find((f) => f.line === under.line)?.subject).toBe('Environments')
  })

  it('starts the section again when the page no longer has it, and a page with nothing but a line', () => {
    const made = insertFactLine(`# Releases\n\n${TUESDAY}\n`, 'Environments', STAGING)
    // As a promoted line does, the first line of a section follows its heading after a blank one.
    expect(made.content).toBe(`# Releases\n\n${TUESDAY}\n\n## Environments\n\n${STAGING}\n`)
    expect(parseFactLines('topic', made.content).find((f) => f.line === made.line)?.subject).toBe('Environments')
    const empty = insertFactLine('', '', TUESDAY)
    expect(empty).toEqual({ content: `${TUESDAY}\n`, line: 1 })
    const first = insertFactLine(`## Environments\n${STAGING}\n`, '', TUESDAY)
    expect(parseFactLines('topic', first.content).find((f) => f.line === first.line)?.subject).toBe('')
  })
})

describe('a topic page at its size limit (§4.4)', () => {
  it('is one that cannot take a fact line of the greatest length', () => {
    const longest = renderFactLine({ text: 'x'.repeat(400), source: 's'.repeat(200), date: '2026-12-10' })
    const room = (bytes: number) => 16 * 1024 - bytes
    expect(topicPageFull(room(Buffer.byteLength(`${longest}\n`)))).toBe(false)
    expect(topicPageFull(room(Buffer.byteLength(`${longest}\n`) - 1))).toBe(true)
    expect(topicPageFull(0)).toBe(false)
    expect(topicPageFull(16 * 1024)).toBe(true)
  })
})
