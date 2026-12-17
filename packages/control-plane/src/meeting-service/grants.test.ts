import { describe, expect, it } from 'vitest'
import {
  MEETING_ROUTE_TICKET_MAX_TTL_MS,
  MEETING_SESSION_TOKEN_MAX_TTL_MS,
  meetingRouteTicket,
  meetingSessionToken,
  meetingTokenKeyId,
  type MeetingGrantRequest
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import { OrgId } from '../domain/ids.js'
import type { OrgStanding, OrgStandingVerdict } from '../key-server/org-standing.js'
import { MeetingGrants, type MeetingGrantAgent } from './grants.js'
import { MEETING_TOKEN_KEY_REREAD_MS, MeetingServiceKeys } from './keys.js'

const ORG = OrgId('org-1')
const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const DAEMON = '4c1a7e2b-9d3f-4a6b-8e5c-7f2d1b0a9c33'
const KEY = 'meeting-token-key-0123456789abcdefghijklmn'
const SERVICE_URL = 'https://meetings.example.test'

function clockAt(ms: number): Clock & { now(): number; set(ms: number): void } {
  let current = ms
  return {
    now: () => current,
    set: (next: number) => void (current = next),
    setTimeout: () => 0 as never,
    clearTimeout: () => undefined
  }
}

function standingOf(verdict: OrgStandingVerdict): OrgStanding & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    check: async (orgId) => {
      asked.push(orgId)
      return verdict
    }
  }
}

const agent = (enabled: boolean): MeetingGrantAgent => ({
  id: AGENT as MeetingGrantAgent['id'],
  name: 'helper',
  displayName: 'Helper\nBot',
  meetings: { enabled, location: null, notes: true }
})

function build(opts: { standing?: OrgStanding; orgEnabled?: boolean; keyText?: () => string } = {}) {
  const clock = clockAt(1_800_000_000_000)
  const reads: string[] = []
  const keys = new MeetingServiceKeys({
    tokenKeyFile: '/var/run/key',
    signingRoot: 'signing-root-0123456789abcdefghijklmnop',
    clock,
    read: async (path) => {
      reads.push(path)
      return opts.keyText?.() ?? `${KEY}\n`
    }
  })
  const grants = new MeetingGrants({
    serviceUrl: SERVICE_URL,
    keys,
    clock,
    ...(opts.standing ? { standing: opts.standing } : {}),
    ...(opts.orgEnabled !== undefined ? { orgEnabled: async () => opts.orgEnabled! } : {})
  })
  return { grants, keys, clock, reads }
}

