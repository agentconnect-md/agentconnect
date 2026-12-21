// A WeCom bot's app client and the connection's names through it, against a fake WeCom API and archive (wecom-integration.md §6).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  STATUS_PROBE_ACCOUNT,
  WECOM_APP_CALLS_PER_MINUTE,
  WeComAppClient,
  weComContactLabel
} from '../src/platforms/wecom/app.js'
import { WeComConnection, type WeComAppStatusReport } from '../src/platforms/wecom/connection.js'
import type { EgressPolicy } from '../src/platforms/egress-guard.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

const APP = { corpId: 'corp-example', secret: 'app-secret-placeholder' }
const ARCHIVE_TOKEN = 'archive-token-placeholder'
const OPEN: EgressPolicy = { allowPrivate: true, allowedHosts: new Set() }
const ENCRYPTED = 'woEncryptedMemberA1'
const CONTACT = 'wmOutsideContactB2'

type Answer = Record<string, unknown>

/** A fake WeCom API and archive on one port: WeCom routes by path, every request recorded. */
class FakeApi {
  readonly seen: { path: string; query: URLSearchParams; body: string }[] = []
  routes = new Map<string, (q: URLSearchParams, body: string) => Answer>()
  tokens = 0
  tokenAnswer: () => Answer = () => ({ errcode: 0, access_token: `token-${++this.tokens}`, expires_in: 7200 })
  validToken = () => `token-${this.tokens}`
  private server!: Server
  url = ''

  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://api.invalid')
        this.seen.push({ path: url.pathname, query: url.searchParams, body })
        const send = (answer: unknown, status = 200) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(answer))
        }
        if (url.pathname.startsWith('/v1/')) {
          if (req.headers.authorization !== `Bearer ${ARCHIVE_TOKEN}`) return send({}, 401)
          const route = this.routes.get(url.pathname)
          return route ? send(route(url.searchParams, body)) : send({}, 404)
        }
        if (url.pathname === '/cgi-bin/gettoken') return send(this.tokenAnswer())
        if (url.searchParams.get('access_token') !== this.validToken()) return send({ errcode: 42001 })
        const route = this.routes.get(url.pathname)
        send(route ? route(url.searchParams, body) : { errcode: 60111 })
      })
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  stop(): Promise<void> {
    return new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  asked(path: string): number {
    return this.seen.filter((s) => s.path === path).length
  }
}

const api = new FakeApi()
beforeAll(() => api.start())
afterAll(() => api.stop())
beforeEach(() => {
  api.seen.length = 0
  api.routes.clear()
  api.tokens = 0
  api.tokenAnswer = () => ({ errcode: 0, access_token: `token-${++api.tokens}`, expires_in: 7200 })
})

const member = (userid: string, name: string) =>
  api.routes.set('/cgi-bin/user/get', (q) => (q.get('userid') === userid ? { errcode: 0, name } : { errcode: 60111 }))
const contact = (id: string, name: string, corpName?: string) =>
  api.routes.set('/cgi-bin/externalcontact/get', (q) =>
    q.get('external_userid') === id
      ? { errcode: 0, external_contact: { name, type: corpName ? 2 : 1, ...(corpName ? { corp_name: corpName } : {}) } }
      : { errcode: 84061 }
  )
const converts = (open: string, userid: string) =>
  api.routes.set('/cgi-bin/batch/openuserid_to_userid', (_q, body) => {
    const list = (JSON.parse(body) as { open_userid_list: string[] }).open_userid_list
    return {
      errcode: 0,
      userid_list: list.filter((id) => id === open).map((id) => ({ open_userid: id, userid })),
      invalid_open_userid_list: list.filter((id) => id !== open)
    }
  })

describe('the WeCom app client', () => {
  const client = (now?: () => number) => new WeComAppClient(APP, { baseUrl: api.url, ...(now ? { now } : {}) })

  it('asks for one token, shared by concurrent callers and kept until shortly before it expires', async () => {
    member('user-alice', '示例成员')
    let now = 0
    const c = client(() => now)
    expect(await Promise.all([c.name('user-alice'), c.name('user-alice')])).toEqual(['示例成员', '示例成员'])
    expect(api.asked('/cgi-bin/gettoken')).toBe(1)
    expect(api.seen.find((s) => s.path === '/cgi-bin/gettoken')!.query.get('corpid')).toBe('corp-example')
    now = 7200_000
    await c.name('user-alice')
    expect(api.asked('/cgi-bin/gettoken')).toBe(2)
  })

  it('refreshes a refused token once and retries', async () => {
    member('user-alice', '示例成员')
    const c = client()
    await c.check()
    api.tokens += 1
    expect(await c.name('user-alice')).toBe('示例成员')
    expect(api.asked('/cgi-bin/gettoken')).toBe(2)
  })

  it('converts an encrypted member id, then names the account; one it cannot convert has no name', async () => {
    converts(ENCRYPTED, 'user-alice')
    member('user-alice', '示例成员')
    expect(await client().name(ENCRYPTED)).toBe('示例成员')
    expect(api.seen.find((s) => s.path === '/cgi-bin/user/get')!.query.get('userid')).toBe('user-alice')
    expect(await client().name('woUnknownMember9')).toBeUndefined()
  })

  it('names an outside contact, with their company when they have one', async () => {
    contact(CONTACT, 'Bob', 'Example Co')
    expect(await client().name(CONTACT)).toBe('Bob@Example Co')
    contact(CONTACT, 'Bob')
    expect(await client().name(CONTACT)).toBe('Bob')
    expect(weComContactLabel('Bob', ' ')).toBe('Bob')
  })

  it('checks with a token and one lookup of an account no one has, which passes when WeCom finds nobody', async () => {
    await client().check()
    expect(api.seen.map((s) => s.path)).toEqual(['/cgi-bin/gettoken', '/cgi-bin/user/get'])
    expect(api.seen[1]!.query.get('userid')).toBe(STATUS_PROBE_ACCOUNT)
  })

  it('fails the check for an unlisted address even though WeCom issued a token', async () => {
    api.routes.set('/cgi-bin/user/get', () => ({
      errcode: 60020,
      errmsg: 'not allow to access from your ip, from ip: 203.0.113.9'
    }))
    await expect(client().check()).rejects.toMatchObject({ code: 'ip_not_allowed' })
    expect(api.asked('/cgi-bin/gettoken')).toBe(1)
  })

  it('reads a refused secret and other codes as bounded failures', async () => {
    api.tokenAnswer = () => ({ errcode: 40001, errmsg: 'invalid credential' })
    await expect(client().check()).rejects.toMatchObject({ code: 'secret_rejected' })
    api.tokenAnswer = () => ({ errcode: 45009 })
    await expect(client().check()).rejects.toMatchObject({ code: 'wecom_45009' })
    await expect(new WeComAppClient(APP, { baseUrl: 'http://127.0.0.1:9' }).check()).rejects.toMatchObject({
      code: 'unreachable'
    })
  })

  it('reads a contact the app may not ask about as no name', async () => {
    api.routes.set('/cgi-bin/externalcontact/get', () => ({ errcode: 48002 }))
    expect(await client().contactName(CONTACT)).toBeUndefined()
  })

  it('makes at most the budgeted calls a minute and answers unknown past it', async () => {
    member('user-alice', '示例成员')
    const c = client(() => 0)
    for (let i = 0; i < WECOM_APP_CALLS_PER_MINUTE - 1; i++) await c.name('user-alice')
    await expect(c.name('user-alice')).rejects.toMatchObject({ code: 'budget' })
    expect(api.seen.length).toBe(WECOM_APP_CALLS_PER_MINUTE)
  })
})

