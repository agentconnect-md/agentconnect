import { describe, expect, it, vi } from 'vitest'
import {
  MEETING_ROUTE_TICKET_MAX_TTL_MS,
  MEETING_AGENT_MEETINGS_PATH,
  MEETING_IN_CALL_FEATURE,
  MEETING_SESSION_FEATURE,
  meetingLeavePath,
  MEETING_SESSION_STATUS_PATH,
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

const agent: MeetingGrantAgent = {
  id: AGENT as MeetingGrantAgent['id'],
  name: 'helper',
  displayName: 'Helper\nBot',
  runtime: 'claude-acp'
}

function build(
  opts: {
    standing?: OrgStanding
    integration?: false
    included?: boolean
    keyText?: () => string
    fetch?: typeof fetch
    screenRecording?: boolean
    notesPage?: boolean
  } = {}
) {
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
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.included === undefined ? {} : { included: async () => opts.included! }),
    ...(opts.screenRecording ? { screenRecording: true } : {}),
    ...(opts.notesPage ? { notesPage: true } : {}),
    isMember: async (_orgId, userId) => userId === 'user-1',
    integration: async (agentId) => agentId === AGENT && opts.integration !== false
  })
  return { grants, keys, clock, reads }
}

const join: MeetingGrantRequest = { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-1' }
const use: MeetingGrantRequest = { agentId: AGENT, sessionId: 'session-1', scope: 'use' }
const key = Buffer.from(KEY)

describe('meeting grants', () => {
  it('signs a five-minute join token with the shared key, its kid, the requester, the agent name and a ticket', async () => {
    const { grants, keys, clock } = build()
    const result = await grants.grant(ORG, agent, DAEMON, join)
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
      agn: 'Helper Bot',
      jm: 'account'
    })
    // The ticket only the CP can read routes back to this session and requester for 48 hours.
    const ticket = grants.readTicket(claims!.rte!)
    expect(ticket).toMatchObject({ org: ORG, agt: AGENT, ses: 'session-1', usr: 'user-1' })
    expect(ticket!.exp - ticket!.iat).toBe(MEETING_ROUTE_TICKET_MAX_TTL_MS)
    expect(meetingRouteTicket.verify(claims!.rte!, () => key, clock.now())).toBeNull()
    expect(meetingRouteTicket.verify(claims!.rte!, () => keys.routeKey, clock.now())).not.toBeNull()
  })

  it('refuses a join the plan does not include, naming the plan, and still grants use of a meeting already started', async () => {
    const { grants } = build({ included: false })
    expect(await grants.grant(ORG, agent, DAEMON, join)).toEqual({
      ok: false,
      code: 'not_enabled',
      message: "this organization's plan does not include meetings"
    })
    expect((await grants.grant(ORG, agent, DAEMON, use)).ok).toBe(true)
    expect((await build({ included: true }).grants.grant(ORG, agent, DAEMON, join)).ok).toBe(true)
  })

  it('refuses a forged, foreign or expired ticket', async () => {
    const { grants, clock } = build()
    const result = await grants.grant(ORG, agent, DAEMON, join)
    if (!result.ok) throw new Error(result.message)
    const rte = meetingSessionToken.read(result.token)!.rte!
    const [prefix, body] = rte.split('.')
    expect(grants.readTicket(`${prefix}.${body}.${Buffer.alloc(32).toString('base64url')}`)).toBeNull()
    expect(build().grants.readTicket(rte)).not.toBeNull()
    const other = new MeetingGrants({
      serviceUrl: SERVICE_URL,
      keys: new MeetingServiceKeys({ tokenKeyFile: '/k', signingRoot: 'another-root-0123456789abcdefghij', clock }),
      clock,
      isMember: async () => true,
      integration: async () => false
    })
    expect(other.readTicket(rte)).toBeNull()
    clock.set(clock.now() + MEETING_ROUTE_TICKET_MAX_TTL_MS)
    expect(grants.readTicket(rte)).toBeNull()
  })

  it('gives a use token only the session claims and asks no standing', async () => {
    const standing = standingOf({ allowed: false, reason: 'suspended', status: 402, message: 'suspended' })
    const { grants, clock } = build({ standing, integration: false })
    const result = await grants.grant(ORG, agent, DAEMON, use)
    if (!result.ok) throw new Error(result.message)
    const claims = meetingSessionToken.verify(result.token, () => key, clock.now())
    expect(claims).toMatchObject({ scp: 'use', ses: 'session-1', dmn: DAEMON })
    expect(claims).not.toHaveProperty('rte')
    expect(standing.asked).toEqual([])
  })

  it('refuses a join while the agent does not have the integration, or with no person', async () => {
    expect(await build({ integration: false }).grants.grant(ORG, agent, DAEMON, join)).toMatchObject({
      ok: false,
      code: 'not_enabled'
    })
    const { requesterUserId: _person, ...nobody } = join
    expect(await build().grants.grant(ORG, agent, DAEMON, nobody)).toMatchObject({
      ok: false,
      code: 'no_requester'
    })
  })

  it('refuses a join for a console user who is not a member now, and leaves a chat identity to the daemon', async () => {
    const { grants } = build()
    const ask = (requesterUserId: string) => grants.grant(ORG, agent, DAEMON, { ...join, requesterUserId })
    for (const id of ['user-gone', 'other:U1']) expect(await ask(id)).toMatchObject({ ok: false, code: 'no_requester' })
    expect(await ask('member:slack:int-1:U1')).toMatchObject({ ok: true })
    expect(
      await grants.join(ORG, agent, 'session-1', 'user-gone', { url: 'https://meet.google.com/abc-defg-hij' })
    ).toMatchObject({
      ok: false,
      code: 'no_requester'
    })
  })

  it('names what the agent is asked by only where its daemon can answer in the call, whatever the runtime (§8.5)', async () => {
    const spn = async (runtime: string | null, features?: string[]) => {
      const { grants, clock } = build()
      const result = await grants.grant(ORG, { ...agent, runtime }, DAEMON, join, features)
      if (!result.ok) throw new Error(result.message)
      return meetingSessionToken.verify(result.token, () => key, clock.now())!.spn
    }
    const able = [MEETING_IN_CALL_FEATURE]
    for (const runtime of ['claude-acp', 'codex-acp', 'dsh-acp', null])
      expect(await spn(runtime, able)).toBe('Helper Bot')
    // One with v2 answers on some runtimes only.
    expect(await spn('claude-acp', ['meeting-service-v1', 'meeting-in-call-v2'])).toBeUndefined()
    // A console join while the daemon is away.
    expect(await spn('claude-acp')).toBeUndefined()
  })

  it('gives a daemon with the meeting session a name and the chat together, only where a notes page can be (§9.1)', async () => {
    const claims = async (notesPage: boolean, features: string[]) => {
      const { grants, clock } = build({ notesPage })
      const result = await grants.grant(ORG, agent, DAEMON, join, features)
      if (!result.ok) throw new Error(result.message)
      const { spn, cht } = meetingSessionToken.verify(result.token, () => key, clock.now())!
      return { spn, cht }
    }
    const both = [MEETING_IN_CALL_FEATURE, MEETING_SESSION_FEATURE]
    expect(await claims(true, [MEETING_SESSION_FEATURE])).toEqual({ spn: 'Helper Bot', cht: true })
    expect(await claims(true, both)).toEqual({ spn: 'Helper Bot', cht: true })
    expect(await claims(false, both)).toEqual({ spn: undefined, cht: undefined })
    expect(await claims(true, [MEETING_IN_CALL_FEATURE])).toEqual({ spn: 'Helper Bot', cht: undefined })
  })

  it('keeps who hosts in the ticket, as the console said, and nothing when it did not (§8.5)', async () => {
    const { grants } = build()
    for (const hosted of ['ours', 'other', undefined] as const) {
      const result = await grants.grant(ORG, agent, DAEMON, join, [], hosted ? { hosted } : {})
      if (!result.ok) throw new Error(result.message)
      expect(grants.readTicket(meetingSessionToken.read(result.token)!.rte!)!.hst).toBe(hosted)
    }
  })

  it('allows shared screens only where the deployment records them (§7.6)', async () => {
    const scr = async (opts: Parameters<typeof build>[0]) => {
      const { grants, clock } = build(opts)
      const result = await grants.grant(ORG, agent, DAEMON, join)
      if (!result.ok) throw new Error(result.message)
      return meetingSessionToken.verify(result.token, () => key, clock.now())!.scr === true
    }
    expect(await scr({ screenRecording: true })).toBe(true)
    expect(await scr({})).toBe(false)
  })

  it("uses a meeting's switches with the session's use token, and tells 409 and a bad answer apart", async () => {
    const asked: { url: string; body: unknown; claims: unknown }[] = []
    let answer = () => Response.json({ on: true })
    const { grants, clock } = build({
      fetch: async (url, init) => {
        const bearer = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '')
        asked.push({
          url: String(url),
          body: JSON.parse(String(init?.body)),
          claims: meetingSessionToken.verify(bearer, () => key, clock.now())
        })
        return answer()
      }
    })
    const meetingId = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f'
    const turn = (what: 'audio' | 'screen' = 'screen') =>
      grants.meetingSwitch(what, ORG, AGENT, DAEMON, 'session-1', meetingId, true)
    expect(await turn()).toEqual({ on: true })
    expect(asked).toEqual([
      {
        url: `${SERVICE_URL}/v1/session/meeting/screen`,
        body: { on: true, meetingId },
        claims: expect.objectContaining({ scp: 'use', org: ORG, agt: AGENT, ses: 'session-1', dmn: DAEMON })
      }
    ])
    await turn('audio')
    expect(asked[1]).toMatchObject({ url: `${SERVICE_URL}/v1/session/meeting/audio`, body: { on: true, meetingId } })
    answer = () => new Response('', { status: 409 })
    expect(await turn()).toBe('not_in_call')
    answer = () => new Response('', { status: 502 })
    await expect(turn()).rejects.toThrow()
  })

  it('signs a join in with the account unless this one was asked to be anonymous', async () => {
    const { grants, clock } = build()
    const result = await grants.grant(ORG, agent, DAEMON, join, [], { joinMode: 'anonymous' })
    if (!result.ok) throw new Error(result.message)
    expect(meetingSessionToken.verify(result.token, () => key, clock.now())).toMatchObject({ jm: 'anonymous' })
  })

  it('asks the key server once per join: suspended refuses in its words, no answer lets the join through (§9.1)', async () => {
    const suspended = standingOf({ allowed: false, reason: 'suspended', status: 402, message: 'Add credit first.' })
    expect(await build({ standing: suspended }).grants.grant(ORG, agent, DAEMON, join)).toEqual({
      ok: false,
      code: 'org_suspended',
      message: 'Add credit first.'
    })
    expect(suspended.asked).toEqual([ORG])
    const silent = standingOf({ allowed: false, reason: 'unavailable', message: 'fetch failed' })
    expect(await build({ standing: silent }).grants.grant(ORG, agent, DAEMON, join)).toMatchObject({ ok: true })
    expect(silent.asked).toEqual([ORG])
    const allowed = standingOf({ allowed: true })
    expect(await build({ standing: allowed }).grants.grant(ORG, agent, DAEMON, join)).toMatchObject({ ok: true })
  })

  it('says that nobody can join only when the join itself would be refused for want of credits (§14)', async () => {
    const asked = (verdict?: Parameters<typeof standingOf>[0]) =>
      build(verdict ? { standing: standingOf(verdict) } : {}).grants.outOfCredits(ORG)
    const suspended = (message: string) => ({ allowed: false, reason: 'suspended', status: 402, message }) as const
    expect(await asked(suspended('[ERR:out_of_credits] Add credits.'))).toBe(true)
    expect(await asked(suspended('[ERR:never_funded] Add credits.'))).toBe(true)
    expect(await asked(suspended('[ERR:standing_lapsed] Ask support.'))).toBe(false)
    expect(await asked({ allowed: false, reason: 'unavailable', message: 'down' })).toBe(false)
    expect(await asked({ allowed: true })).toBe(false)
    expect(await asked()).toBe(false)
  })

  it('never lets a slow key server hold up the list of meetings', async () => {
    vi.useFakeTimers()
    try {
      const answer = build({ standing: { check: () => new Promise(() => undefined) } }).grants.outOfCredits(ORG)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await answer).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('joins without keeping audio only where the service says so, and takes the bot out again elsewhere (§7.5)', async () => {
    const answers: (() => Response)[] = []
    const calls: { path: string; body: Record<string, unknown> | null }[] = []
    const { grants } = build({
      fetch: async (url, init) => {
        calls.push({ path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(String(init.body)) : null })
        return answers.shift()!()
      }
    })
    const send = (...next: (() => Response)[]) => {
      calls.length = 0
      answers.splice(0, answers.length, ...next)
      return grants.join(ORG, agent, 'session-1', 'user-1', {
        url: 'https://meet.google.com/abc-defg-hij',
        record: 'none'
      })
    }
    const joined = (more: object) => () => Response.json({ ok: true, meetingId: DAEMON, state: 'joining', ...more })
    const left = () => Response.json({ state: 'ended', reached: true })
    const down = () => new Response('', { status: 502 })

    expect(await send(joined({ created: true, record: 'none' }))).toMatchObject({ ok: true, record: 'none' })
    expect(calls[0]!.body).toMatchObject({ record: 'none', idempotencyKey: expect.any(String) })
    // A service that ignores the option would record, so its bot leaves; a leave that may not have arrived is unknown.
    expect(await send(joined({ created: true }), left)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(calls[1]!.path).toBe(meetingLeavePath(DAEMON))
    await expect(send(joined({ created: true }), down)).rejects.toThrow('502')
    // A lost answer is asked for once more under the same key, and a meeting that was there is never ended.
    expect(await send(down, joined({ created: false }))).toMatchObject({ ok: true, record: 'audio' })
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    await expect(send(down, down)).rejects.toThrow('502')
    expect(calls).toHaveLength(2)
  })

  it('sends the bot for a session fixed ahead with a join token of its own, and never waits on a daemon', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    let answer: () => Response = () => Response.json({ ok: true, meetingId: DAEMON, state: 'joining', created: true })
    const { grants, clock } = build({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! })
        return answer()
      }
    })
    const link = 'https://meet.google.com/abc-defg-hij'
    const send = () => grants.join(ORG, agent, 'session-1', 'user-1', { url: link })
    expect(await send()).toEqual({ ok: true, meetingId: DAEMON, state: 'joining', record: 'audio' })
    expect(calls[0]!.url).toBe(`${SERVICE_URL}${MEETING_AGENT_MEETINGS_PATH}`)
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ url: link })
    const token = new Headers(calls[0]!.init.headers).get('authorization')!.slice('Bearer '.length)
    const claims = meetingSessionToken.verify(token, () => key, clock.now())
    expect(claims).toMatchObject({
      scp: 'join',
      ses: 'session-1',
      usr: 'user-1',
      dmn: '00000000-0000-0000-0000-000000000000'
    })
    expect(grants.readTicket(claims!.rte!)).toMatchObject({ ses: 'session-1', usr: 'user-1', agt: AGENT })
    expect(grants.readTicket(claims!.rte!)).not.toHaveProperty('lk')
    // The service is told nothing of internal lookups: only the ticket it cannot read holds them.
    await grants.join(ORG, agent, 'session-1', 'user-1', { url: link, allowLookups: true })
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ url: link })
    const allowed = new Headers(calls[1]!.init.headers).get('authorization')!.slice('Bearer '.length)
    expect(grants.readTicket(meetingSessionToken.verify(allowed, () => key, clock.now())!.rte!)).toMatchObject({
      lk: true
    })
    answer = () => Response.json({ ok: false, code: 'already_joined', message: 'taken' })
    expect(await send()).toEqual({ ok: false, code: 'already_joined', message: 'taken' })
    // A service from before this route joined nothing; a failure or a lost answer leaves that open.
    answer = () => new Response('', { status: 404 })
    expect(await send()).toMatchObject({ ok: false, code: 'unavailable' })
    answer = () => new Response('', { status: 502 })
    await expect(send()).rejects.toThrow('502')
  })

  it('asks the service nothing when the join itself is refused', async () => {
    let asked = 0
    const fetch = async () => (asked++, Response.json({}))
    const off = build({ integration: false, fetch })
    expect(await off.grants.join(ORG, agent, 's', 'user-1', { url: 'x' })).toMatchObject({
      ok: false,
      code: 'not_enabled'
    })
    const standing = standingOf({ allowed: false, reason: 'suspended', status: 402, message: 'no credits' })
    const poor = build({ standing, fetch })
    expect(await poor.grants.join(ORG, agent, 's', 'user-1', { url: 'x' })).toMatchObject({
      ok: false,
      code: 'org_suspended'
    })
    expect(asked).toBe(0)
  })

  it("reads a session's meeting status with a short use token for that session alone, and fails on a bad answer", async () => {
    const asked: { url: string; claims: unknown }[] = []
    let body: unknown = { meeting: null }
    const { grants, clock } = build({
      fetch: async (url, init) => {
        const bearer = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '')
        asked.push({ url: String(url), claims: meetingSessionToken.verify(bearer, () => key, clock.now()) })
        return new Response(JSON.stringify(body), { status: 200 })
      }
    })
    expect(await grants.sessionStatus(ORG, AGENT, DAEMON, 'session-1')).toEqual({ meeting: null })
    expect(asked[0]).toEqual({
      url: `${SERVICE_URL}${MEETING_SESSION_STATUS_PATH}`,
      claims: expect.objectContaining({ scp: 'use', org: ORG, agt: AGENT, ses: 'session-1', dmn: DAEMON })
    })
    const claims = asked[0]!.claims as { iat: number; exp: number; usr?: string }
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(10_000)
    expect(claims.usr).toBeUndefined()
    body = { meeting: { state: 'nope' } }
    await expect(grants.sessionStatus(ORG, AGENT, DAEMON, 'session-1')).rejects.toThrow()
  })

  it("reads an agent's meetings with a short status token that names no session, and fails on a bad answer", async () => {
    const asked: { url: string; claims: unknown }[] = []
    let body: unknown = { meetings: [] }
    const { grants, clock } = build({
      fetch: async (url, init) => {
        const bearer = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '')
        asked.push({ url: String(url), claims: meetingSessionToken.verify(bearer, () => key, clock.now()) })
        return new Response(JSON.stringify(body), { status: 200 })
      }
    })
    expect(await grants.agentMeetings(ORG, AGENT)).toEqual({ meetings: [] })
    expect(asked[0]).toEqual({
      url: `${SERVICE_URL}${MEETING_AGENT_MEETINGS_PATH}`,
      claims: expect.objectContaining({ scp: 'status', org: ORG, agt: AGENT, ses: '*' })
    })
    const claims = asked[0]!.claims as { iat: number; exp: number }
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(10_000)
    body = { meetings: [{ state: 'nope' }] }
    await expect(grants.agentMeetings(ORG, AGENT)).rejects.toThrow()
  })

  it("makes a session's bot leave with that session's use token, and tells 404, 409 and a bad answer apart", async () => {
    const asked: { url: string; method?: string; claims: unknown }[] = []
    let status = 200
    let body: unknown = { state: 'waiting', reached: true }
    const { grants, clock } = build({
      fetch: async (url, init) => {
        const bearer = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '')
        asked.push({
          url: String(url),
          method: init?.method,
          claims: meetingSessionToken.verify(bearer, () => key, clock.now())
        })
        return new Response(JSON.stringify(body), { status })
      }
    })
    const meetingId = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f'
    expect(await grants.meetingLeave(ORG, AGENT, DAEMON, 'session-1', meetingId)).toEqual(body)
    expect(asked[0]).toEqual({
      url: `${SERVICE_URL}${meetingLeavePath(meetingId)}`,
      method: 'POST',
      claims: expect.objectContaining({ scp: 'use', org: ORG, agt: AGENT, ses: 'session-1', dmn: DAEMON })
    })
    status = 404
    expect(await grants.meetingLeave(ORG, AGENT, DAEMON, 'session-1', meetingId)).toBeNull()
    status = 409
    expect(await grants.meetingLeave(ORG, AGENT, DAEMON, 'session-1', meetingId)).toBe('not_live')
    status = 200
    body = { state: 'nope', reached: true }
    await expect(grants.meetingLeave(ORG, AGENT, DAEMON, 'session-1', meetingId)).rejects.toThrow()
  })

  it('signs with the first key of the file while a second one rotates in', async () => {
    const next = 'next-meeting-token-key-0123456789abcdefghij'
    const { grants, clock } = build({ keyText: () => `${KEY}\n${next}\n` })
    const result = await grants.grant(ORG, agent, DAEMON, use)
    if (!result.ok) throw new Error(result.message)
    expect(meetingSessionToken.read(result.token)?.kid).toBe(meetingTokenKeyId(key))
    expect(meetingSessionToken.verify(result.token, () => Buffer.from(next), clock.now())).toBeNull()
  })

  it('re-reads the key file once a minute and refuses a key under 32 bytes', async () => {
    let text = KEY
    const { grants, clock, reads } = build({ keyText: () => text })
    await grants.grant(ORG, agent, DAEMON, use)
    await grants.grant(ORG, agent, DAEMON, use)
    expect(reads).toHaveLength(1)
    text = 'short'
    clock.set(clock.now() + MEETING_TOKEN_KEY_REREAD_MS)
    await expect(grants.grant(ORG, agent, DAEMON, use)).rejects.toThrow(/32 bytes/)
    expect(reads).toHaveLength(2)
  })
})
