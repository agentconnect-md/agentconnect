// FCM HTTP v1 transport against a fake Google: token caching, payload shape and the §3.3 error mapping.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { generateKeyPairSync } from 'node:crypto'
import { decodeJwt } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FakeClock } from '../../test/fakes/fake-clock.js'
import { checkFcmServiceAccount, FCM_SCOPE, type FcmServiceAccount } from './fcm-credential.js'
import { FcmTransport, fcmMessage, mapFcmError, retryAfterMs } from './fcm-transport.js'
import type { PushMessage } from './model.js'

const PROJECT = 'example-push-project'
const APP = 'com.example.app'
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const KEY_JSON = JSON.stringify({
  type: 'service_account',
  project_id: PROJECT,
  private_key_id: 'kid-1',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  client_email: `sender@${PROJECT}.iam.gserviceaccount.com`
})

interface Seen {
  path: string
  headers: IncomingMessage['headers']
  body: string
}

let server: Server
let base: string
let seen: Seen[] = []
let tokenReply: { status: number; body: unknown } = { status: 200, body: { access_token: 'tok-1', expires_in: 3600 } }
let sendReplies: Array<{ status: number; body?: unknown; headers?: Record<string, string> }> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString()))
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body })
      const reply = req.url === '/token' ? tokenReply : (sendReplies.shift() ?? { status: 200, body: { name: 'm/1' } })
      res.writeHead(reply.status, { 'content-type': 'application/json', ...('headers' in reply ? reply.headers : {}) })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  seen = []
  sendReplies = []
  tokenReply = { status: 200, body: { access_token: 'tok-1', expires_in: 3600 } }
})

function key(): FcmServiceAccount {
  const checked = checkFcmServiceAccount(KEY_JSON, PROJECT)
  if (checked.status !== 'ok') throw new Error(checked.message)
  return checked.key
}

function transport(clock = new FakeClock(Date.parse('2026-12-03T00:00:00Z'))) {
  return {
    clock,
    fcm: new FcmTransport({ key: key(), appIds: [APP], clock, apiRoot: base, tokenUrl: `${base}/token` })
  }
}

const device = {
  provider: 'fcm' as const,
  platform: 'android' as const,
  appId: APP,
  apnsEnvironment: null,
  token: 'device-token-1'
}
const alert: PushMessage = {
  type: 'alert',
  kind: 'approval',
  orgId: 'org-1',
  key: 'conv:s-1',
  target: { kind: 'conversation', id: 's-1' },
  agent: 'Release bot',
  title: 'Ship the 1.4 notes',
  badge: 3
}

describe('checkFcmServiceAccount', () => {
  it('accepts the named project and refuses another', () => {
    expect(checkFcmServiceAccount(KEY_JSON, PROJECT).status).toBe('ok')
    const other = checkFcmServiceAccount(KEY_JSON, 'another-project')
    expect(other.status).toBe('invalid_key')
    expect(checkFcmServiceAccount('{not json', PROJECT).status).toBe('invalid_key')
    expect(checkFcmServiceAccount(JSON.stringify({ type: 'authorized_user' }), PROJECT).status).toBe('invalid_key')
  })
})

describe('FcmTransport', () => {
  it('mints one firebase.messaging token, reuses it, and posts an alert', async () => {
    const { fcm } = transport()
    const expiresAt = new Date(Date.parse('2026-12-03T01:00:00Z'))
    expect(await fcm.send(device, alert, expiresAt)).toEqual({ status: 'sent' })
    expect(await fcm.send(device, alert, expiresAt)).toEqual({ status: 'sent' })
    const tokens = seen.filter((s) => s.path === '/token')
    expect(tokens).toHaveLength(1)
    const assertion = new URLSearchParams(tokens[0]!.body).get('assertion')!
    const claims = decodeJwt(assertion)
    expect(claims.scope).toBe(FCM_SCOPE)
    expect(claims.aud).toBe('https://oauth2.googleapis.com/token')
    const sends = seen.filter((s) => s.path === `/v1/projects/${PROJECT}/messages:send`)
    expect(sends).toHaveLength(2)
    expect(sends[0]!.headers.authorization).toBe('Bearer tok-1')
    const { message } = JSON.parse(sends[0]!.body)
    expect(message).toEqual({
      token: 'device-token-1',
      data: { v: '1', kind: 'approval', orgId: 'org-1', target: '{"kind":"conversation","id":"s-1"}', badge: '3' },
      android: {
        priority: 'high',
        ttl: '3600s',
        notification: {
          title_loc_key: 'PUSH_APPROVAL',
          title_loc_args: ['Release bot'],
          body_loc_key: 'PUSH_SUBTITLE',
          body_loc_args: ['Ship the 1.4 notes'],
          tag: 'conv:s-1',
          channel_id: 'approvals',
          notification_count: 3
        }
      }
    })
  })

  it('mints again once the cached token nears its expiry', async () => {
    const { fcm, clock } = transport()
    const far = new Date(Date.parse('2026-12-04T00:00:00Z'))
    await fcm.send(device, alert, far)
    clock.advance(3_600_000 - 30_000)
    await fcm.send(device, alert, far)
    expect(seen.filter((s) => s.path === '/token')).toHaveLength(2)
  })

  it('pauses on a rejected key without sending', async () => {
    tokenReply = { status: 400, body: { error: 'invalid_grant' } }
    const { fcm } = transport()
    const result = await fcm.send(device, alert, new Date(Date.parse('2026-12-03T01:00:00Z')))
    expect(result.status).toBe('credentials')
    expect(seen.some((s) => s.path.includes('messages:send'))).toBe(false)
  })

  it('maps provider answers', async () => {
    const { fcm } = transport()
    const at = new Date(Date.parse('2026-12-03T01:00:00Z'))
    const fcmError = (status: number, errorCode: string, extra: Record<string, unknown> = {}) => ({
      status,
      body: {
        error: {
          code: status,
          message: 'x',
          details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
          ...extra
        }
      }
    })
    sendReplies = [
      fcmError(404, 'UNREGISTERED'),
      fcmError(403, 'SENDER_ID_MISMATCH'),
      {
        status: 400,
        body: { error: { code: 400, message: 'x', details: [{ fieldViolations: [{ field: 'message.token' }] }] } }
      },
      { ...fcmError(429, 'QUOTA_EXCEEDED'), headers: { 'retry-after': '7' } },
      fcmError(503, 'UNAVAILABLE'),
      { status: 401, body: { error: { code: 401, message: 'auth' } } },
      { status: 400, body: { error: { code: 400, message: 'bad payload' } } }
    ]
    expect(await fcm.send(device, alert, at)).toEqual({ status: 'unregistered' })
    expect(await fcm.send(device, alert, at)).toEqual({ status: 'unregistered' })
    expect(await fcm.send(device, alert, at)).toEqual({ status: 'unregistered' })
    expect(await fcm.send(device, alert, at)).toEqual({ status: 'retry', retryAfterMs: 7000 })
    expect(await fcm.send(device, alert, at)).toEqual({ status: 'retry' })
    expect((await fcm.send(device, alert, at)).status).toBe('credentials')
    expect((await fcm.send(device, alert, at)).status).toBe('rejected')
  })

  it('treats a network failure as retryable', async () => {
    const clock = new FakeClock(Date.parse('2026-12-03T00:00:00Z'))
    const fcm = new FcmTransport({
      key: key(),
      appIds: [APP],
      clock,
      apiRoot: 'http://127.0.0.1:1',
      tokenUrl: `${base}/token`
    })
    expect(await fcm.send(device, alert, new Date(Date.parse('2026-12-03T01:00:00Z')))).toEqual({ status: 'retry' })
  })

  it('accepts only its configured package names', () => {
    const { fcm } = transport()
    expect(fcm.accepts(APP)).toBe(true)
    expect(fcm.accepts('com.example.other')).toBe(false)
  })
})

