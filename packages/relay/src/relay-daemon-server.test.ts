import { describe, it, expect, afterEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import type { FastifyInstance } from 'fastify'
import {
  buildRelayDaemonFrame,
  RELAY_DAEMON_SUBPROTOCOL,
  RELAY_DAEMON_WS_PATH,
  RD_CODEHOST_REPLY_TARGET_V1,
  RD_DECISION_ROUTE_V1,
  RD_EMAIL_ATTACHMENTS_V1,
  RD_PLATFORM_REQUEST_V1,
  RD_WEBCHAT_IMAGES_V1,
  RD_WEBCHAT_PROMPT_SUGGESTION_V1,
  type RcVerifyResult,
  type RelayDaemonFrame
} from '@agentconnect.md/protocol'
import { FakeClock } from '@agentconnect.md/connection'
import { createRelayDaemonServer, type RelayDaemonServer, type RelayDaemonServerDeps } from './relay-daemon-server.js'
import type { Logger } from './log.js'

const RELAY_ID = '11111111-1111-4111-8111-111111111111'
const DAEMON_ID = '22222222-2222-4222-8222-222222222222'
const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

let http: Server | undefined
let rd: RelayDaemonServer | undefined

afterEach(async () => {
  for (const ws of rd?.wss.clients ?? []) ws.terminate()
  rd?.wss.close()
  await new Promise<void>((r) => (http ? http.close(() => r()) : r()))
  http = undefined
  rd = undefined
})

async function start(
  verify: RelayDaemonServerDeps['verify'],
  relayId: () => string | undefined = () => RELAY_ID,
  onDaemonReady?: RelayDaemonServerDeps['onDaemonReady'],
  onDaemonLinkClosed?: RelayDaemonServerDeps['onDaemonLinkClosed']
): Promise<string> {
  http = createServer()
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', () => r()))
  rd = createRelayDaemonServer({ server: http } as unknown as FastifyInstance, {
    verify,
    relayId,
    clock: new FakeClock(),
    onChat: () => {},
    onWebchatPost: () => {},
    onAgentMsg: async () => ({ deliveryId: 'unused', delivered: false }),
    onRoute: async (_from, msg) => ({ deliveryId: msg.deliveryId, disposition: 'admitted' as const }),
    onRouteReport: () => ({ accepted: true }),
    ...(onDaemonReady ? { onDaemonReady } : {}),
    ...(onDaemonLinkClosed ? { onDaemonLinkClosed } : {}),
    log: silentLog
  })
  const port = (http.address() as AddressInfo).port
  return `ws://127.0.0.1:${port}`
}

function dial(base: string, sub: string): Promise<WebSocket> {
  const ws = new WebSocket(`${base}${RELAY_DAEMON_WS_PATH}`, sub)
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('close', (c) => reject(new Error(`closed before open: ${c}`)))
  })
}
function nextFrame(ws: WebSocket, type: string): Promise<RelayDaemonFrame> {
  return new Promise((resolve, reject) => {
    const onMsg = (d: Buffer): void => {
      const f = JSON.parse(d.toString()) as RelayDaemonFrame
      if (f.type === type) {
        ws.off('message', onMsg)
        resolve(f)
      }
    }
    ws.on('message', onMsg)
    ws.once('close', (c) => reject(new Error(`closed waiting for ${type}: ${c}`)))
  })
}
const closeCode = (ws: WebSocket): Promise<number> => new Promise((r) => ws.once('close', (c) => r(c)))
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20))

