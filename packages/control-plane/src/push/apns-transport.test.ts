// APNs HTTP/2 transport against fake h2c servers: provider token, headers and payloads of §5.1, host per row, §3.3 mapping.
import {
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream
} from 'node:http2'
import type { AddressInfo } from 'node:net'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { decodeProtectedHeader, jwtVerify } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { checkApnsKey, type ApnsSigningKey } from './apns-credential.js'
import { APNS_TOKEN_TTL_MS, ApnsTransport, mapApnsError, type ApnsEnvironment } from './apns-transport.js'
import type { PushMessage } from './model.js'
import { buildPushTransports, resolvePushConfig } from './service.js'

const TEAM = 'EXAMPLE123'
const KEY_ID = 'KEYEXAMPLE'
const TOPIC = 'com.example.app'
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const P8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const T0 = Date.parse('2026-12-04T00:00:00Z')

interface Seen {
  env: ApnsEnvironment
  headers: IncomingHttpHeaders
  body: string
}
interface Reply {
  status: number
  body?: unknown
  headers?: Record<string, string>
}

const servers = {} as Record<ApnsEnvironment, Http2Server>
const origins = {} as Record<ApnsEnvironment, string>
const sessions: ServerHttp2Session[] = []
let seen: Seen[] = []
let replies: Reply[] = []

function fakeApns(env: ApnsEnvironment): Http2Server {
  const server = createServer()
  server.on('session', (session) => sessions.push(session))
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    let body = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => (body += chunk))
    stream.on('end', () => {
      seen.push({ env, headers, body })
      const reply = replies.shift() ?? { status: 200 }
      stream.respond({ ':status': reply.status, 'apns-id': 'example-apns-id', ...reply.headers })
      stream.end(reply.body === undefined ? undefined : JSON.stringify(reply.body))
    })
  })
  return server
}

beforeAll(async () => {
  for (const env of ['sandbox', 'production'] as const) {
    servers[env] = fakeApns(env)
    await new Promise<void>((resolve) => servers[env].listen(0, '127.0.0.1', resolve))
    origins[env] = `http://127.0.0.1:${(servers[env].address() as AddressInfo).port}`
  }
})

afterAll(async () => {
  for (const session of sessions) session.destroy()
  await Promise.all(Object.values(servers).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
})

beforeEach(() => {
  seen = []
  replies = []
})

function key(raw = P8): ApnsSigningKey {
  const checked = checkApnsKey(raw, TEAM, KEY_ID)
  if (checked.status !== 'ok') throw new Error(checked.message)
  return checked.key
}

function transport(clock = new FakeClock(T0), at = origins) {
  return { clock, apns: new ApnsTransport({ key: key(), topics: [TOPIC], clock, origins: at }) }
}

const device = (apnsEnvironment: ApnsEnvironment | null = 'production') => ({
  provider: 'apns' as const,
  platform: 'ios' as const,
  appId: TOPIC,
  apnsEnvironment,
  token: 'a1b2c3d4e5f6'
})
const approval: PushMessage = {
  type: 'alert',
  kind: 'approval',
  orgId: 'org-1',
  key: 'conv:s-1',
  target: { kind: 'conversation', id: 's-1' },
  agent: 'Release bot',
  title: 'Ship the 1.4 notes',
  badge: 3
}
const expiresAt = new Date(T0 + 3_600_000)

describe('checkApnsKey', () => {
  it('accepts a .p8 key, also when pasting lost its line breaks', () => {
    expect(checkApnsKey(P8, TEAM, KEY_ID).status).toBe('ok')
    const flattened = checkApnsKey(P8.replace(/\n/g, ' '), TEAM, KEY_ID)
    expect(flattened.status).toBe('ok')
    if (flattened.status === 'ok') expect(flattened.key.pem).toBe(P8)
  })

  it('refuses another key type, a malformed key, and malformed Apple IDs', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    expect(checkApnsKey(rsa.toString(), TEAM, KEY_ID)).toMatchObject({ status: 'invalid_key' })
    expect(checkApnsKey('-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----', TEAM, KEY_ID).status).toBe(
      'invalid_key'
    )
    expect(checkApnsKey('{}', TEAM, KEY_ID).status).toBe('invalid_key')
    expect(checkApnsKey(P8, 'example', KEY_ID).status).toBe('invalid_key')
    expect(checkApnsKey(P8, TEAM, 'KEY').status).toBe('invalid_key')
  })
})

