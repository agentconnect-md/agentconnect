// A pasted image on a deployment app's row (teams-integration.md §4.8): ticketed by the relay that forwarded it, then streamed over HTTP and bounded.
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { msTeamsImageRef } from '@agentconnect.md/message'
import type {
  RcMsTeamsDeploymentApp,
  RdPlatformReply,
  WireMsTeamsMediaTicketResult,
  WireNormalizedMessage
} from '@agentconnect.md/protocol'
import type { BotAssignment } from '../../bot-arbitration.js'
import type { RelayIngressHost } from '../contract.js'
import { NOW } from '../../../test/fixtures/msteams-token.js'
import { APP_ID, OTHER_TENANT, SERVICE_URL, TENANT, channelMention } from '../../../test/fixtures/msteams-activities.js'
import { MSTEAMS_MEDIA_TICKET_TTL_MS, MsTeamsRelayEgress } from './egress.js'
import { createMsTeamsIngressPlugin } from './ingress-plugin.js'
import { registerMsTeamsMediaRoute } from './media.js'

const HOME = '00000000-0000-4000-8000-0000000000ff'
const BOT_ROW = '11111111-1111-4111-8111-111111111111'
const OTHER_ROW = '55555555-5555-4555-8555-555555555555'
const RELAY = 'https://relay.example.test'
const IMAGE = `${SERVICE_URL}v3/attachments/0-eus-d1-example/views/original`
const APP: RcMsTeamsDeploymentApp = {
  appId: APP_ID,
  tenantId: HOME,
  clientSecret: 'deployment-secret-example',
  ticketKey: Buffer.alloc(32, 7).toString('base64url')
}
const ROW = { botId: BOT_ROW, tenantId: TENANT }
const IDENTITY = '77777777-7777-4777-8777-777777777777'

// Entra, and an attachment service answering in order.
function microsoft(...answers: (() => Response)[]) {
  const reads: { url: string; authorization?: string; redirect?: string }[] = []
  let minted = 0
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (String(url).startsWith('https://login.microsoftonline.com/'))
      return Response.json({ access_token: `tok-${(minted += 1)}`, expires_in: 3600 })
    const { authorization } = init?.headers as { authorization?: string }
    reads.push({ url: String(url), authorization, redirect: init?.redirect })
    return (answers.shift() ?? (() => new Response('image bytes', { headers: { 'content-type': 'image/png' } })))()
  }) as typeof fetch
  return { fetchImpl, reads }
}

const urlOf = (reply: RdPlatformReply): string => {
  expect(reply.outcome).toBe('ok')
  return (reply.payload as WireMsTeamsMediaTicketResult).url
}

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

async function served(egress: MsTeamsRelayEgress | undefined, url: string) {
  const app = Fastify()
  registerMsTeamsMediaRoute(app, { egress: () => egress, log })
  const res = await app.inject({ method: 'GET', url: new URL(url, RELAY).pathname })
  await app.close()
  return res
}

const callFor = (egress: MsTeamsRelayEgress, maxBytes = 1024, url = IMAGE) => ({
  op: 'media-ticket' as const,
  url,
  ticket: egress.imageTicket(ROW, url) ?? 'i1.none',
  maxBytes
})

