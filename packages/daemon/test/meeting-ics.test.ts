// The invite reader (meeting-notetaker.md §7): Google, Outlook and Apple shaped calendars, written here with example values only.
import { describe, expect, it } from 'vitest'
import { icsText, readMeetingInvite, zonedInstant } from '../src/meetings/ics.js'

const crlf = (lines: string[]) => lines.join('\r\n') + '\r\n'

// Google Calendar's shape: METHOD, a UTC time, a folded description, and the conference in its own property.
const GOOGLE = crlf([
  'BEGIN:VCALENDAR',
  'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  'VERSION:2.0',
  'CALSCALE:GREGORIAN',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'DTSTART:20261216T150000Z',
  'DTEND:20261216T160000Z',
  'DTSTAMP:20261215T090000Z',
  'ORGANIZER;CN=Alice Example:mailto:Alice@Corp.Example.Test',
  'UID:0a1b2c3d4e5f@google.com',
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=',
  ' TRUE;CN=helper@mail.example.test;X-NUM-GUESTS=0:mailto:helper@mail.example.test',
  'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Bob:mailto:bob@corp.example.test',
  'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij',
  'DESCRIPTION:Weekly planning\\, release notes.\\n\\nJoin with Google Meet: https://meet.google.c',
  ' om/abc-defg-hij\\nOr dial: +1 555-0100',
  'SEQUENCE:0',
  'STATUS:CONFIRMED',
  'SUMMARY:Release planning',
  'END:VEVENT',
  'END:VCALENDAR'
])

// Outlook's shape: a Windows zone name defined by the calendar's own VTIMEZONE, the link only in the description.
const OUTLOOK = crlf([
  'BEGIN:VCALENDAR',
  'METHOD:REQUEST',
  'PRODID:Microsoft Exchange Server 2010',
  'VERSION:2.0',
  'BEGIN:VTIMEZONE',
  'TZID:Pacific Standard Time',
  'BEGIN:STANDARD',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0700',
  'TZOFFSETTO:-0800',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0800',
  'TZOFFSETTO:-0700',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'ORGANIZER;CN="Carol Example":mailto:carol@contoso.example.test',
  'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=helper@mail.example.test:mailto:helper@mail.example.test',
  'DESCRIPTION;LANGUAGE=en-US:Agenda below.\\n\\nhttps://meet.google.com/abc-defg-hij\\n',
  'UID:040000008200E00074C5B7101A82E00800000000A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6E7F8A9B0',
  'SUMMARY;LANGUAGE=en-US:Design review',
  'DTSTART;TZID=Pacific Standard Time:20260715T100000',
  'DTEND;TZID=Pacific Standard Time:20260715T103000',
  'CLASS:PUBLIC',
  'SEQUENCE:2',
  'LOCATION;LANGUAGE=en-US:Google Meet',
  'END:VEVENT',
  'END:VCALENDAR'
])

// Apple Calendar's shape: an IANA zone, the link as URL, LF line endings and no METHOD of its own.
const APPLE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Apple Inc.//macOS 15.0//EN',
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:5F1E2D3C-4B5A-6978-8A9B-0C1D2E3F4A5B',
  'DTSTART;TZID=Europe/Berlin:20261216T090000',
  'DURATION:PT45M',
  'SUMMARY:Standup',
  'URL;VALUE=URI:https://meet.google.com/abc-defg-hij',
  'ORGANIZER;CN=Dana:mailto:dana@corp.example.test',
  'ATTENDEE;CN=Helper;PARTSTAT=NEEDS-ACTION:mailto:helper@mail.example.test',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\n')

