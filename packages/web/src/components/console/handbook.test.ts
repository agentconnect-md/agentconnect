import { describe, expect, it } from 'vitest'
import type { HandbookFactDto } from '@/lib/api'
import { aboutDocument, factSourceOf, isRecordKind, topicDocument } from './handbook'

describe('aboutDocument', () => {
  it('numbers sources by first appearance, one per distinct source, with punctuation kept apart', () => {
    const doc = aboutDocument(
      [
        '# About',
        'Example Org ships release tooling. (#team-a, 2026-10-17)',
        '## How it works',
        '- Team A runs releases (#team_a, 2026-10-17)',
        '- Team A owns CI (#Team-A, 2026-10-16)',
        '- Billing is next (#team-a, 2026-10-15) (inferred)'
      ].join('\n')
    )!
    expect(doc.summary.map((line) => line.note)).toEqual([1])
    expect(doc.sections[0]!.lines.map((line) => line.note)).toEqual([2, 1])
    expect(doc.unconfirmed.map((line) => line.note)).toEqual([1])
    expect(doc.sources.map((source) => [source.note, source.lines])).toEqual([
      [1, 3],
      [2, 1]
    ])
  })
})

describe('isRecordKind', () => {
  it('reads About, Channels and People as the record, and neither an ordinary entry nor a topic page', () => {
    expect((['organization', 'channels', 'people'] as const).map(isRecordKind)).toEqual([true, true, true])
    expect(isRecordKind('entry')).toBe(false)
    expect(isRecordKind('topic')).toBe(false)
  })
})

describe('topicDocument', () => {
  const fact = (line: number, over: Partial<HandbookFactDto>): HandbookFactDto => ({
    id: `fact-${line}`,
    line,
    section: '',
    text: `Fact ${line}`,
    source: '#release-train',
    date: '2026-12-10',
    status: 'active',
    protectedBy: null,
    firstSeenAt: '2026-12-10T00:00:00.000Z',
    lastConfirmedAt: null,
    ...over
  })

  it('keeps the page order by section, numbers sources once each, and carries each line its date and dispute', () => {
    const doc = topicDocument([
      fact(8, { section: 'Rollback', source: '"Release process"', date: '2026-11-12' }),
      fact(3, {}),
      fact(4, { source: '#incidents', date: '2026-11-19', status: 'disputed' }),
      fact(5, { source: '#Release-Train', status: 'retired' }),
      fact(9, { section: 'Rollback', source: '#release-train', status: 'stale' })
    ])
    expect(doc.sections.map((section) => [section.name, section.lines.map((line) => line.line)])).toEqual([
      ['', [3, 4]],
      ['Rollback', [8, 9]]
    ])
    expect(doc.sections[0]!.lines).toEqual([
      { line: 3, id: 'fact-3', text: 'Fact 3', note: 1, date: '2026-12-10', disputed: false },
      { line: 4, id: 'fact-4', text: 'Fact 4', note: 2, date: '2026-11-19', disputed: true }
    ])
    expect(doc.sections[1]!.lines.map((line) => line.note)).toEqual([3, 1])
    // The retired line is no part of the page, so it cites nothing.
    expect(doc.sources.map((source) => [source.note, source.source.kind, source.lines])).toEqual([
      [1, 'channel', 2],
      [2, 'channel', 1],
      [3, 'knowledge', 1]
    ])
  })
})

describe('factSourceOf', () => {
  it('reads a source as the organization files do, and anything else as a title', () => {
    expect(factSourceOf('#release-train')).toEqual({ kind: 'channel', name: 'release-train' })
    expect(factSourceOf('"Release process"')).toEqual({ kind: 'knowledge', title: 'Release process' })
    expect(factSourceOf('self')).toEqual({ kind: 'self' })
    expect(factSourceOf('https://status.example.test/incidents')).toEqual({
      kind: 'web',
      url: 'https://status.example.test/incidents'
    })
    expect(factSourceOf('example-org/example-service runbook')).toEqual({
      kind: 'repository',
      path: 'example-org/example-service',
      part: 'runbook'
    })
    expect(factSourceOf('the weekly call')).toEqual({ kind: 'knowledge', title: 'the weekly call' })
  })
})
