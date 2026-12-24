import { beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { loadConfig } from '../src/config/env.js'
import { pemSigner } from '../src/idp/signer.js'
import { newTicket } from '../src/idp/tickets.js'
import { selfSignedCertificate } from '../src/idp/tls.js'
import { encodeAuthnRequest } from './saml-fixtures.js'
import { prisma } from './setup.db.js'

const now = new Date('2026-12-17T10:00:00Z')
const key = selfSignedCertificate('idp-signing.example.test')
const POD_IP = '10.20.30.40'

const config = loadConfig('idp', {
  DATABASE_URL: process.env.DATABASE_URL,
  MEETING_IDP_URL: 'https://meeting-idp.example.test',
  MEETING_IDP_KEY_SECRET: 'meeting-idp-key'
})

let app: MeetingServiceApp
let ticket: string
let ticketId: string

async function fixture(): Promise<void> {
  const account = await prisma.botAccount.create({
    data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
  })
  const pod = await prisma.pod.create({ data: { claimName: 'claim-1', state: 'ready', slots: 2, podIp: POD_IP } })
  const meeting = await prisma.meeting.create({
    data: {
      orgId: 'org-1',
      agentId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
      sessionId: 's',
      requesterUserId: 'u',
      agentName: 'Helper',
      routeTicket: 'amrt1.x.y',
      meetingCode: 'abc-defg-hij',
      state: 'joining'
    }
  })
  const attempt = await prisma.meetingAttempt.create({
    data: {
      meetingId: meeting.id,
      part: 1,
      meetingCode: 'abc-defg-hij',
      podId: pod.id,
      slot: 0,
      accountId: account.id,
      state: 'signing_in'
    }
  })
  const made = newTicket()
  ticket = made.ticket
  const row = await prisma.signInTicket.create({
    data: {
      tokenHash: made.hash,
      attemptId: attempt.id,
      accountId: account.id,
      podIp: POD_IP,
      expiresAt: new Date(now.getTime() + 120_000)
    }
  })
  ticketId = row.id
}

function sso(opts: { cookie?: string; from?: string; request?: string; relay?: string } = {}) {
  const query = new URLSearchParams({
    SAMLRequest: opts.request ?? encodeAuthnRequest({}),
    ...(opts.relay ? { RelayState: opts.relay } : {})
  })
  return app.http.inject({
    method: 'GET',
    url: `/saml/sso?${query}`,
    remoteAddress: opts.from ?? POD_IP,
    headers: opts.cookie === '' ? {} : { cookie: `other=1; ac_meeting_ticket=${opts.cookie ?? ticket}` }
  })
}

const audits = () => prisma.samlAudit.findMany({ orderBy: { id: 'asc' } })

beforeEach(async () => {
  await fixture()
  app = await buildApp({ config, prisma, clock: { now: () => now }, signer: pemSigner(key.keyPem, key.certPem) })
})

describe('GET /saml/sso (§9.5)', () => {
  it('signs once for the ticket, posting back to Google with the relay state, and audits it', async () => {
    const res = await sso({ relay: 'https://meet.google.com/abc-defg-hij' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-security-policy']).toMatch(/form-action https:\/\/www\.google\.com/)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['set-cookie']).toBe('ac_meeting_ticket=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax')
    expect(res.body).toContain('action="https://www.google.com/a/bots.example.test/acs"')
    expect(res.body).toContain('name="RelayState" value="https://meet.google.com/abc-defg-hij"')
    const posted = /name="SAMLResponse" value="([^"]+)"/.exec(res.body)![1]!
    const xml = Buffer.from(posted, 'base64').toString('utf8')
    expect(xml).toContain('>notetaker@bots.example.test</saml:NameID>')
    expect(xml).toContain('<saml:Issuer>https://meeting-idp.example.test</saml:Issuer>')
    expect((await prisma.signInTicket.findUnique({ where: { id: ticketId } }))!.consumedAt).toEqual(now)
    expect(await audits()).toEqual([
      expect.objectContaining({
        outcome: 'signed',
        ticketId,
        sourceIp: POD_IP,
        requestId: 'req_123abc',
        refuseReason: null
      })
    ])
  })

  it('refuses a replay of the same ticket', async () => {
    expect((await sso()).statusCode).toBe(200)
    const again = await sso()
    expect(again.statusCode).toBe(400)
    expect(again.body).toBe('Could not sign in')
    expect((await audits()).map((row) => row.refuseReason)).toEqual([null, 'ticket'])
  })

  it.each([
    ['no cookie', { cookie: '' }, 'ticket'],
    ['an unknown ticket', { cookie: 'x'.repeat(43) }, 'ticket'],
    ['another address', { from: '10.20.30.41' }, 'source'],
    ['a malformed request', { request: 'garbage' }, 'request'],
    [
      'a foreign consumer URL',
      { request: encodeAuthnRequest({ acsUrl: 'https://evil.example.test/acs' }) },
      'consumer_url'
    ],
    [
      'another domain',
      { request: encodeAuthnRequest({ acsUrl: 'https://www.google.com/a/other.example.test/acs' }) },
      'consumer_url'
    ],
    ['a foreign issuer', { request: encodeAuthnRequest({ issuer: 'evil.example.test' }) }, 'issuer']
  ])('refuses %s with one body and an audit row', async (_name, opts, reason) => {
    const res = await sso(opts)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe('Could not sign in')
    expect(res.headers['set-cookie']).toBeUndefined()
    expect((await audits()).map((row) => [row.outcome, row.refuseReason])).toEqual([['refused', reason]])
    expect((await prisma.signInTicket.findUnique({ where: { id: ticketId } }))!.consumedAt).toBeNull()
  })

  it('takes the domain-specific issuer and an IPv4-mapped source', async () => {
    const res = await sso({
      from: `::ffff:${POD_IP}`,
      request: encodeAuthnRequest({ issuer: 'google.com/a/bots.example.test' })
    })
    expect(res.statusCode).toBe(200)
    expect(Buffer.from(/name="SAMLResponse" value="([^"]+)"/.exec(res.body)![1]!, 'base64').toString()).toContain(
      '<saml:Audience>google.com/a/bots.example.test</saml:Audience>'
    )
  })

  it('refuses an expired ticket', async () => {
    await prisma.signInTicket.update({ where: { id: ticketId }, data: { expiresAt: now } })
    expect((await sso()).statusCode).toBe(400)
    expect((await audits())[0]!.refuseReason).toBe('ticket')
  })
})

