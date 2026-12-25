// QR sign-in: every claim → approve → redeem transition, window and race (mobile-devices-qr-login.md §3.3, §4.3).
import { describe, it, expect, afterEach } from 'vitest'
import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgOAuthRepo } from '../../src/persistence/repositories/oauth.repo.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import type { NewDeviceNotice, NewDeviceNotifier } from '../../src/registry/newDeviceEmail.js'

const GRANT = 'urn:agentconnect:params:oauth:grant-type:device-link'
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function start(notifier?: NewDeviceNotifier): Promise<string> {
  const app = buildHttpApp(
    prisma,
    { PUBLIC_WEB_URL: 'https://console.example.test' },
    undefined,
    undefined,
    notifier ? { newDeviceNotifier: notifier } : undefined
  )
  opened.push(app)
  const addr = await app.app.listen({ port: 0, host: '127.0.0.1' })
  return addr.replace('http://0.0.0.0', 'http://127.0.0.1').replace('[::1]', '127.0.0.1')
}

async function req(
  base: string,
  method: string,
  path: string,
  opts: { json?: unknown; form?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = {}
  let body: string | undefined
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.json)
  } else if (opts.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(opts.form).toString()
  }
  const res = await fetch(`${base}${path}`, { method, headers, ...(body ? { body } : {}) })
  const text = await res.text()
  return { status: res.status, json: () => (text ? (JSON.parse(text) as Record<string, unknown>) : {}) }
}

interface Phone {
  clientId: string
  verifier: string
  challenge: string
}

async function phone(base: string): Promise<Phone> {
  const res = await req(base, 'POST', '/oauth/register', {
    json: { client_name: 'AgentConnect for iOS', redirect_uris: ['https://console.example.test/mobile/oauth/callback'] }
  })
  const verifier = randomBytes(32).toString('base64url')
  return {
    clientId: res.json().client_id as string,
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url')
  }
}

async function showCode(base: string, scopes = ['mcp:read', 'mcp:write'], sameDevice?: boolean) {
  const res = await req(base, 'POST', '/api/v1/me/device-links', {
    json: { orgId: DEFAULT_ORG_ID, scopes, ...(sameDevice ? { sameDevice } : {}) }
  })
  expect(res.status).toBe(201)
  const { id, url } = res.json() as { id: string; url: string }
  const fragment = new URLSearchParams(new URL(url).hash.slice(1))
  return { id, url, code: fragment.get('c')!, server: fragment.get('s')! }
}

const claim = (base: string, p: Phone, code: string, installationId = randomUUID()) =>
  req(base, 'POST', '/oauth/device-link', {
    form: {
      code,
      client_id: p.clientId,
      code_challenge: p.challenge,
      code_challenge_method: 'S256',
      installation_id: installationId,
      device_name: 'Pixel 8',
      device_platform: 'android',
      device_model: 'Pixel 8',
      app_version: '0.6.0'
    }
  })

const redeem = (base: string, p: Phone, code: string, verifier = p.verifier) =>
  req(base, 'POST', '/oauth/token', {
    form: { grant_type: GRANT, code, client_id: p.clientId, code_verifier: verifier }
  })

/** Let the phone's next poll count as on time. */
const backdatePoll = (id: string) =>
  prisma.deviceLink.update({ where: { id }, data: { lastPolledAt: new Date(Date.now() - 60_000) } })

/** The console's approval with the number the phone shows (§4.1), read from the row unless given. */
const approve = async (base: string, id: string, number?: number) => {
  const row = await prisma.deviceLink.findUnique({ where: { id } })
  return req(base, 'POST', `/api/v1/me/device-links/${id}/approve`, {
    json: { number: number ?? row?.matchNumber ?? 10 }
  })
}

const poll = async (base: string, id: string) => (await req(base, 'GET', `/api/v1/me/device-links/${id}`)).json()
const error = (r: { json: () => Record<string, unknown> }) => r.json().error