describe('fcmMessage', () => {
  it('leaves the body out when titles are hidden, and sends a clear as data only', () => {
    const { title: _title, ...untitled } = alert as Extract<PushMessage, { type: 'alert' }>
    const shown = fcmMessage('t', { ...untitled, kind: 'reply' }, 60) as {
      android: { notification: Record<string, unknown> }
    }
    expect(shown.android.notification).not.toHaveProperty('body_loc_key')
    expect(shown.android.notification.channel_id).toBe('replies')
    expect(shown.android.notification.title_loc_key).toBe('PUSH_REPLY')
    expect(fcmMessage('t', { type: 'background', orgId: 'o', clear: ['conv:s-1'], badge: 2 }, 86400)).toEqual({
      token: 't',
      data: { v: '1', orgId: 'o', clear: '["conv:s-1"]', badge: '2' },
      android: { priority: 'normal', ttl: '86400s' }
    })
    const at = '2026-12-07T10:00:00.000Z'
    const farewell = fcmMessage('t', { type: 'background', orgId: 'o', clear: [], badge: 0, signedOut: true, at }, 60)
    expect(farewell).toMatchObject({ data: { orgId: 'o', clear: '[]', badge: '0', signedOut: '1', at } })
  })

  it('sends an MCP write confirmation on the approvals channel', () => {
    const confirm = fcmMessage('t', { ...alert, kind: 'confirm' }, 60) as {
      data: Record<string, string>
      android: { notification: Record<string, unknown> }
    }
    expect(confirm.android.notification).toMatchObject({ title_loc_key: 'PUSH_CONFIRM', channel_id: 'approvals' })
    expect(confirm.data.kind).toBe('confirm')
  })

  it('sends a capability request on its own channel, without a body', () => {
    const { title: _title, ...untitled } = alert as Extract<PushMessage, { type: 'alert' }>
    const request = fcmMessage(
      't',
      { ...untitled, kind: 'request', key: 'req:r-1', target: { kind: 'capabilityRequest', id: 'r-1' } },
      60
    ) as { data: Record<string, string>; android: { notification: Record<string, unknown> } }
    expect(request.android.notification).toMatchObject({
      title_loc_key: 'PUSH_REQUEST',
      channel_id: 'requests',
      tag: 'req:r-1'
    })
    expect(request.android.notification).not.toHaveProperty('body_loc_key')
    expect(JSON.parse(request.data.target!)).toEqual({ kind: 'capabilityRequest', id: 'r-1' })
  })

  it('cuts long agent names and titles', () => {
    const long = fcmMessage('t', { ...alert, agent: 'a'.repeat(300), title: 'b'.repeat(300) }, 60) as {
      android: { notification: { title_loc_args: string[]; body_loc_args: string[] } }
    }
    expect(long.android.notification.title_loc_args[0]).toHaveLength(100)
    expect(long.android.notification.body_loc_args[0]).toHaveLength(120)
  })
})

describe('mapFcmError and retryAfterMs', () => {
  it('reads a 404 without UNREGISTERED as configuration, not a gone token', () => {
    expect(mapFcmError(404, { error: { message: 'Requested entity was not found.' } }, undefined).status).toBe(
      'credentials'
    )
  })

  it('parses seconds and dates', () => {
    expect(retryAfterMs('3', 0)).toBe(3000)
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6000)
    expect(retryAfterMs(null)).toBeUndefined()
  })
})
