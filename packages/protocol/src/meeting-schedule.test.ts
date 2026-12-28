import { describe, expect, it } from 'vitest'
import {
  firstMeetingDate,
  isMeetingDate,
  isMeetingZone,
  meetingInstant,
  nextMeetingDate,
  type MeetingRepeat
} from './meeting-schedule.js'

const at = (date: string, time: string, zone: string) => new Date(meetingInstant(date, time, zone)).toISOString()

describe('a scheduled join’s times (google-meeting-service.md §14.1)', () => {
  it.each<[MeetingRepeat, string, string | null]>([
    ['none', '2027-01-05', null],
    ['daily', '2027-02-28', '2027-03-01'],
    ['weekdays', '2027-01-07', '2027-01-08'],
    ['weekdays', '2027-01-08', '2027-01-11'],
    ['weekly', '2027-12-28', '2028-01-04'],
    ['biweekly', '2027-01-05', '2027-01-19']
  ])('%s after %s is %s', (repeat, date, next) => expect(nextMeetingDate(date, repeat)).toBe(next))

  it('starts every weekday from a weekend on the Monday, and nothing else', () => {
    expect(firstMeetingDate('2027-01-09', 'weekdays')).toBe('2027-01-11')
    expect(firstMeetingDate('2027-01-10', 'weekdays')).toBe('2027-01-11')
    expect(firstMeetingDate('2027-01-09', 'daily')).toBe('2027-01-09')
  })

  it('keeps the wall clock through a change of the clocks, both ways and on both sides of UTC', () => {
    expect(at('2027-03-13', '10:00', 'America/New_York')).toBe('2027-03-13T15:00:00.000Z')
    expect(at('2027-03-14', '10:00', 'America/New_York')).toBe('2027-03-14T14:00:00.000Z')
    expect(at('2027-11-07', '10:00', 'America/New_York')).toBe('2027-11-07T15:00:00.000Z')
    expect(at('2027-03-28', '10:00', 'Europe/Berlin')).toBe('2027-03-28T08:00:00.000Z')
    expect(at('2027-10-31', '10:00', 'Europe/Berlin')).toBe('2027-10-31T09:00:00.000Z')
    expect(at('2027-01-05', '10:00', 'Asia/Singapore')).toBe('2027-01-05T02:00:00.000Z')
    expect(at('2027-01-05', '00:15', 'Pacific/Kiritimati')).toBe('2027-01-04T10:15:00.000Z')
  })

  it('moves a time the clocks skip on by the gap, and takes the first of one that comes twice', () => {
    expect(at('2027-03-14', '02:30', 'America/New_York')).toBe('2027-03-14T07:30:00.000Z')
    expect(at('2027-11-07', '01:30', 'America/New_York')).toBe('2027-11-07T05:30:00.000Z')
    expect(at('2027-03-28', '02:30', 'Europe/Berlin')).toBe('2027-03-28T01:30:00.000Z')
    expect(at('2027-10-31', '02:30', 'Europe/Berlin')).toBe('2027-10-31T00:30:00.000Z')
  })

  it('knows a real date and a named zone', () => {
    expect([isMeetingDate('2027-02-28'), isMeetingDate('2027-02-30'), isMeetingDate('soon')]).toEqual([
      true,
      false,
      false
    ])
    expect([
      isMeetingZone('Asia/Singapore'),
      isMeetingZone('UTC'),
      isMeetingZone('+08:00'),
      isMeetingZone('Mars/X')
    ]).toEqual([true, true, false, false])
  })
})