describe('readMeetingInvite', () => {
  it('reads a Google invite: UTC times, the conference, folded lines, organizer and attendees', () => {
    const read = readMeetingInvite(GOOGLE)
    expect(read).toEqual({
      kind: 'invite',
      invite: {
        method: 'REQUEST',
        uid: '0a1b2c3d4e5f@google.com',
        sequence: 0,
        code: 'abc-defg-hij',
        ownConference: true,
        start: Date.parse('2026-12-16T15:00:00Z'),
        end: Date.parse('2026-12-16T16:00:00Z'),
        title: 'Release planning',
        organizer: 'alice@corp.example.test',
        attendees: ['alice@corp.example.test', 'helper@mail.example.test', 'bob@corp.example.test']
      }
    })
  })

  it('reads an Outlook invite in a zone its VTIMEZONE defines, with the link in the description', () => {
    const read = readMeetingInvite(OUTLOOK)
    if (read.kind !== 'invite') throw new Error(read.reason)
    // July is daylight time, UTC-7.
    expect(read.invite.start).toBe(Date.parse('2026-07-15T17:00:00Z'))
    expect(read.invite.end).toBe(Date.parse('2026-07-15T17:30:00Z'))
    expect(read.invite).toMatchObject({ code: 'abc-defg-hij', sequence: 2, title: 'Design review' })
    expect(read.invite.organizer).toBe('carol@contoso.example.test')
    // January is standard time, UTC-8.
    const winter = readMeetingInvite(OUTLOOK.replaceAll('20260715T10', '20270115T10'))
    expect(winter.kind === 'invite' && winter.invite.start).toBe(Date.parse('2027-01-15T18:00:00Z'))
  })

  it('reads an Apple invite: an IANA zone, a duration, the URL property and the method the mail gave', () => {
    const read = readMeetingInvite(APPLE, { method: 'request' })
    if (read.kind !== 'invite') throw new Error(read.reason)
    expect(read.invite).toMatchObject({
      method: 'REQUEST',
      uid: '5F1E2D3C-4B5A-6978-8A9B-0C1D2E3F4A5B',
      code: 'abc-defg-hij',
      start: Date.parse('2026-12-16T08:00:00Z'),
      end: Date.parse('2026-12-16T08:45:00Z'),
      attendees: ['dana@corp.example.test', 'helper@mail.example.test']
    })
  })

  it("reads a floating time in the requester's zone, else UTC", () => {
    const floating = GOOGLE.replace('DTSTART:20261216T150000Z', 'DTSTART:20261216T150000').replace(
      'DTEND:20261216T160000Z',
      'DTEND:20261216T160000'
    )
    const utc = readMeetingInvite(floating)
    expect(utc.kind === 'invite' && utc.invite.start).toBe(Date.parse('2026-12-16T15:00:00Z'))
    const zoned = readMeetingInvite(floating, { floatingZone: 'Asia/Tokyo' })
    expect(zoned.kind === 'invite' && zoned.invite.start).toBe(Date.parse('2026-12-16T06:00:00Z'))
  })

  it('reads a cancellation and the method it names', () => {
    const cancel = GOOGLE.replace('METHOD:REQUEST', 'METHOD:CANCEL').replace('SEQUENCE:0', 'SEQUENCE:1')
    const read = readMeetingInvite(cancel)
    expect(read.kind === 'invite' && read.invite).toMatchObject({ method: 'CANCEL', sequence: 1 })
  })

  it('has no code for an event without a Google Meet link, and never takes a lookalike host', () => {
    const none = readMeetingInvite(
      GOOGLE.replace('X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij\r\n', '').replaceAll(
        'meet.google.c',
        'meet.example.c'
      )
    )
    expect(none.kind === 'invite' && none.invite.code).toBeNull()
    const lookalike = readMeetingInvite(
      APPLE.replace('https://meet.google.com/abc-defg-hij', 'https://meet.google.com.example.test/abc-defg-hij')
    )
    expect(lookalike.kind === 'invite' && lookalike.invite.code).toBeNull()
  })

  it('leaves recurring and all-day events, and calendars with no event or no readable time', () => {
    expect(readMeetingInvite(GOOGLE.replace('SEQUENCE:0', 'RRULE:FREQ=WEEKLY;BYDAY=WE\r\nSEQUENCE:0'))).toEqual({
      kind: 'none',
      reason: 'recurring'
    })
    expect(readMeetingInvite(GOOGLE.replace('SEQUENCE:0', 'RECURRENCE-ID:20261216T150000Z\r\nSEQUENCE:0'))).toEqual({
      kind: 'none',
      reason: 'recurring'
    })
    const allDay = GOOGLE.replace('DTSTART:20261216T150000Z', 'DTSTART;VALUE=DATE:20261216').replace(
      'DTEND:20261216T160000Z',
      'DTEND;VALUE=DATE:20261217'
    )
    expect(readMeetingInvite(allDay)).toEqual({ kind: 'none', reason: 'all_day' })
    expect(readMeetingInvite('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')).toEqual({ kind: 'none', reason: 'no_event' })
    expect(readMeetingInvite('not a calendar')).toEqual({ kind: 'none', reason: 'no_event' })
    expect(
      readMeetingInvite(
        OUTLOOK.replaceAll('Pacific Standard Time', 'Nowhere Standard Time').replace(
          'TZID:Nowhere Standard Time',
          'TZID:Elsewhere'
        )
      )
    ).toEqual({ kind: 'none', reason: 'unreadable_time' })
    expect(readMeetingInvite(GOOGLE.replace('UID:0a1b2c3d4e5f@google.com\r\n', ''))).toEqual({
      kind: 'none',
      reason: 'no_uid'
    })
  })

  it('cuts a long title and caps the attendees', () => {
    const long = GOOGLE.replace('SUMMARY:Release planning', `SUMMARY:${'x'.repeat(300)}`)
    const read = readMeetingInvite(long)
    expect(read.kind === 'invite' && read.invite.title?.length).toBe(200)
    const many = Array.from({ length: 250 }, (_, i) => `ATTENDEE:mailto:p${i}@corp.example.test`).join('\r\n')
    const crowded = readMeetingInvite(GOOGLE.replace('SEQUENCE:0', `${many}\r\nSEQUENCE:0`))
    expect(crowded.kind === 'invite' && crowded.invite.attendees.length).toBe(200)
  })
})

describe('helpers', () => {
  it('undoes TEXT escapes', () => {
    expect(icsText('a\\, b\\; c\\\\d\\ne')).toBe('a, b; c\\d\ne')
  })

  it('turns a wall time in a zone into an instant, across a daylight change', () => {
    expect(zonedInstant(Date.UTC(2026, 6, 1, 12), 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 16))
    expect(zonedInstant(Date.UTC(2026, 11, 1, 12), 'America/New_York')).toBe(Date.UTC(2026, 11, 1, 17))
    expect(zonedInstant(Date.UTC(2026, 11, 1, 12), 'Not/AZone')).toBeUndefined()
  })
})