describe('GET /saml/sso with a per-profile SSO profile', () => {
  const ACS = 'https://accounts.google.com/samlrp/C01example/acs'
  const ENTITY = 'https://accounts.google.com/samlrp/metadata?rpid=C01example'

  beforeEach(async () => {
    await app.shutdown()
    const profiled = loadConfig('idp', {
      DATABASE_URL: process.env.DATABASE_URL,
      MEETING_IDP_URL: 'https://meeting-idp.example.test',
      MEETING_IDP_KEY_SECRET: 'meeting-idp-key',
      MEETING_GOOGLE_SSO_ACS_URL: ACS,
      MEETING_GOOGLE_SSO_ENTITY_ID: ENTITY
    })
    app = await buildApp({
      config: profiled,
      prisma,
      clock: { now: () => now },
      signer: pemSigner(key.keyPem, key.certPem)
    })
  })

  it("signs for the profile's ACS and entity ID, posting only to that origin", async () => {
    const res = await sso({ request: encodeAuthnRequest({ acsUrl: ACS, issuer: ENTITY }) })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-security-policy']).toContain('form-action https://accounts.google.com;')
    expect(res.body).toContain(`action="${ACS}"`)
    const xml = Buffer.from(/name="SAMLResponse" value="([^"]+)"/.exec(res.body)![1]!, 'base64').toString('utf8')
    expect(xml).toContain(`Destination="${ACS}"`)
    expect(xml).toContain(`<saml:Audience>${ENTITY}</saml:Audience>`)
  })

  it.each([
    ['the legacy consumer URL', encodeAuthnRequest({ issuer: ENTITY }), 'consumer_url'],
    ['the legacy issuer', encodeAuthnRequest({ acsUrl: ACS }), 'issuer'],
    [
      'another profile',
      encodeAuthnRequest({ acsUrl: ACS, issuer: 'https://accounts.google.com/samlrp/metadata?rpid=C02other' }),
      'issuer'
    ]
  ])('refuses %s', async (_name, request, reason) => {
    expect((await sso({ request })).statusCode).toBe(400)
    expect((await audits()).map((row) => row.refuseReason)).toEqual([reason])
  })
})

describe('GET /saml/slo', () => {
  it('answers 200 and does nothing', async () => {
    expect((await app.http.inject({ method: 'GET', url: '/saml/slo' })).statusCode).toBe(200)
  })
})

describe('an unknown path', () => {
  it('answers 404 without the query, which may carry a SAML request', async () => {
    const res = await app.http.inject({ method: 'GET', url: '/saml/ssox?SAMLRequest=secret-value' })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain('secret-value')
    expect(res.json()).toMatchObject({ message: 'Route GET:/saml/ssox not found' })
  })
})
