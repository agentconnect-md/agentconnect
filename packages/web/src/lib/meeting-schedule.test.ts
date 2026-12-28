import { describe, expect, it } from 'vitest'
import { firstStartOf, startOf, suggestedStart, wallClock, weekdayOf, zoneName } from './meeting-schedule'

const at = Date.parse

describe('a meeting at a later time', () => {
  it('suggests the next full hour on the clock of the zone, never one about to pass', () => {
    expect(suggestedStart(at('2027-01-05T01:20:00Z'), 'Asia/Singapore')).toEqual({ date: '2027-01-05', time: '10:00' })
    expect(suggestedStart(at('2027-01-05T01:55:00Z'), 'Asia/Singapore')).toEqual({ date: '2027-01-05', time: '11:00' })
    expect(suggestedStart(at('2027-01-05T15:30:00Z'), 'Asia/Singapore')).toEqual({ date: '2027-01-06', time: '00:00' })
    expect(suggestedStart(at('2027-01-05T04:35:00Z'), 'Asia/Kolkata')).toEqual({ date: '2027-01-05', time: '11:00' })
  })

  it('reads the start by the clock of its zone, and nothing from a date or a time that is not whole', () => {
    const when = { timezone: 'America/New_York', date: '2027-01-09', time: '10:00', repeat: 'weekdays' } as const
    expect(startOf(when)).toBe(at('2027-01-09T15:00:00Z'))
    // A Saturday: every weekday starts on the Monday.
    expect(firstStartOf(when)).toBe(at('2027-01-11T15:00:00Z'))
    expect(startOf({ ...when, date: '' })).toBeNull()
    expect(firstStartOf({ ...when, time: '' })).toBeNull()
  })

  it('names the weekday, the clock and the zone', () => {
    expect(weekdayOf('2027-01-05')).toBe('tuesday')
    expect(weekdayOf('')).toBeNull()
    expect(wallClock(at('2027-01-05T02:00:00Z'), 'America/New_York')).toEqual({ date: '2027-01-04', time: '21:00' })
    expect(zoneName('America/New_York', at('2027-01-05T02:00:00Z'), 'en')).toBe('Eastern Time')
    expect(zoneName('Not/AZone', 0, 'en')).toBe('Not/AZone')
  })
})
