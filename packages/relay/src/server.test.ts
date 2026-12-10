/** The request log keeps the path only, and the generic-webhook token in that path never reaches it either. */
import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { redactWebhookToken } from './observability.js'
import { buildRelayServer } from './server.js'

const deps = { isReady: () => true, relayId: () => 'relay-1' }

describe('request-log redaction', () => {
  it('redacts the webhook capability token, keeping the rest of the path', () => {
    expect(redactWebhookToken('/webhooks/in/whk_ab12cd34')).toBe('/webhooks/in/<redacted>')
    expect(redactWebhookToken('/webhooks/in/whk_ab12cd34/deliveries/d1')).toBe('/webhooks/in/<redacted>/deliveries/d1')
    // Unknown/typo'd tokens 404, and those requests are logged too.
    expect(redactWebhookToken('/webhooks/in/probe')).toBe('/webhooks/in/<redacted>')
  })

  it('leaves every other path untouched', () => {
    for (const url of ['/healthz', '/readyz', '/slack/events', '/webhooks/in', '/x/webhooks/in/whk_1']) {
      expect(redactWebhookToken(url)).toBe(url)
    }
  })

  it('serializes a live request with the token already redacted', async () => {
    const lines: unknown[] = []
    const app = buildRelayServer(deps, {
      logger: { level: 'info', stream: { write: (s: string) => lines.push(JSON.parse(s)) } }
    })
    await app.inject({ method: 'POST', url: '/webhooks/in/whk_secret_value' })
    await app.close()

    const urls = lines
      .map((l) => (l as { req?: { url?: string } }).req?.url)
      .filter((u): u is string => typeof u === 'string')
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith('/webhooks/in/<redacted>'))).toBe(true)
    // The decisive assertion: the raw token is nowhere in the emitted log records.
    expect(JSON.stringify(lines)).not.toContain('whk_secret_value')
  })

  it('drops the query string, from the log and from a 404 answer', async () => {
    const lines: unknown[] = []
    const app = buildRelayServer(deps, {
      logger: { level: 'info', stream: { write: (s: string) => lines.push(JSON.parse(s)) } }
    })
    const query = 'code=synthetic-oauth-code&state=synthetic-oauth-state'
    await app.inject({ method: 'POST', url: `/webhooks/in/whk_secret_value?${query}` })
    const unrouted = await app.inject({ method: 'GET', url: `/no-such-route?${query}` })
    await app.close()

    expect(unrouted.statusCode).toBe(404)
    expect(unrouted.json()).toEqual({
      message: 'Route GET:/no-such-route not found',
      error: 'Not Found',
      statusCode: 404
    })
    const urls = lines.map((l) => (l as { req?: { url?: string } }).req?.url).filter((u) => u !== undefined)
    expect(urls).toEqual(['/webhooks/in/<redacted>', '/no-such-route'])
    for (const secret of ['whk_secret_value', 'synthetic-oauth-code', 'synthetic-oauth-state']) {
      expect(JSON.stringify(lines)).not.toContain(secret)
    }
  })

  it('redacts through a caller-supplied logger instance too', async () => {
    // `loggerInstance` is a SEPARATE Fastify option from `logger`, carrying a pino
    // whose serializers were fixed at construction — so merging into `logger` alone
    // would leave this path printing the raw url. Borrowing another Fastify's `log`
    // gives a realistic instance (default serializers already installed) with no
    // extra dependency.
    const lines: unknown[] = []
    const carrier = Fastify({ logger: { level: 'info', stream: { write: (s: string) => lines.push(JSON.parse(s)) } } })
    const app = buildRelayServer(deps, { loggerInstance: carrier.log })
    await app.inject({ method: 'POST', url: '/webhooks/in/whk_secret_value' })
    await app.close()

    expect(lines.length).toBeGreaterThan(0)
    expect(JSON.stringify(lines)).not.toContain('whk_secret_value')
    expect(JSON.stringify(lines)).toContain('/webhooks/in/<redacted>')
  })

  it('still serves its probes with logging switched off', async () => {
    const app = buildRelayServer(deps, { logger: false })
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
    await app.close()
  })
})
