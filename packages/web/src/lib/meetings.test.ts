import { describe, expect, it } from 'vitest'
import { MEETING_JOIN_FEATURE } from '@agentconnect.md/protocol/meetings'
import { computerFixture } from '@/lib/computer-fixtures'
import { meetingDisplayName, meetingExposure, meetingLink, meetingPlaceKey, meetingPlaces } from './meetings'

const AGENT = '00000000-0000-4000-8000-000000000001'
const granted = { agentAccess: { mode: 'selected' as const, agents: [AGENT] } }
const meeting = (over: Partial<ReturnType<typeof computerFixture>['capabilities']> = {}) => ({
  ...computerFixture().capabilities,
  meeting: true,
  ...over
})

describe('meetingPlaces', () => {
  it('offers the daemon only when it reports meeting-join-v1, and never on the pool', () => {
    const base = { agentId: AGENT, computers: [], stored: null }
    expect(meetingPlaces({ ...base, daemonFeatures: [MEETING_JOIN_FEATURE], pool: false })[0]).toMatchObject({
      kind: 'daemon',
      blocked: null
    })
    expect(meetingPlaces({ ...base, daemonFeatures: [], pool: false })[0]).toMatchObject({ blocked: 'missing' })
    expect(meetingPlaces({ ...base, daemonFeatures: undefined, pool: false })[0]).toMatchObject({ blocked: 'missing' })
    expect(meetingPlaces({ ...base, daemonFeatures: [MEETING_JOIN_FEATURE], pool: true })[0]).toMatchObject({
      blocked: 'cloud'
    })
  })

  it('lists only the computers the agent may use, each with why it cannot join', () => {
    const computers = [
      computerFixture({ id: 'ok', ...granted, capabilities: meeting() }),
      computerFixture({ id: 'mac', os: 'macos', ...granted }),
      computerFixture({ id: 'old', ...granted }),
      computerFixture({
        id: 'watch',
        ...granted,
        capabilities: meeting(),
        policy: { ...computerFixture().policy, agentMode: 'view' }
      }),
      computerFixture({ id: 'other', capabilities: meeting() }),
      computerFixture({ id: 'gone', ...granted, status: 'revoked', capabilities: meeting() }),
      computerFixture({ id: 'temp', ...granted, allocation: 'ephemeral', capabilities: meeting() })
    ]
    const places = meetingPlaces({ agentId: AGENT, computers, daemonFeatures: [], pool: false, stored: null })
    expect(places.map((p) => [p.key, p.kind === 'gone' ? 'gone' : p.blocked])).toEqual([
      ['daemon', 'missing'],
      ['ok', null],
      ['mac', 'not-linux'],
      ['old', 'update'],
      ['watch', 'view-only']
    ])
  })

  it('keeps a stored computer the agent can no longer use, as one that cannot be picked', () => {
    const places = meetingPlaces({
      agentId: AGENT,
      computers: [],
      daemonFeatures: [],
      pool: false,
      stored: { kind: 'computer', computerId: 'c9' }
    })
    expect(places.at(-1)).toEqual({ kind: 'gone', key: 'c9', computerId: 'c9' })
    expect(meetingPlaceKey({ kind: 'computer', computerId: 'c9' })).toBe('c9')
    expect(meetingPlaceKey({ kind: 'daemon' })).toBe('daemon')
    expect(meetingPlaceKey(null)).toBe('')
  })
})

describe('meetingExposure', () => {
  it('warns of the shell first, then of a desktop takeover', () => {
    const policy = computerFixture().policy
    expect(meetingExposure(computerFixture({ policy: { ...policy, shell: 'on' } }))).toBe('shell')
    expect(meetingExposure(computerFixture({ policy: { ...policy, shell: 'ask' } }))).toBe('shell')
    // A managed Computer's shell is on unless its policy says otherwise.
    expect(meetingExposure(computerFixture({ kind: 'managed' }))).toBe('shell')
    expect(meetingExposure(computerFixture({ policy: { ...policy, shell: 'off' } }))).toBe('takeover')
    expect(
      meetingExposure(computerFixture({ capabilities: { ...computerFixture().capabilities, viewer: false } }))
    ).toBeNull()
  })
})

describe('meeting inputs', () => {
  it('accepts a one-line display name of up to 64 characters, empty meaning the agent name', () => {
    expect(meetingDisplayName('  Notes bot ')).toBe('Notes bot')
    expect(meetingDisplayName('   ')).toBe('')
    expect(meetingDisplayName('x'.repeat(65))).toBeNull()
    expect(meetingDisplayName('two\nlines')).toBeNull()
  })

  it('takes only Google Meet links and rebuilds them', () => {
    expect(meetingLink('https://meet.google.com/ABC-defg-hij?authuser=1')).toBe('https://meet.google.com/abc-defg-hij')
    expect(meetingLink('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
    expect(meetingLink('https://meet.example.test/abc-defg-hij')).toBeNull()
    expect(meetingLink('http://meet.google.com/abc-defg-hij')).toBeNull()
    expect(meetingLink('https://zoom.example.test/j/123')).toBeNull()
  })
})
