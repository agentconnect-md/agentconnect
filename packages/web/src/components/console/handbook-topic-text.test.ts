import { describe, expect, it } from 'vitest'
import {
  TOPIC_DESCRIPTION_MAX_BYTES,
  topicDescriptionProblem,
  topicLineProblems,
  topicNameBesideTitle
} from './handbook-topic-text'

describe('a topic page text, checked before it is sent', () => {
  it('accepts headings, blank lines and fact lines with their markers', () => {
    const page = [
      '# Releases',
      '',
      '## Schedule',
      '- Releases are cut on Tuesdays (#release-train, 2026-12-10)',
      '* The branch freezes on Mondays ("Release process", 2026-12-01) (disputed)',
      'Severity one pages the manager (https://status.example.test/policy, 2026-11-11) (web) (inferred)',
      '- Owned by the platform team (example-org/example-repo README.md, 2026-12-02)',
      ''
    ].join('\r\n')
    expect(topicLineProblems(page)).toEqual([])
  })

  it('names every line that is neither a heading nor a fact, counted from 1', () => {
    const page = [
      '# Releases',
      'Just a sentence.',
      '- No source here',
      '- A date that does not exist (#general, 2026-02-30)',
      '- A source without a date (#general)',
      '- Fine (#general, 2026-12-10)',
      '- Text after the tail (#general, 2026-12-10) trailing'
    ].join('\n')
    expect(topicLineProblems(page).map((problem) => problem.line)).toEqual([2, 3, 4, 5, 7])
    expect(topicLineProblems(page)[0]).toEqual({ line: 2, text: 'Just a sentence.' })
  })

  it('refuses a frontmatter header at its first line', () => {
    expect(topicLineProblems('---\ntitle: x\n---\n- Fine (#general, 2026-12-10)')).toEqual([{ line: 1, text: '---' }])
  })
})

describe("a topic's description", () => {
  it('is one line of at most 200 bytes; an empty one clears it', () => {
    expect(topicDescriptionProblem('')).toBeNull()
    expect(topicDescriptionProblem('  How releases go out  ')).toBeNull()
    expect(topicDescriptionProblem('two\nlines')).toBe('multiline')
    expect(topicDescriptionProblem('x'.repeat(TOPIC_DESCRIPTION_MAX_BYTES))).toBeNull()
    expect(topicDescriptionProblem('x'.repeat(TOPIC_DESCRIPTION_MAX_BYTES + 1))).toBe('tooLong')
    // Bytes, not characters: 67 three-byte characters are 201 bytes.
    expect(topicDescriptionProblem('发'.repeat(67))).toBe('tooLong')
  })
})

describe("a topic's name beside its title", () => {
  it('is left out when the title is the name in words, and shown when the two differ', () => {
    expect(topicNameBesideTitle({ slug: 'releases', title: 'Releases' })).toBeNull()
    expect(topicNameBesideTitle({ slug: 'on-call', title: 'On call' })).toBeNull()
    expect(topicNameBesideTitle({ slug: 'on-call', title: 'On-call' })).toBeNull()
    expect(topicNameBesideTitle({ slug: 'releases', title: 'Release train' })).toBe('releases')
  })
})
