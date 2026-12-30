import { describe, expect, it } from 'vitest'
import { agentMeetingsSpecOf, meetingDisplayNameOf } from './meetings.js'

describe('the spec projection', () => {
  const agent = { name: 'notes-bot', displayName: 'Notes Bot' }

  it('is null without the integration', () => {
    expect(agentMeetingsSpecOf(false, agent)).toBeNull()
  })

  it("ships the agent's name as the display name, and the fields older daemons require", () => {
    expect(agentMeetingsSpecOf(true, agent)).toEqual({
      location: { kind: 'daemon' },
      displayName: 'Notes Bot',
      notes: true
    })
    expect(agentMeetingsSpecOf(true, { name: 'notes-bot', displayName: null })?.displayName).toBe('notes-bot')
  })

  it('fits a long or multi-line agent name to one line of 64 characters', () => {
    expect(meetingDisplayNameOf('a\nb')).toBe('a b')
    expect(meetingDisplayNameOf('x'.repeat(80))).toHaveLength(64)
    expect(meetingDisplayNameOf('\n')).toBe('Agent')
  })
})
