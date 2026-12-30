import { describe, expect, it } from 'vitest'
import { AgentMeetingsSpec, meetUrl, parseMeetCode } from './meetings.js'
import { AgentSpec } from './frames/agent.js'
import { ComputerCapabilitiesSchema } from './frames/computer.js'
import { ComputerChannelGrantRequest } from './frames/computer-channel.js'

const MEETING = '00000000-0000-4000-8000-0000000000aa'
const COMPUTER = '00000000-0000-4000-8000-000000000001'

describe('parseMeetCode (meeting-notetaker.md §3)', () => {
  it('accepts a Meet link or a bare code and returns the lower-case code', () => {
    for (const input of [
      'abc-defg-hij',
      ' ABC-DEFG-HIJ ',
      'https://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij/',
      'https://MEET.Google.com/ABC-defg-hij',
      'https://meet.google.com/abc-defg-hij?authuser=0&hs=1',
      'https://meet.google.com/abc-defg-hij#later',
      'https://meet.google.com:443/abc-defg-hij'
    ]) {
      expect(parseMeetCode(input), input).toBe('abc-defg-hij')
    }
  })

  it('refuses any other host, scheme, path or code shape', () => {
    for (const input of [
      '',
      'abc-defg-hi',
      'abcd-efg-hij',
      'abc-defg-hij1',
      'abc_defg_hij',
      'http://meet.google.com/abc-defg-hij',
      'https://meet.google.com.example.test/abc-defg-hij',
      'https://example.test/abc-defg-hij',
      'https://evil.example/https://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij/extra',
      'https://meet.google.com/lookup/abc-defg-hij',
      'https://meet.google.com/',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://user@meet.google.com/abc-defg-hij',
      'javascript:alert(1)//abc-defg-hij'
    ]) {
      expect(parseMeetCode(input), input).toBeNull()
    }
  })

  it('rebuilds the only URL a browser opens', () => {
    expect(meetUrl('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
    expect(() => meetUrl('https://meet.google.com/abc-defg-hij')).toThrow()
  })
})

describe('the spec’s meetings', () => {
  it('rides the agent spec as value, null or absent', () => {
    const base = AgentSpec.parse({ name: 'a', runtime: 'claude' })
    expect(base.meetings).toBeUndefined()
    expect(AgentSpec.parse({ name: 'a', runtime: 'claude', meetings: null }).meetings).toBeNull()
    const meetings = { location: { kind: 'daemon' as const }, displayName: 'Agent', notes: true }
    expect(AgentSpec.parse({ name: 'a', runtime: 'claude', meetings }).meetings).toEqual(meetings)
    expect(AgentMeetingsSpec.safeParse({ ...meetings, location: null }).success).toBe(false)
  })
})

describe('what the first notetaker still sends', () => {
  it('is ignored: a Computer’s meeting capability and a grant’s meeting', () => {
    expect(ComputerCapabilitiesSchema.parse({ meeting: true })).toEqual(ComputerCapabilitiesSchema.parse({}))
    const request = { computerId: COMPUTER, agentId: COMPUTER, sessionId: 's1' }
    expect(ComputerChannelGrantRequest.parse({ ...request, meetingId: MEETING })).toEqual(request)
  })
})