describe('QR sign-in (§3.3)', () => {
  it('advertises the endpoint and the grant type', async () => {
    const base = await start()
    const meta = (await req(base, 'GET', '/.well-known/oauth-authorization-server')).json()
    expect(meta.agentconnect_device_link_endpoint).toMatch(/\/oauth\/device-link$/)
    expect(meta.grant_types_supported).toContain(GRANT)
  })

  it('claim → approve → redeem signs the phone in as a QR device, shown to the dialog', async () => {
    const base = await start()
    const { id, url, code } = await showCode(base)
    expect(url.startsWith('https://console.example.test/mobile/link#v=2&s=')).toBe(true)
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await prisma.deviceLink.count({ where: { codeHash: code } })).toBe(0)
    expect(await poll(base, id)).toMatchObject({ status: 'waiting', orgId: DEFAULT_ORG_ID })

    const p = await phone(base)
    const claimed = await claim(base, p, code)
    expect(claimed.status).toBe(200)
    expect(claimed.json()).toMatchObject({ interval: 2, console_origin: 'https://console.example.test' })
    expect(await poll(base, id)).toMatchObject({ status: 'claimed', device: { name: 'Pixel 8', platform: 'android' } })
    expect(error(await redeem(base, p, code))).toBe('authorization_pending')

    expect((await approve(base, id)).status).toBe(204)
    await backdatePoll(id)
    const tok = await redeem(base, p, code)
    expect(tok.status).toBe(200)
    expect(tok.json()).toMatchObject({ org_id: DEFAULT_ORG_ID, scope: 'mcp:read mcp:write' })
    const grant = await prisma.oAuthGrant.findFirstOrThrow()
    expect(grant).toMatchObject({ method: 'qr', canSwitch: true })
    expect(await prisma.auditEvent.findFirst({ where: { kind: 'device_sign_in' } })).toMatchObject({
      ipAddress: '127.0.0.1',
      details: { method: 'qr' }
    })
    expect(await poll(base, id)).toMatchObject({ status: 'redeemed', deviceId: grant.deviceId })
    expect((await prisma.appDevice.findFirstOrThrow()).signInMethod).toBe('qr')

    // Single use: neither a second redemption nor a second claim gets anything.
    await backdatePoll(id)
    expect(error(await redeem(base, p, code))).toBe('invalid_grant')
    expect(error(await claim(base, await phone(base), code))).toBe('invalid_grant')
  })

  it('a second phone scanning the same code is told it was already used', async () => {
    const base = await start()
    const { code } = await showCode(base)
    expect((await claim(base, await phone(base), code)).status).toBe(200)
    expect(error(await claim(base, await phone(base), code))).toBe('invalid_grant')
  })

  it('refuses a claim once the dialog closed, stopped polling, or the two minutes passed', async () => {
    const base = await start()
    const closed = await showCode(base)
    expect((await req(base, 'DELETE', `/api/v1/me/device-links/${closed.id}`)).status).toBe(204)
    expect(error(await claim(base, await phone(base), closed.code))).toBe('expired_token')

    const silent = await showCode(base)
    await prisma.deviceLink.update({ where: { id: silent.id }, data: { heartbeatAt: new Date(Date.now() - 11_000) } })
    expect(error(await claim(base, await phone(base), silent.code))).toBe('expired_token')

    const old = await showCode(base)
    await prisma.deviceLink.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 1) } })
    expect(error(await claim(base, await phone(base), old.code))).toBe('expired_token')
    expect(await poll(base, old.id)).toMatchObject({ status: 'expired' })

    expect(error(await claim(base, await phone(base), 'A'.repeat(22)))).toBe('invalid_grant')
  })

  it('only the claiming phone, with its verifier, can redeem', async () => {
    const base = await start()
    const { id, code } = await showCode(base)
    const p = await phone(base)
    await claim(base, p, code)
    await approve(base, id)
    const other = await phone(base)
    expect(error(await redeem(base, other, code, p.verifier))).toBe('invalid_grant')
    expect(error(await redeem(base, p, code, randomBytes(32).toString('base64url')))).toBe('invalid_grant')
    expect(await prisma.oAuthGrant.count()).toBe(0)
  })

  it('refuses approval after the claim window and tells the phone when the console said no', async () => {
    const base = await start()
    const late = await showCode(base)
    await claim(base, await phone(base), late.code)
    await prisma.deviceLink.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1) } })
    expect((await approve(base, late.id)).status).toBe(409)

    const denied = await showCode(base)
    const p = await phone(base)
    await claim(base, p, denied.code)
    expect((await req(base, 'POST', `/api/v1/me/device-links/${denied.id}/deny`)).status).toBe(204)
    expect(error(await redeem(base, p, denied.code))).toBe('access_denied')
    expect((await approve(base, denied.id)).status).toBe(409)
  })

  it('the phone shows a number the member picks from three; a wrong pick refuses the phone (§4.1)', async () => {
    const base = await start()
    const { id, code } = await showCode(base)
    const p = await phone(base)
    const shown = (await claim(base, p, code)).json().match_number as number
    expect(shown).toBeGreaterThanOrEqual(10)
    expect(shown).toBeLessThanOrEqual(99)
    const choices = (await poll(base, id)).matchChoices as number[]
    expect(choices).toHaveLength(3)
    expect(new Set(choices).size).toBe(3)
    expect(choices).toContain(shown)

    const wrong = choices.find((n) => n !== shown)!
    const refused = await approve(base, id, wrong)
    expect(refused.status).toBe(422)
    expect(await poll(base, id)).toMatchObject({ status: 'denied' })
    expect(error(await redeem(base, p, code))).toBe('access_denied')
    expect((await approve(base, id, shown)).status).toBe(409)
    expect(await prisma.oAuthGrant.count()).toBe(0)

    const next = await showCode(base)
    await claim(base, await phone(base), next.code)
    expect((await approve(base, next.id)).status).toBe(204)
    expect((await poll(base, next.id)).matchChoices).toBeUndefined()
  })

  it('answers slow_down to a phone polling faster than the interval, and widens it', async () => {
    const base = await start()
    const { id, code } = await showCode(base)
    const p = await phone(base)
    await claim(base, p, code)
    expect(error(await redeem(base, p, code))).toBe('authorization_pending')
    expect(error(await redeem(base, p, code))).toBe('slow_down')
    expect((await prisma.deviceLink.findUniqueOrThrow({ where: { id } })).pollInterval).toBe(4)
  })

  it('a view-only code signs in view-only', async () => {
    const base = await start()
    const { id, code } = await showCode(base, ['mcp:read'])
    const p = await phone(base)
    await claim(base, p, code)
    await approve(base, id)
    expect((await redeem(base, p, code)).json()).toMatchObject({ scope: 'mcp:read' })
  })
})