const join: MeetingGrantRequest = { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-1' }
const use: MeetingGrantRequest = { agentId: AGENT, sessionId: 'session-1', scope: 'use' }
const key = Buffer.from(KEY)

describe('meeting grants', () => {
  it('signs a five-minute join token with the shared key, its kid, the requester, the agent name and a ticket', async () => {
    const { grants, keys, clock } = build()
    const result = await grants.grant(ORG, agent(true), DAEMON, join)
    if (!result.ok) throw new Error(result.message)
    expect(result.serviceUrl).toBe(SERVICE_URL)
    expect(Date.parse(result.expiresAt)).toBe(clock.now() + MEETING_SESSION_TOKEN_MAX_TTL_MS)
    const claims = meetingSessionToken.verify(
      result.token,
      (kid) => (kid === meetingTokenKeyId(key) ? key : undefined),
      clock.now()
    )
    expect(claims).toMatchObject({
      aud: 'meeting',
      scp: 'join',
      org: ORG,
      agt: AGENT,
      ses: 'session-1',
      dmn: DAEMON,
      usr: 'user-1',
      agn: 'Helper Bot'
    })
    // The ticket only the CP can read routes back to this session and requester for 48 hours.
    const ticket = grants.readTicket(claims!.rte!)
    expect(ticket).toMatchObject({ org: ORG, agt: AGENT, ses: 'session-1', usr: 'user-1' })
    expect(ticket!.exp - ticket!.iat).toBe(MEETING_ROUTE_TICKET_MAX_TTL_MS)
    expect(meetingRouteTicket.verify(claims!.rte!, () => key, clock.now())).toBeNull()
    expect(meetingRouteTicket.verify(claims!.rte!, () => keys.routeKey, clock.now())).not.toBeNull()
  })

  it('refuses a forged, foreign or expired ticket', async () => {
    const { grants, clock } = build()
    const result = await grants.grant(ORG, agent(true), DAEMON, join)
    if (!result.ok) throw new Error(result.message)
    const rte = meetingSessionToken.read(result.token)!.rte!
    const [prefix, body] = rte.split('.')
    expect(grants.readTicket(`${prefix}.${body}.${Buffer.alloc(32).toString('base64url')}`)).toBeNull()
    expect(build().grants.readTicket(rte)).not.toBeNull()
    const other = new MeetingGrants({
      serviceUrl: SERVICE_URL,
      keys: new MeetingServiceKeys({ tokenKeyFile: '/k', signingRoot: 'another-root-0123456789abcdefghij', clock }),
      clock
    })
    expect(other.readTicket(rte)).toBeNull()
    clock.set(clock.now() + MEETING_ROUTE_TICKET_MAX_TTL_MS)
    expect(grants.readTicket(rte)).toBeNull()
  })

  it('gives a use token only the session claims and asks no standing', async () => {
    const standing = standingOf({ allowed: false, reason: 'suspended', status: 402, message: 'suspended' })
    const { grants, clock } = build({ standing, orgEnabled: false })
    const result = await grants.grant(ORG, agent(false), DAEMON, use)
    if (!result.ok) throw new Error(result.message)
    const claims = meetingSessionToken.verify(result.token, () => key, clock.now())
    expect(claims).toMatchObject({ scp: 'use', ses: 'session-1', dmn: DAEMON })
    expect(claims).not.toHaveProperty('rte')
    expect(standing.asked).toEqual([])
  })

  it('refuses a join while the organization or the agent has the integration off, or with no person', async () => {
    expect(await build({ orgEnabled: false }).grants.grant(ORG, agent(true), DAEMON, join)).toMatchObject({
      ok: false,
      code: 'not_enabled'
    })
    expect(await build().grants.grant(ORG, agent(false), DAEMON, join)).toMatchObject({
      ok: false,
      code: 'not_enabled'
    })
    const { requesterUserId: _person, ...nobody } = join
    expect(await build().grants.grant(ORG, agent(true), DAEMON, nobody)).toMatchObject({
      ok: false,
      code: 'no_requester'
    })
  })

  it('asks the key server once per join: suspended refuses in its words, no answer fails closed', async () => {
    const suspended = standingOf({ allowed: false, reason: 'suspended', status: 402, message: 'Add credit first.' })
    expect(await build({ standing: suspended }).grants.grant(ORG, agent(true), DAEMON, join)).toEqual({
      ok: false,
      code: 'org_suspended',
      message: 'Add credit first.'
    })
    expect(suspended.asked).toEqual([ORG])
    const silent = standingOf({ allowed: false, reason: 'unavailable', message: 'fetch failed' })
    expect(await build({ standing: silent }).grants.grant(ORG, agent(true), DAEMON, join)).toMatchObject({
      ok: false,
      code: 'standing_unavailable'
    })
    const allowed = standingOf({ allowed: true })
    expect(await build({ standing: allowed }).grants.grant(ORG, agent(true), DAEMON, join)).toMatchObject({ ok: true })
  })

  it('signs with the first key of the file while a second one rotates in', async () => {
    const next = 'next-meeting-token-key-0123456789abcdefghij'
    const { grants, clock } = build({ keyText: () => `${KEY}\n${next}\n` })
    const result = await grants.grant(ORG, agent(true), DAEMON, use)
    if (!result.ok) throw new Error(result.message)
    expect(meetingSessionToken.read(result.token)?.kid).toBe(meetingTokenKeyId(key))
    expect(meetingSessionToken.verify(result.token, () => Buffer.from(next), clock.now())).toBeNull()
  })

  it('re-reads the key file once a minute and refuses a key under 32 bytes', async () => {
    let text = KEY
    const { grants, clock, reads } = build({ keyText: () => text })
    await grants.grant(ORG, agent(true), DAEMON, use)
    await grants.grant(ORG, agent(true), DAEMON, use)
    expect(reads).toHaveLength(1)
    text = 'short'
    clock.set(clock.now() + MEETING_TOKEN_KEY_REREAD_MS)
    await expect(grants.grant(ORG, agent(true), DAEMON, use)).rejects.toThrow(/32 bytes/)
    expect(reads).toHaveLength(2)
  })
})
