import { describe, expect, it } from 'vitest'
import {
  MEETING_SESSION_TOKEN_MAX_TTL_MS,
  RunnerToService,
  ServiceToRunner,
  meetingRouteTicket,
  meetingSessionToken,
  type MeetingSessionTokenClaims
} from './meeting-service.js'

const key = Buffer.alloc(32, 7)
const other = Buffer.alloc(32, 8)
const now = 1_800_000_000_000
const agent = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const daemon = '4c1a7e2b-9d3f-4a6b-8e5c-7f2d1b0a9c33'

const join: MeetingSessionTokenClaims = {
  aud: 'meeting',
  kid: 'k1',
  iat: now,
  exp: now + 60_000,
  scp: 'join',
  org: 'org-1',
  agt: agent,
  ses: 'session-1',
  dmn: daemon,
  usr: 'user-1',
  agn: 'Helper',
  rte: 'amrt1.x.y'
}

describe('meeting session token', () => {
  it('verifies what it signed with the named key', () => {
    const token = meetingSessionToken.sign(join, key)
    expect(meetingSessionToken.verify(token, (kid) => (kid === 'k1' ? key : undefined), now)).toEqual(join)
  })

  it('refuses another key, an unknown kid, an expired token and a tampered body', () => {
    const token = meetingSessionToken.sign(join, key)
    expect(meetingSessionToken.verify(token, () => other, now)).toBeNull()
    expect(meetingSessionToken.verify(token, () => undefined, now)).toBeNull()
    expect(meetingSessionToken.verify(token, () => key, join.exp)).toBeNull()
    const [prefix, , mac] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ ...join, org: 'org-2' })).toString('base64url')
    expect(meetingSessionToken.verify(`${prefix}.${forged}.${mac}`, () => key, now)).toBeNull()
  })

  it('refuses a join token without its requester and a lifetime over five minutes', () => {
    const { usr: _usr, ...noRequester } = join
    expect(() => meetingSessionToken.sign(noRequester, key)).toThrow()
    expect(() => meetingSessionToken.sign({ ...join, exp: now + MEETING_SESSION_TOKEN_MAX_TTL_MS + 1 }, key)).toThrow()
  })

  it('takes a use token without join claims and strips unknown claims', () => {
    const use = {
      aud: 'meeting',
      kid: 'k1',
      iat: now,
      exp: now + 1000,
      scp: 'use',
      org: 'o',
      agt: agent,
      ses: 's',
      dmn: daemon
    } as const
    const token = meetingSessionToken.sign({ ...use, extra: 1 } as MeetingSessionTokenClaims, key)
    expect(meetingSessionToken.verify(token, () => key, now)).toEqual(use)
  })

  it('is never read as a routing ticket', () => {
    expect(meetingRouteTicket.read(meetingSessionToken.sign(join, key))).toBeNull()
  })
})

describe('meeting routing ticket', () => {
  it('signs and verifies with a key only the CP holds', () => {
    const claims = { tid: daemon, org: 'o', agt: agent, ses: 's', usr: 'u', iat: now, exp: now + 3_600_000 }
    const ticket = meetingRouteTicket.sign(claims, key)
    expect(meetingRouteTicket.verify(ticket, () => key, now)).toEqual(claims)
    expect(meetingRouteTicket.verify(ticket, () => other, now)).toBeNull()
  })
})

describe('runner frames', () => {
  it('parses each direction by type', () => {
    expect(RunnerToService.parse({ type: 'runner/heartbeat', state: 'idle' })).toEqual({
      type: 'runner/heartbeat',
      state: 'idle'
    })
    expect(ServiceToRunner.parse({ type: 'runner/ack', n: 3 })).toEqual({ type: 'runner/ack', n: 3 })
    expect(RunnerToService.safeParse({ type: 'runner/ack', n: 3 }).success).toBe(false)
  })
})