describe('the new-device email (§4.5)', () => {
  it('is asked for on a device’s first sign-in only', async () => {
    const notices: NewDeviceNotice[] = []
    const base = await start({ newDevice: async (n) => void notices.push(n) })
    const p = await phone(base)
    const installation = randomUUID()
    for (let round = 0; round < 2; round++) {
      const { id, code } = await showCode(base)
      await claim(base, p, code, installation)
      await approve(base, id)
      await backdatePoll(id)
      expect((await redeem(base, p, code)).status).toBe(200)
    }
    await expect.poll(() => notices.length).toBe(1)
    expect(notices[0]).toMatchObject({
      orgId: DEFAULT_ORG_ID,
      method: 'qr',
      device: { name: 'Pixel 8', platform: 'android', appVersion: '0.6.0' }
    })
    expect(await prisma.appDevice.count()).toBe(1)
  })
})

describe('a link opened on the phone itself (§3.3, phone-width console)', () => {
  const silence = (id: string) =>
    prisma.deviceLink.update({ where: { id }, data: { heartbeatAt: new Date(Date.now() - 90_000) } })

  it('stays claimable, approvable and redeemable without the dialog heartbeat', async () => {
    const base = await start()
    const { id, code } = await showCode(base, ['mcp:read', 'mcp:write'], true)
    await silence(id)
    const p = await phone(base)
    expect((await claim(base, p, code)).status).toBe(200)
    await silence(id)
    expect(await poll(base, id)).toMatchObject({ status: 'claimed' })
    await silence(id)
    expect((await approve(base, id)).status).toBe(204)
    await silence(id)
    expect((await redeem(base, p, code)).status).toBe(200)
    expect((await prisma.appDevice.findFirstOrThrow()).signInMethod).toBe('qr')
  })

  it('still dies at its deadlines, on cancel, and needs the console’s approval', async () => {
    const base = await start()
    const late = await showCode(base, ['mcp:read'], true)
    await prisma.deviceLink.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1) } })
    expect(error(await claim(base, await phone(base), late.code))).toBe('expired_token')

    const old = await showCode(base, ['mcp:read'], true)
    await prisma.deviceLink.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 241_000) } })
    expect(error(await claim(base, await phone(base), old.code))).toBe('expired_token')

    const closed = await showCode(base, ['mcp:read'], true)
    await req(base, 'DELETE', `/api/v1/me/device-links/${closed.id}`)
    expect(error(await claim(base, await phone(base), closed.code))).toBe('expired_token')

    const pending = await showCode(base, ['mcp:read'], true)
    const p = await phone(base)
    await claim(base, p, pending.code)
    await silence(pending.id)
    expect(error(await redeem(base, p, pending.code))).toBe('authorization_pending')
  })
})

describe('the console side (§3.4, §4.3)', () => {
  it('caps open codes per member, refuses a foreign organization, and hides other links', async () => {
    const base = await start()
    for (let i = 0; i < 3; i++) await showCode(base)
    expect(
      (await req(base, 'POST', '/api/v1/me/device-links', { json: { orgId: DEFAULT_ORG_ID, scopes: [] } })).status
    ).toBe(429)
    await prisma.org.create({ data: { id: 'org-foreign', slug: 'org-foreign' } })
    await prisma.deviceLink.updateMany({ data: { status: 'cancelled' } })
    expect(
      (await req(base, 'POST', '/api/v1/me/device-links', { json: { orgId: 'org-foreign', scopes: [] } })).status
    ).toBe(403)
    expect((await req(base, 'GET', `/api/v1/me/device-links/${randomUUID()}`)).status).toBe(404)
  })

  it('the reaper deletes links an hour after creation', async () => {
    const base = await start()
    const { id } = await showCode(base)
    await prisma.deviceLink.update({ where: { id }, data: { createdAt: new Date(Date.now() - 2 * 3_600_000) } })
    expect(await new PgOAuthRepo(prisma).reapDeviceLinks(new Date(Date.now() - 3_600_000))).toBe(1)
  })
})
