import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CronDto } from './api'
import {
  cronEnded,
  cronHuman,
  cronNext,
  cronTimezoneInput,
  cronTimezoneSelectModel,
  cronUpdateInput,
  fmtNextRun,
  isIanaTimezone,
  zonedDay,
  zonedInstant,
  zonedWallClock
} from './cron'

afterEach(() => vi.useRealTimers())

describe('cronHuman', () => {
  it('reads the expression in the given console locale', () => {
    expect(cronHuman('0 9 * * 1', 'en')).toBe('At 09:00 AM, only on Monday')
    expect(cronHuman('0 9 * * 1', 'zh-CN')).toContain('09:00')
    expect(cronHuman('0 9 * * 1', 'zh-CN')).not.toContain('Monday')
  })

  it('falls back to the source locale and returns null for an unparseable expression', () => {
    expect(cronHuman('0 9 * * 1')).toBe('At 09:00 AM, only on Monday')
    expect(cronHuman('not a cron')).toBeNull()
  })
})

describe('cronNext', () => {
  it('computes the next absolute fire time in the stored IANA timezone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:30:00.000Z'))

    expect(cronNext('0 9 * * *', 'UTC')?.toISOString()).toBe('2026-01-01T09:00:00.000Z')
    expect(cronNext('0 9 * * *', 'Asia/Tokyo')?.toISOString()).toBe('2026-01-02T00:00:00.000Z')
  })

  it('has no next run past a schedule’s end, and counts a fire exactly at it', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:30:00.000Z'))

    expect(cronNext('0 9 * * *', 'UTC', '2026-01-01T09:00:00.000Z')?.toISOString()).toBe('2026-01-01T09:00:00.000Z')
    expect(cronNext('0 9 * * *', 'UTC', '2026-01-01T08:59:59.000Z')).toBeNull()
    expect(cronNext('0 9 * * *', 'UTC', null)?.toISOString()).toBe('2026-01-01T09:00:00.000Z')
  })
})

describe('fmtNextRun', () => {
  // 2026-01-01T20:30Z is still Jan 1 in UTC but already Jan 2 in Tokyo, so "Today" has to be
  // decided in the zone being rendered rather than in the viewer's.
  const evening = new Date('2026-01-01T20:30:00.000Z')

  // The wall clock is derived, not spelled out: `fmtNextRun` formats with the runtime's own locale,
  // so a literal "8:30 PM" would fail on a 24-hour runner for a reason these tests are not about.
  // The zone axis they ARE about stays real — each pair asserts the two zones differ first.
  const wall = (d: Date, timeZone: string) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone })

  it("names the calendar day of the zone it renders in, not the viewer's", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'))

    expect(wall(evening, 'UTC')).not.toBe(wall(evening, 'Asia/Tokyo'))
    expect(fmtNextRun(evening, 'UTC')).toBe(`Today ${wall(evening, 'UTC')}`)
    expect(fmtNextRun(evening, 'Asia/Tokyo')).toBe(`Tomorrow ${wall(evening, 'Asia/Tokyo')}`)
  })

  it('renders the same instant at the wall clock of each zone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const morning = new Date('2026-01-01T09:00:00.000Z')

    expect(wall(morning, 'UTC')).not.toBe(wall(morning, 'Asia/Shanghai'))
    expect(fmtNextRun(morning, 'UTC')).toBe(`Today ${wall(morning, 'UTC')}`)
    expect(fmtNextRun(morning, 'Asia/Shanghai')).toBe(`Today ${wall(morning, 'Asia/Shanghai')}`)
  })

  it('stays relative inside the hour, where a duration reads the same in every zone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T09:00:00.000Z'))

    const soon = new Date('2026-01-01T09:20:00.000Z')
    expect(fmtNextRun(soon, 'UTC')).toBe('in 20 min')
    expect(fmtNextRun(soon, 'Asia/Tokyo')).toBe('in 20 min')
    expect(fmtNextRun(null, 'UTC')).toBe('—')
  })
})

describe('zonedDay', () => {
  it('splits one instant across two calendar days by zone', () => {
    const instant = new Date('2026-01-01T20:30:00.000Z')
    expect(zonedDay(instant, 'UTC')).toBe('2026-01-01')
    expect(zonedDay(instant, 'Asia/Tokyo')).toBe('2026-01-02')
  })
})

describe('cronEnded', () => {
  it('is true only once the end has passed', () => {
    const now = new Date('2026-01-01T10:00:00.000Z').getTime()
    expect(cronEnded({ until: '2026-01-01T09:59:59.000Z' }, now)).toBe(true)
    expect(cronEnded({ until: '2026-01-01T10:00:00.000Z' }, now)).toBe(false)
    expect(cronEnded({ until: null }, now)).toBe(false)
  })
})