describe('createRelayDaemonServer (rd/* accept edge)', () => {
  it('names the link that closed, so what waited for an answer on it can be answered', async () => {
    const verify = vi.fn(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'org-1' }) as RcVerifyResult)
    const closed = vi.fn()
    const base = await start(verify, undefined, undefined, closed)
    const ws = await dial(base, RELAY_DAEMON_SUBPROTOCOL)
    ws.send(JSON.stringify(buildRelayDaemonFrame('rd/hello', { apiKey: 'k', daemonId: DAEMON_ID })))
    await nextFrame(ws, 'rd/hello/ok')
    const link = rd!.get(DAEMON_ID)
    expect(link).toBeDefined()
    ws.close()
    await vi.waitFor(() => expect(closed).toHaveBeenCalledExactlyOnceWith(link))
  })

  it('rd/hello → rd/hello/ok, tracks the daemon, and revoke() drops its socket', async () => {
    const verify = vi.fn(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'org-1' }) as RcVerifyResult)
    const base = await start(verify)
    const ws = await dial(base, RELAY_DAEMON_SUBPROTOCOL)

    ws.send(JSON.stringify(buildRelayDaemonFrame('rd/hello', { apiKey: 'k', daemonId: DAEMON_ID })))
    const ok = await nextFrame(ws, 'rd/hello/ok')
    expect(ok.payload).toEqual({
      relayId: RELAY_ID,
      capabilities: [
        RD_CODEHOST_REPLY_TARGET_V1,
        RD_DECISION_ROUTE_V1,
        RD_EMAIL_ATTACHMENTS_V1,
        RD_PLATFORM_REQUEST_V1,
        RD_WEBCHAT_IMAGES_V1,
        RD_WEBCHAT_PROMPT_SUGGESTION_V1
      ]
    })
    expect(verify).toHaveBeenCalledWith('daemon-key', 'k', DAEMON_ID)
    await tick()
    expect(rd!.size()).toBe(1)

    // An org-scoped key daemon is outside the duty plane — never a rendezvous candidate.
    expect(rd!.get(DAEMON_ID)?.credentialKind).toBe('daemon-key')
    expect(rd!.rendezvousCandidate()).toBeUndefined()

    // CP-driven revoke: closes the daemon's rd/* socket and clears the map.
    const closed = closeCode(ws)
    rd!.revoke(DAEMON_ID)
    expect(await closed).toBe(4409)
    await tick()
    expect(rd!.size()).toBe(0)
  })

  it('reports every READY link, a redial included, so browsers can resume what the gap dropped', async () => {
    const verify = vi.fn(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'org-1' }) as RcVerifyResult)
    const onDaemonReady = vi.fn()
    const base = await start(verify, undefined, onDaemonReady)
    const hello = buildRelayDaemonFrame('rd/hello', { apiKey: 'k', daemonId: DAEMON_ID })

    const first = await dial(base, RELAY_DAEMON_SUBPROTOCOL)
    first.send(JSON.stringify(hello))
    await nextFrame(first, 'rd/hello/ok')
    expect(onDaemonReady).toHaveBeenCalledTimes(1)
    first.terminate()
    await tick()

    const second = await dial(base, RELAY_DAEMON_SUBPROTOCOL)
    second.send(JSON.stringify(hello))
    await nextFrame(second, 'rd/hello/ok')
    expect(onDaemonReady).toHaveBeenCalledTimes(2)
    expect(onDaemonReady).toHaveBeenLastCalledWith(DAEMON_ID)
  })

  it('routes to the newest link while an older one is still registered half-open', async () => {
    const verify = vi.fn(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'org-1' }) as RcVerifyResult)
    const base = await start(verify)
    const hello = buildRelayDaemonFrame('rd/hello', { apiKey: 'k', daemonId: DAEMON_ID })

    // The old socket stays open here: a peer gone without a FIN looks exactly like this until keepalive.
    const stale = await dial(base, RELAY_DAEMON_SUBPROTOCOL)
    stale.send(JSON.stringify(hello))
    await nextFrame(stale, 'rd/hello/ok')
    const fresh = await dial(base, RELAY_DAEMON_SUBPROTOCOL)
    fresh.send(JSON.stringify(hello))
    await nextFrame(fresh, 'rd/hello/ok')
    await tick()
    expect(rd!.size()).toBe(2)

    const staleFrames: string[] = []
    stale.on('message', (d: Buffer) => staleFrames.push((JSON.parse(d.toString()) as RelayDaemonFrame).type))
    const received = nextFrame(fresh, 'rd/msg')
    void rd!
      .get(DAEMON_ID)!
      .sendMsg(
        {
          source: 'hook',
          agentId: DAEMON_ID,
          sessionKey: 'example-org/example-repo#releases',
          msgId: 'h:d:release',
          hookId: RELAY_ID,
          deliveryKey: 'd',
          firedAt: '2026-01-01T00:00:00.000Z'
        },
        { maxTries: 1 }
      )
      .catch(() => {})
    expect((await received).type).toBe('rd/msg')
    await tick()
    expect(staleFrames).not.toContain('rd/msg')
  })

  it('offers a projected-token pool member as the webchat rendezvous candidate', async () => {
    const verify = vi.fn(async () => ({ ok: true, daemonId: DAEMON_ID }) as RcVerifyResult)
    const base = await start(verify)
    const ws = await dial(base, RELAY_DAEMON_SUBPROTOCOL)

    ws.send(JSON.stringify(buildRelayDaemonFrame('rd/hello', { serviceAccountToken: 't', daemonId: DAEMON_ID })))
    await nextFrame(ws, 'rd/hello/ok')
    expect(verify).toHaveBeenCalledWith('daemon-token', 't', DAEMON_ID)
    await tick()

    const candidate = rd!.rendezvousCandidate()
    expect(candidate?.daemonId).toBe(DAEMON_ID)
    expect(candidate?.conn.credentialKind).toBe('daemon-token')

    rd!.revoke(DAEMON_ID)
    await tick()
    expect(rd!.rendezvousCandidate()).toBeUndefined()
    ws.close()
  })

  it('rejects a client that does not offer the rd subprotocol', async () => {
    const base = await start(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'o' }))
    await expect(dial(base, 'agentconnect.v1')).rejects.toThrow()
  })

  it('revoke() for an unknown daemon is a no-op', async () => {
    await start(async () => ({ ok: true, daemonId: DAEMON_ID, orgId: 'o' }))
    expect(() => rd!.revoke('nobody')).not.toThrow()
  })
})
