import { describe, expect, it } from 'vitest'
import type { NotesSourceMessageDto } from '@/lib/api'
import { formatWeekRange, mondayOf, notesFiltersQuery, readNotesFilters, recentWeeks, sourceTimeline } from './notes'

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

describe('weeks', () => {
  it('finds the Monday of any day, Sunday included', () => {
    expect(mondayOf(at(2026, 12, 1))).toBe('2026-11-30')
    expect(mondayOf(at(2026, 11, 30))).toBe('2026-11-30')
    expect(mondayOf(at(2026, 12, 6))).toBe('2026-11-30')
    expect(mondayOf(at(2026, 12, 7))).toBe('2026-12-07')
  })

  it('offers this week and the ones before it, newest first', () => {
    expect(recentWeeks(at(2026, 12, 3), 3)).toEqual(['2026-11-30', '2026-11-23', '2026-11-16'])
  })

  it('shows a week as Monday to Sunday, across a month end too', () => {
    expect(formatWeekRange('2025-12-01', 'en').replace(/\s/g, ' ')).toBe('Dec 1 – 7')
    expect(formatWeekRange('2026-11-30', 'en').replace(/\s/g, ' ')).toBe('Nov 30 – Dec 6')
  })
})

describe('filters', () => {
  it('reads known values and drops the rest', () => {
    const params = new URLSearchParams('kind=group&week=2026-11-30')
    expect(readNotesFilters(params)).toEqual({ kind: 'group', week: '2026-11-30' })
    expect(readNotesFilters(new URLSearchParams('kind=meeting&week=soon'))).toEqual({ kind: null, week: null })
  })

  it('drops a week that names no calendar day, which no range can be drawn for', () => {
    for (const week of ['2026-99-99', '2026-02-30', '2026-13-01'])
      expect(readNotesFilters(new URLSearchParams({ week }))).toEqual({ kind: null, week: null })
  })

  it('writes only what is set', () => {
    expect(notesFiltersQuery({ kind: 'direct', week: null })).toBe('kind=direct')
    expect(notesFiltersQuery({ kind: null, week: null })).toBe('')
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