describe('a deployment app’s pasted image', () => {
  it('streams Microsoft’s bytes for an image the row’s own message carried', async () => {
    const ms = microsoft()
    const egress = new MsTeamsRelayEgress(APP, ms.fetchImpl, () => NOW)
    const url = urlOf(egress.mediaTicket(ROW, callFor(egress), RELAY))
    expect(url.startsWith(`${RELAY}/msteams/media/`)).toBe(true)
    const res = await served(egress, url)
    expect(res.statusCode).toBe(200)
    expect(res.rawPayload.toString()).toBe('image bytes')
    expect(res.headers).toMatchObject({ 'content-type': 'image/png', 'cache-control': 'no-store' })
    expect(ms.reads).toEqual([{ url: IMAGE, authorization: 'Bearer tok-1', redirect: 'error' }])
  })

  it('signs nothing for another row, tenant or image, or without a public origin', () => {
    const egress = new MsTeamsRelayEgress(APP, microsoft().fetchImpl, () => NOW)
    const call = callFor(egress)
    const refused = { outcome: 'refused', reason: 'ticket' }
    expect(egress.mediaTicket({ ...ROW, botId: OTHER_ROW }, call, RELAY)).toEqual(refused)
    expect(egress.mediaTicket({ ...ROW, tenantId: OTHER_TENANT }, call, RELAY)).toEqual(refused)
    expect(egress.mediaTicket(ROW, { ...call, url: IMAGE.replace('example', 'other') }, RELAY)).toEqual(refused)
    expect(egress.imageTicket(ROW, 'https://example.test/v3/attachments/a/views/original')).toBeUndefined()
    expect(egress.mediaTicket(ROW, call, undefined)).toEqual({ outcome: 'refused', reason: 'no_public_url' })
  })

  it('refuses a forged, expired or rotated-key URL and anything over its bound', async () => {
    let now = NOW
    const egress = new MsTeamsRelayEgress(APP, microsoft().fetchImpl, () => now)
    const url = urlOf(egress.mediaTicket(ROW, callFor(egress), RELAY))
    const [payload, mac] = url.slice(url.lastIndexOf('/') + 1).split('.')
    expect((await served(egress, `/msteams/media/${payload}.${mac!.slice(1)}x`)).statusCode).toBe(404)
    expect((await served(undefined, url)).statusCode).toBe(404)
    // The image's own ticket opens nothing by itself.
    expect((await served(egress, `/msteams/media/${callFor(egress).ticket}`)).statusCode).toBe(404)
    expect((await served(egress, urlOf(egress.mediaTicket(ROW, callFor(egress, 4), RELAY)))).statusCode).not.toBe(200)
    now += MSTEAMS_MEDIA_TICKET_TTL_MS
    expect((await served(egress, url)).statusCode).toBe(404)
    now = NOW
    egress.update({ ...APP, ticketKey: Buffer.alloc(32, 8).toString('base64url') })
    expect((await served(egress, url)).statusCode).toBe(404)
  })

  it('replaces an aged-out token once and passes a missing image on', async () => {
    const status = (code: number) => () => new Response(null, { status: code })
    const ms = microsoft(status(401), status(404), status(401), status(401))
    const egress = new MsTeamsRelayEgress(APP, ms.fetchImpl, () => NOW)
    const url = urlOf(egress.mediaTicket(ROW, callFor(egress), RELAY))
    expect((await served(egress, url)).statusCode).toBe(404)
    expect(ms.reads.map((read) => read.authorization)).toEqual(['Bearer tok-1', 'Bearer tok-2'])
    expect((await served(egress, url)).statusCode).toBe(502)
    expect(ms.reads).toHaveLength(4)
  })

  it('reads an agent bot’s image as that bot, and not without the blueprint', async () => {
    const blueprint = { appId: '66666666-6666-4666-8666-666666666666', clientSecret: 'blueprint-secret-example' }
    const ms = microsoft()
    const egress = new MsTeamsRelayEgress({ ...APP, blueprint }, ms.fetchImpl, () => NOW)
    const url = urlOf(egress.mediaTicket({ ...ROW, agentBotId: IDENTITY }, callFor(egress), RELAY))
    expect((await served(egress, url)).statusCode).toBe(200)
    // The identity's token is the second one minted, after the blueprint's assertion.
    expect(ms.reads.map((read) => read.authorization)).toEqual(['Bearer tok-2'])
    egress.update(APP)
    expect((await served(egress, url)).statusCode).toBe(503)
  })

  it('forwards a message’s images with a ticket the row’s daemon redeems', async () => {
    const plugin = createMsTeamsIngressPlugin({ fetch: microsoft().fetchImpl })
    plugin.deploymentAssignments!({ revision: 0, msTeamsApp: APP, publicRelayUrl: RELAY })
    const row = { botId: BOT_ROW, platform: 'msteams', secrets: {}, apiAppId: APP_ID, teamId: TENANT } as BotAssignment
    const forwarded: WireNormalizedMessage[] = []
    const host = {
      log,
      dedupPeek: () => false,
      dedupMark: () => {},
      forwardStrict: async (_botId: string, message: WireNormalizedMessage) => {
        forwarded.push(message)
        return { disposition: 'accepted' }
      }
    } as unknown as RelayIngressHost
    const ingest = plugin.buildIngest(row, host)!
    const activity = { ...channelMention, attachments: [{ contentType: 'image/*', contentUrl: IMAGE }] }
    await plugin.handle(ingest, { activity, traceId: 'trace-1' }, host)
    const image = msTeamsImageRef(forwarded[0]!.attachments![0]!.sourceUrl)!
    expect(image).toEqual({ url: IMAGE, ticket: expect.stringMatching(/^i1\./) })
    const reply = await plugin.daemonRequest!(row, { op: 'media-ticket', ...image, maxBytes: 1024 })
    expect(urlOf(reply)).toContain('/msteams/media/')
  })
})