describe('a schedule’s end on its own clock', () => {
  it('reads an instant as the wall-clock time of the zone, and back', () => {
    expect(zonedWallClock('2026-01-01T10:00:30.000Z', 'Asia/Shanghai')).toBe('2026-01-01T18:00')
    expect(zonedInstant('2026-01-01T18:00', 'Asia/Shanghai')).toBe('2026-01-01T10:00:00.000Z')
    expect(zonedInstant('2026-01-01T18:00', 'UTC')).toBe('2026-01-01T18:00:00.000Z')
  })

  it('uses the offset in force at that time across a clock change', () => {
    // New York is UTC-5 before 2026-03-08 02:00 and UTC-4 after it.
    expect(zonedInstant('2026-03-07T09:00', 'America/New_York')).toBe('2026-03-07T14:00:00.000Z')
    expect(zonedInstant('2026-03-08T09:00', 'America/New_York')).toBe('2026-03-08T13:00:00.000Z')
    expect(zonedWallClock('2026-03-08T13:00:00.000Z', 'America/New_York')).toBe('2026-03-08T09:00')
  })

  it('answers nothing for a time or a zone it cannot read', () => {
    expect(zonedInstant('tomorrow', 'UTC')).toBeNull()
    expect(zonedInstant('2026-01-01T18:00', 'Mars/Olympus')).toBeNull()
    expect(zonedWallClock('not a date', 'UTC')).toBe('')
  })
})

describe('cronUpdateInput', () => {
  const cron: CronDto = {
    id: 'cron-1',
    orgId: 'org-1',
    agentId: 'agent-1',
    name: 'daily',
    schedule: '0 9 * * *',
    timezone: 'America/New_York',
    targetPlatform: 'slack',
    targetChannel: null,
    targetIntegrationId: null,
    trigger: 'daily report',
    enabled: true,
    until: null,
    lastRunAt: null,
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastModifiedBy: null,
    lastModifiedAt: '2026-01-01T00:00:00.000Z',
    visibility: 'org',
    sharedWith: [],
    canEdit: true,
    canManageSharing: true
  }

  it('builds every edit from the stored timezone and applies only explicit overrides', () => {
    expect(cronUpdateInput(cron, { enabled: false })).toMatchObject({
      agentId: 'agent-1',
      schedule: '0 9 * * *',
      timezone: 'America/New_York',
      trigger: 'daily report',
      enabled: false
    })
    expect(cronUpdateInput({ ...cron, agentId: null })).toBeNull()
  })

  it('omits a blank timezone only on create and rejects clearing it on edit', () => {
    expect(cronTimezoneInput(null, '')).toEqual({})
    expect(cronTimezoneInput(cron, '')).toBeNull()
    expect(cronTimezoneInput(cron, 'Mars/Olympus_Mons')).toBeNull()
    expect(cronTimezoneInput(cron, ' Asia/Singapore ')).toEqual({ timezone: 'Asia/Singapore' })
  })

  it('submits an explicit timezone on create', () => {
    expect(cronTimezoneInput(null, 'Asia/Singapore')).toEqual({ timezone: 'Asia/Singapore' })
  })

  it('passes through only an unchanged stored timezone that Intl does not recognize', () => {
    const legacyCron = { ...cron, timezone: 'Legacy/Stored_Zone' }

    expect(isIanaTimezone(legacyCron.timezone)).toBe(false)
    expect(cronTimezoneInput(legacyCron, 'Legacy/Stored_Zone')).toEqual({ timezone: 'Legacy/Stored_Zone' })
    expect(cronTimezoneInput(legacyCron, 'Legacy/New_Zone')).toBeNull()
  })

  it('rejects a whitespace-modified stored timezone that Intl does not recognize', () => {
    const legacyCron = { ...cron, timezone: 'Legacy/Stored_Zone' }

    expect(cronTimezoneInput(legacyCron, ' Legacy/Stored_Zone ')).toBeNull()
  })
})

describe('cronTimezoneSelectModel', () => {
  const supportedTimezones = ['UTC', 'Asia/Singapore']

  it('defaults a new cron to the browser timezone and flags that option', () => {
    expect(cronTimezoneSelectModel(null, 'Asia/Singapore', supportedTimezones)).toEqual({
      initialValue: 'Asia/Singapore',
      options: [
        { value: 'Asia/Singapore', browserDefault: true },
        { value: 'UTC', browserDefault: false }
      ]
    })
  })

  it('preserves a stored timezone omitted from the supported list and flags nothing while editing', () => {
    expect(cronTimezoneSelectModel('US/Eastern', 'Asia/Singapore', supportedTimezones)).toEqual({
      initialValue: 'US/Eastern',
      options: [
        { value: 'Asia/Singapore', browserDefault: false },
        { value: 'US/Eastern', browserDefault: false },
        { value: 'UTC', browserDefault: false }
      ]
    })
  })

  it('falls back to the browser timezone and UTC when the supported list is empty', () => {
    expect(cronTimezoneSelectModel(null, 'Asia/Singapore', [])).toEqual({
      initialValue: 'Asia/Singapore',
      options: [
        { value: 'Asia/Singapore', browserDefault: true },
        { value: 'UTC', browserDefault: false }
      ]
    })
  })
})

describe('isIanaTimezone', () => {
  it('accepts IANA zones and rejects arbitrary labels', () => {
    expect(isIanaTimezone('Asia/Singapore')).toBe(true)
    expect(isIanaTimezone('+01:00')).toBe(false)
    expect(isIanaTimezone('Mars/Olympus_Mons')).toBe(false)
    expect(isIanaTimezone('')).toBe(false)
  })
})