describe('ApnsTransport', () => {
  it('posts a time-sensitive approval alert to the production host with a signed provider token', async () => {
    const { apns } = transport()
    expect(apns.accepts(TOPIC)).toBe(true)
    expect(apns.accepts('com.example.other')).toBe(false)
    expect(await apns.send(device(), approval, expiresAt)).toEqual({ status: 'sent' })
    expect(seen).toHaveLength(1)
    const [request] = seen
    expect(request!.env).toBe('production')
    expect(request!.headers).toMatchObject({
      ':method': 'POST',
      ':path': '/3/device/a1b2c3d4e5f6',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-topic': TOPIC,
      'apns-collapse-id': 'conv:s-1',
      'apns-expiration': String(Math.floor(expiresAt.getTime() / 1000))
    })
    const jwt = String(request!.headers.authorization).replace(/^bearer /, '')
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'ES256', kid: KEY_ID })
    const { payload } = await jwtVerify(jwt, createPublicKey(privateKey), { currentDate: new Date(T0) })
    expect(payload).toEqual({ iss: TEAM, iat: T0 / 1000 })
    expect(JSON.parse(request!.body)).toEqual({
      aps: {
        alert: {
          'title-loc-key': 'PUSH_APPROVAL',
          'title-loc-args': ['Release bot'],
          'subtitle-loc-key': 'PUSH_SUBTITLE',
          'subtitle-loc-args': ['Ship the 1.4 notes']
        },
        'thread-id': 'conv:s-1',
        badge: 3,
        sound: 'default',
        'interruption-level': 'time-sensitive'
      },
      ac: { v: 1, kind: 'approval', orgId: 'org-1', target: { kind: 'conversation', id: 's-1' } }
    })
  })

  it('leaves out a hidden title and keeps a reply at the default interruption level', async () => {
    const { apns } = transport()
    const { title: _title, ...hidden } = approval as Extract<PushMessage, { type: 'alert' }>
    await apns.send(device(), { ...hidden, kind: 'reply' }, expiresAt)
    const body = JSON.parse(seen[0]!.body)
    expect(body.aps.alert).toEqual({ 'title-loc-key': 'PUSH_REPLY', 'title-loc-args': ['Release bot'] })
    expect(body.aps['interruption-level']).toBe('active')
  })

  it('sends an MCP write confirmation as time-sensitive', async () => {
    const { apns } = transport()
    await apns.send(device(), { ...approval, kind: 'confirm' }, expiresAt)
    const body = JSON.parse(seen[0]!.body)
    expect(body.aps.alert['title-loc-key']).toBe('PUSH_CONFIRM')
    expect(body.aps['interruption-level']).toBe('time-sensitive')
    expect(body.ac.kind).toBe('confirm')
  })

  it('keeps a capability request at the default interruption level', async () => {
    const { apns } = transport()
    const { title: _title, ...untitled } = approval as Extract<PushMessage, { type: 'alert' }>
    await apns.send(
      device(),
      { ...untitled, kind: 'request', key: 'req:r-1', target: { kind: 'capabilityRequest', id: 'r-1' } },
      expiresAt
    )
    const body = JSON.parse(seen[0]!.body)
    expect(body.aps.alert).toEqual({ 'title-loc-key': 'PUSH_REQUEST', 'title-loc-args': ['Release bot'] })
    expect(body.aps['interruption-level']).toBe('active')
    expect(body.aps['thread-id']).toBe('req:r-1')
    expect(body.ac.target).toEqual({ kind: 'capabilityRequest', id: 'r-1' })
  })

  it('sends a clear as a background push to the sandbox host of a debug build', async () => {
    const { apns } = transport()
    const clear: PushMessage = { type: 'background', orgId: 'org-1', clear: ['conv:s-1'], badge: 2 }
    expect(await apns.send(device('sandbox'), clear, expiresAt)).toEqual({ status: 'sent' })
    expect(seen[0]!.env).toBe('sandbox')
    expect(seen[0]!.headers).toMatchObject({
      'apns-push-type': 'background',
      'apns-priority': '5',
      'apns-topic': TOPIC
    })
    expect(seen[0]!.headers['apns-collapse-id']).toBeUndefined()
    expect(JSON.parse(seen[0]!.body)).toEqual({
      aps: { 'content-available': 1 },
      ac: { v: 1, clear: ['conv:s-1'], orgId: 'org-1', badge: 2 }
    })
  })

  it('marks the farewell to a revoked registration as signed out', async () => {
    const { apns } = transport()
    const at = '2026-12-07T10:00:00.000Z'
    const farewell: PushMessage = { type: 'background', orgId: 'org-1', clear: [], badge: 0, signedOut: true, at }
    expect(await apns.send(device('sandbox'), farewell, expiresAt)).toEqual({ status: 'sent' })
    expect(JSON.parse(seen[0]!.body).ac).toEqual({ v: 1, clear: [], orgId: 'org-1', badge: 0, signedOut: true, at })
  })

  it('reuses one connection and one provider token, and renews the token before it ages out', async () => {
    const before = sessions.length
    const { apns, clock } = transport()
    await apns.send(device(), approval, expiresAt)
    await apns.send(device(), approval, expiresAt)
    expect(sessions.length - before).toBe(1)
    expect(seen[0]!.headers.authorization).toBe(seen[1]!.headers.authorization)
    clock.advance(APNS_TOKEN_TTL_MS)
    await apns.send(device(), approval, expiresAt)
    expect(seen[2]!.headers.authorization).not.toBe(seen[1]!.headers.authorization)
    apns.close()
  })

  it('mints a new provider token after APNs says it aged out, and not after other refusals', async () => {
    const { apns, clock } = transport()
    replies = [
      { status: 403, body: { reason: 'InvalidProviderToken' } },
      { status: 403, body: { reason: 'ExpiredProviderToken' } }
    ]
    expect(await apns.send(device(), approval, expiresAt)).toEqual({
      status: 'credentials',
      message: 'APNs 403 InvalidProviderToken'
    })
    clock.advance(1_000)
    expect(await apns.send(device(), approval, expiresAt)).toEqual({
      status: 'credentials',
      message: 'APNs 403 ExpiredProviderToken'
    })
    expect(seen[1]!.headers.authorization).toBe(seen[0]!.headers.authorization)
    clock.advance(1_000)
    await apns.send(device(), approval, expiresAt)
    expect(seen[2]!.headers.authorization).not.toBe(seen[1]!.headers.authorization)
  })

  it('dials again after the server closes the connection', async () => {
    const before = sessions.length
    const { apns } = transport()
    await apns.send(device(), approval, expiresAt)
    sessions.at(-1)!.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await apns.send(device(), approval, expiresAt)).toEqual({ status: 'sent' })
    expect(sessions.length - before).toBe(2)
  })

  it('retries when APNs cannot be reached', async () => {
    const { apns } = transport(new FakeClock(T0), { sandbox: 'http://127.0.0.1:1', production: 'http://127.0.0.1:1' })
    expect(await apns.send(device(), approval, expiresAt)).toEqual({ status: 'retry' })
  })

  it('maps APNs answers per §3.3', async () => {
    const { apns } = transport()
    const cases: Array<[Reply, unknown]> = [
      [{ status: 410, body: { reason: 'Unregistered', timestamp: T0 } }, { status: 'unregistered' }],
      [{ status: 400, body: { reason: 'BadDeviceToken' } }, { status: 'unregistered' }],
      [{ status: 400, body: { reason: 'DeviceTokenNotForTopic' } }, { status: 'unregistered' }],
      [
        { status: 429, body: { reason: 'TooManyRequests' }, headers: { 'retry-after': '7' } },
        { status: 'retry', retryAfterMs: 7_000 }
      ],
      [{ status: 503, body: { reason: 'ServiceUnavailable' } }, { status: 'retry' }],
      [
        { status: 403, body: { reason: 'InvalidProviderToken' } },
        { status: 'credentials', message: 'APNs 403 InvalidProviderToken' }
      ],
      // Scoped to this row's host or topic, so they drop the one message and never pause every device.
      [
        { status: 403, body: { reason: 'BadEnvironmentKeyInToken' } },
        { status: 'rejected', message: 'APNs 403 BadEnvironmentKeyInToken' }
      ],
      [
        { status: 400, body: { reason: 'TopicDisallowed' } },
        { status: 'rejected', message: 'APNs 400 TopicDisallowed' }
      ],
      [{ status: 403 }, { status: 'rejected', message: 'APNs HTTP 403' }],
      [
        { status: 413, body: { reason: 'PayloadTooLarge' } },
        { status: 'rejected', message: 'APNs 413 PayloadTooLarge' }
      ],
      [{ status: 400 }, { status: 'rejected', message: 'APNs HTTP 400' }]
    ]
    for (const [reply, expected] of cases) {
      replies = [reply]
      expect(await apns.send(device(), approval, expiresAt)).toEqual(expected)
    }
    expect(mapApnsError(500, 'InternalServerError', undefined)).toEqual({ status: 'retry' })
  })
})

