import { describe, expect, it } from 'vitest'
import {
  MEETING_SESSION_TOKEN_MAX_TTL_MS,
  MeetingGrantRequest,
  MeetingGrantResult,
  RunnerToService,
  ServiceToRunner,
  SessionMeetingEvent,
  SessionMeetingEventResult,
  TranscriptSegmentOut,
  meetingRouteTicket,
  meetingSessionToken,
  meetingTokenKeyId,
  parseMeetingTokenKeys,
  runnerFileSeq,
  type MeetingSessionTokenClaims
} from './meeting-service.js'
import { AnyFrame } from './frame.js'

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

  it('keeps what sets a transcript segment apart: the chat the agent posted and the marks of its name (§9.2)', () => {
    const at = { seq: 1, startMs: 0, endMs: 0, text: 'Yes.' }
    for (const segment of [
      { ...at, speaker: 'Helper', chat: true },
      { ...at, mentioned: true },
      { ...at, speaker: 'Ana' }
    ])
      expect(TranscriptSegmentOut.parse(segment)).toEqual(segment)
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

describe('meeting token key file', () => {
  it('reads one key per line, the first signing, with a kid both sides derive alike', () => {
    const first = 'a'.repeat(40)
    const second = 'b'.repeat(32)
    const keys = parseMeetingTokenKeys(`${first}\r\n\n  ${second}  \nshort\n`)
    expect(keys.map((k) => k.key.toString())).toEqual([first, second])
    expect(keys[0]!.kid).toBe(meetingTokenKeyId(Buffer.from(first)))
    expect(keys[0]!.kid).not.toBe(keys[1]!.kid)
    expect(keys[0]!.kid).toMatch(/^[\w-]{16}$/)
    expect(parseMeetingTokenKeys('')).toEqual([])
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

describe('what a runner may upload (§9.4)', () => {
  it.each([
    ['audio', 0],
    ['video-1', 1],
    ['video-1000', 1000],
    ['video-1001', undefined],
    ['video-0', undefined],
    ['video-01', undefined],
    ['video', undefined],
    ['transcript', undefined]
  ])('reads %s as %s', (kind, seq) => expect(runnerFileSeq(kind)).toBe(seq))
})

describe('daemon wire frames', () => {
  const envelope = (type: string, payload: unknown) => ({
    v: 1,
    id: '00000000-0000-4000-8000-000000000001',
    ts: '2026-12-17T10:00:00.000Z',
    type,
    payload
  })
  const agentId = '00000000-0000-4000-8000-0000000000a1'
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

  it('carries a grant request and both kinds of answer', () => {
    const join = { agentId, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-1' }
    expect(AnyFrame.safeParse(envelope('meeting/grant', join)).success).toBe(true)
    expect(MeetingGrantRequest.safeParse({ ...join, scope: 'admin' }).success).toBe(false)
    const granted = {
      ok: true,
      token: 'amtk1.a.b',
      expiresAt: '2026-12-17T10:05:00.000Z',
      serviceUrl: 'https://meetings.example.test'
    }
    expect(AnyFrame.safeParse(envelope('meeting/grant/result', granted)).success).toBe(true)
    expect(MeetingGrantResult.safeParse({ ok: false, code: 'org_suspended', message: 'suspended' }).success).toBe(true)
    expect(MeetingGrantResult.safeParse({ ok: false, code: 'nope', message: '' }).success).toBe(false)
  })

  it('carries a body-free event and refuses a field for text', () => {
    const event = {
      eventId: uuid(1),
      ticketId: uuid(2),
      sessionId: 'session-1',
      agentId,
      meetingId: uuid(3),
      seq: 2,
      kind: 'ready',
      requesterUserId: 'user-1',
      at: '2026-12-17T10:00:00.000Z'
    }
    expect(AnyFrame.safeParse(envelope('session/meeting-event', event)).success).toBe(true)
    expect(SessionMeetingEvent.parse({ ...event, text: 'hello' })).not.toHaveProperty('text')
    expect(SessionMeetingEventResult.safeParse({ eventId: uuid(1), ok: false, code: 'session_gone' }).success).toBe(
      true
    )
    expect(AnyFrame.safeParse(envelope('session/meeting-event/result', { eventId: uuid(1), ok: true })).success).toBe(
      true
    )
  })
})
