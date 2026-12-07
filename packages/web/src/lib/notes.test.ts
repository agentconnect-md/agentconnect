import { describe, expect, it } from 'vitest'
import type { NotesSourceMessageDto } from '@/lib/api'
import { notesFiltersQuery, readNotesFilters, sourceTimeline } from './notes'

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min)
const msg = (id: string, ts: Date, extra: Partial<NotesSourceMessageDto> = {}): NotesSourceMessageDto => ({
  id,
  ts: ts.toISOString(),
  senderId: 'user-alice',
  senderKind: 'member',
  kind: 'text',
  text: id,
  ...extra
})

describe('filters', () => {
  it('reads the kind and drops anything else', () => {
    expect(readNotesFilters(new URLSearchParams('kind=group&week=2026-11-30'))).toEqual({ kind: 'group' })
    expect(readNotesFilters(new URLSearchParams('kind=meeting'))).toEqual({ kind: null })
  })

  it('writes only what is set', () => {
    expect(notesFiltersQuery({ kind: 'direct' })).toBe('kind=direct')
    expect(notesFiltersQuery({ kind: null })).toBe('')
  })
})

describe('the source timeline', () => {
  it('lays newest-first pages out oldest first, grouped by day', () => {
    const pages = [
      { messages: [msg('c', at(2026, 12, 3, 9)), msg('b', at(2026, 12, 1, 11))], nextCursor: 'next' },
      { messages: [msg('a', at(2026, 12, 1, 10))] }
    ]
    const days = sourceTimeline(pages)
    expect(days.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-03'])
    expect(days.flatMap((d) => d.items.map((i) => (i.type === 'message' ? i.message.id : 'gap')))).toEqual([
      'a',
      'b',
      'c'
    ])
  })

  it('places a gap where its span starts, once', () => {
    const gap = { from: at(2026, 12, 3, 2).toISOString(), to: at(2026, 12, 3, 6).toISOString() }
    const pages = [
      { messages: [msg('late', at(2026, 12, 3, 16))], gap },
      { messages: [msg('early', at(2026, 12, 1, 10))], gap }
    ]
    const days = sourceTimeline(pages)
    expect(days.map((d) => d.items.map((i) => (i.type === 'message' ? i.message.id : 'gap')))).toEqual([
      ['early'],
      ['gap', 'late']
    ])
  })

  it('drops a message repeated across pages', () => {
    const one = msg('same', at(2026, 12, 1))
    expect(sourceTimeline([{ messages: [one] }, { messages: [one] }])[0]?.items).toHaveLength(1)
  })
})