describe('push configuration with APNs', () => {
  const env = {
    PUSH_MODE: 'direct' as const,
    PUSH_GRACE_MS: 8_000,
    PUSH_APNS_TEAM_ID: TEAM,
    PUSH_APNS_KEY_ID: KEY_ID,
    PUSH_APNS_TOPICS: `${TOPIC}, com.example.beta`,
    PUSH_APNS_PRIVATE_KEY: P8
  }

  it('builds an APNs transport alone, and keeps Firebase when the APNs key is unusable', () => {
    const config = resolvePushConfig(env)
    expect(config.apns).toMatchObject({ teamId: TEAM, keyId: KEY_ID, topics: [TOPIC, 'com.example.beta'] })
    const built = buildPushTransports(config, new FakeClock(T0))
    expect([...built.transports.keys()]).toEqual(['apns'])
    expect(built.errors).toEqual([])

    const fcmKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem'
    })
    const both = buildPushTransports(
      {
        ...config,
        apns: { ...config.apns!, privateKey: 'not a key' },
        fcm: {
          projectId: 'example-push-project',
          appIds: [TOPIC],
          serviceAccount: JSON.stringify({
            type: 'service_account',
            project_id: 'example-push-project',
            private_key: fcmKey.toString(),
            client_email: 'sender@example-push-project.iam.gserviceaccount.com'
          })
        }
      },
      new FakeClock(T0)
    )
    expect([...both.transports.keys()]).toEqual(['fcm'])
    expect(both.errors.map((e) => e.message)).toEqual([expect.stringContaining('push APNs key')])
    // The Setup status names the unusable provider with its non-secret ids only.
    expect(both.status).toEqual([
      { provider: 'fcm', state: 'ready' },
      {
        provider: 'apns',
        state: 'unusable',
        detail: expect.any(String)
      }
    ])
  })

  it('leaves a partly set provider off and names it', () => {
    const config = resolvePushConfig({ ...env, PUSH_APNS_PRIVATE_KEY: undefined })
    expect(config.apns).toBeUndefined()
    const built = buildPushTransports(config, new FakeClock(T0))
    expect(built.transports.size).toBe(0)
    expect(built.errors.map((e) => e.message)).toEqual([expect.stringContaining('APNs config is partial')])
    expect(built.status).toEqual([
      {
        provider: 'apns',
        state: 'unusable',
        detail: expect.stringContaining('APNs config is partial')
      }
    ])
    expect(JSON.stringify(built.status)).not.toContain('PRIVATE KEY')
  })
})
