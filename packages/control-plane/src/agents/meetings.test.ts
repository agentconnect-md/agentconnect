import { describe, expect, it } from 'vitest'
import { agentMeetingsSpecOf, meetingDisplayNameOf, meetingsSettingOf, resolveMeetingsSetting } from './meetings.js'

const COMPUTER = '00000000-0000-4000-8000-000000000001'
const ACK = { userId: 'user-1', at: '2026-12-15T00:00:00.000Z' }
const ON = { enabled: true, location: { kind: 'daemon' as const }, notes: true }

describe('resolveMeetingsSetting (meeting-notetaker.md §8)', () => {
  it('refuses the first switch-on without the notice and records who confirmed it', () => {
    expect(resolveMeetingsSetting(undefined, ON, undefined)).toEqual({ kind: 'refused' })
    expect(resolveMeetingsSetting(undefined, ON, ACK)).toEqual({ kind: 'store', setting: { ...ON, acknowledged: ACK } })
  })

  it('saves a setting that stays off without asking', () => {
    const off = { ...ON, enabled: false }
    expect(resolveMeetingsSetting(undefined, off, undefined)).toEqual({ kind: 'store', setting: off })
  })

  it('keeps the first acknowledgement, never the client one or a later one', () => {
    const stored = { ...ON, acknowledged: ACK }
    const forged = { ...ON, acknowledged: { userId: 'someone-else', at: '2027-01-01T00:00:00.000Z' } }
    const later = { userId: 'user-2', at: '2027-01-01T00:00:00.000Z' }
    expect(resolveMeetingsSetting(stored, forged, later)).toEqual({ kind: 'store', setting: stored })
    expect(resolveMeetingsSetting(undefined, forged, undefined)).toEqual({ kind: 'refused' })
  })

  it('clears with null, keeping only an acknowledgement already given', () => {
    expect(resolveMeetingsSetting(ON, null, ACK)).toEqual({ kind: 'clear' })
    expect(resolveMeetingsSetting({ ...ON, acknowledged: ACK }, null, undefined)).toEqual({
      kind: 'store',
      setting: { enabled: false, location: null, notes: true, acknowledged: ACK }
    })
  })
})

describe('the spec projection', () => {
  const agent = { name: 'notes-bot', displayName: 'Notes Bot' }
  const computer = { enabled: true, location: { kind: 'computer' as const, computerId: COMPUTER }, notes: false }

  it('is null with the switch off, the setting off or no location', () => {
    expect(agentMeetingsSpecOf(false, computer, agent)).toBeNull()
    expect(agentMeetingsSpecOf(true, undefined, agent)).toBeNull()
    expect(agentMeetingsSpecOf(true, { ...computer, enabled: false }, agent)).toBeNull()
    expect(agentMeetingsSpecOf(true, { ...computer, location: null }, agent)).toBeNull()
  })

  it('ships the location, the notes choice and a display name defaulting to the agent name', () => {
    expect(agentMeetingsSpecOf(true, computer, agent)).toEqual({
      location: computer.location,
      displayName: 'Notes Bot',
      notes: false
    })
    expect(agentMeetingsSpecOf(true, computer, { name: 'notes-bot', displayName: null })?.displayName).toBe('notes-bot')
    expect(agentMeetingsSpecOf(true, { ...computer, displayName: 'Scribe' }, agent)?.displayName).toBe('Scribe')
  })

  it("follows only the agent's integration where a meeting service is configured, ignoring the first build's setting", () => {
    const noPlace = { enabled: true, location: null, notes: true }
    const shipped = { location: { kind: 'daemon' }, displayName: 'Notes Bot', notes: true }
    expect(agentMeetingsSpecOf(true, noPlace, agent, true)).toEqual(shipped)
    expect(agentMeetingsSpecOf(true, undefined, agent, true)).toEqual(shipped)
    expect(agentMeetingsSpecOf(true, { ...computer, displayName: 'Scribe' }, agent, true)).toEqual(shipped)
    expect(agentMeetingsSpecOf(true, noPlace, agent, false)).toBeNull()
    expect(agentMeetingsSpecOf(false, noPlace, agent, true)).toBeNull()
  })

  it('fits a long or multi-line agent name to one line of 64 characters', () => {
    expect(meetingDisplayNameOf('a\nb')).toBe('a b')
    expect(meetingDisplayNameOf('x'.repeat(80))).toHaveLength(64)
    expect(meetingDisplayNameOf('\n')).toBe('Agent')
  })

  it('reads an unreadable stored setting as none', () => {
    expect(meetingsSettingOf({ enabled: 'yes' })).toBeUndefined()
    expect(meetingsSettingOf(null)).toBeUndefined()
    expect(meetingsSettingOf(ON)).toEqual(ON)
  })
})