describe('a WeCom connection naming people through the app credential', () => {
  const connections: WeComConnection[] = []
  afterEach(async () => {
    await Promise.all(connections.splice(0).map((conn) => conn.stop()))
  })

  const connect = (settings: { app?: boolean; archive?: boolean } = {}) => {
    const reports: WeComAppStatusReport[] = []
    const conn = new WeComConnection(
      {
        botId: 'aibot-example',
        secret: 'secret-placeholder',
        integrations: [],
        ...(settings.archive
          ? { archive: { serverUrl: api.url, token: ARCHIVE_TOKEN, notes: { enabled: true, quietMinutes: 30 } } }
          : {}),
        ...(settings.app ? { app: APP } : {})
      },
      {
        onMessage: () => undefined,
        log: quietLog,
        createSocket: new FakeWeComServer().createSocket,
        archiveClient: { policy: () => OPEN },
        appClient: { baseUrl: api.url },
        onArchiveStatus: () => true,
        onAppStatus: (report) => (reports.push(report), true)
      }
    )
    connections.push(conn)
    return { conn, reports }
  }

  it('asks the archive first and the app only for whom the archive has no name', async () => {
    api.routes.set('/v1/status', () => ({ state: 'pulling', lastPulledAt: null, egressAddresses: [] }))
    api.routes.set('/v1/users/user-alice', () => ({ id: 'user-alice', name: 'Archive Alice' }))
    member('user-bob', 'App Bob')
    const { conn } = connect({ app: true, archive: true })
    expect(await conn.getUserProfile('user-alice')).toEqual({ id: 'user-alice', name: 'Archive Alice' })
    expect(await conn.getUserProfile('user-bob')).toEqual({ id: 'user-bob', name: 'App Bob' })
    const looked = api.seen.filter((s) => s.path === '/cgi-bin/user/get').map((s) => s.query.get('userid'))
    expect(looked.filter((id) => id !== STATUS_PROBE_ACCOUNT)).toEqual(['user-bob'])
  })

  it('names an outside contact through the app without asking the archive', async () => {
    api.routes.set('/v1/status', () => ({ state: 'pulling', lastPulledAt: null, egressAddresses: [] }))
    contact(CONTACT, 'Bob', 'Example Co')
    const { conn } = connect({ app: true, archive: true })
    expect(await conn.getUserProfile(CONTACT)).toEqual({ id: CONTACT, name: 'Bob@Example Co' })
    expect(api.asked(`/v1/users/${CONTACT}`)).toBe(0)
  })

  it('checks a new credential, re-asks names, and reports a bounded status', async () => {
    const { conn, reports } = connect()
    expect(await conn.getUserProfile('user-alice')).toEqual({ id: 'user-alice' })
    member('user-alice', '示例成员')
    expect(conn.setApp(APP)).toBe(true)
    expect(conn.setApp({ ...APP })).toBe(false)
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]).toMatchObject({ appId: 'corp-example', result: { ok: true } })
    expect(await conn.getUserProfile('user-alice')).toEqual({ id: 'user-alice', name: '示例成员' })
    api.routes.set('/cgi-bin/user/get', () => ({ errcode: 60020 }))
    expect(conn.setApp({ ...APP, secret: 'another-secret' })).toBe(true)
    await vi.waitFor(() => expect(reports).toHaveLength(2))
    expect(reports[1]!.result).toEqual({ ok: false, failure: 'ip_not_allowed' })
    expect(conn.setApp(undefined)).toBe(true)
  })

  it('asks WeCom nothing without a credential', async () => {
    const { conn, reports } = connect()
    expect(await conn.getUserProfile(CONTACT)).toEqual({ id: CONTACT })
    expect(api.seen).toHaveLength(0)
    expect(reports).toHaveLength(0)
  })
})
