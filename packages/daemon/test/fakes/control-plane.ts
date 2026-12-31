// A control plane on a loopback WebSocket: it registers one daemon and keeps every frame that daemon sends.
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { buildEnvelope } from '@agentconnect.md/protocol'

const DAEMON_ID = '22222222-2222-4222-8222-222222222222'

export async function fakeControlPlane(serverFeatures: string[] = []) {
  const received: Array<{ id: string; type: string; payload: unknown }> = []
  const replies: Record<string, unknown> = {
    auth: { daemonId: DAEMON_ID, sessionEpoch: 1, heartbeatSec: 20, serverTime: new Date(0).toISOString() },
    register: {
      routingEpoch: 1,
      serverFeatures,
      assignments: [],
      crons: [],
      leases: [],
      drop: { assignments: [], crons: [] }
    }
  }
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: (names) => [...names][0] ?? false })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  server.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as (typeof received)[number]
      received.push(frame)
      const reply = replies[frame.type]
      if (reply)
        socket.send(JSON.stringify(buildEnvelope(`${frame.type}/ok` as never, reply as never, { corr: frame.id })))
    })
  )
  const { port } = server.address() as AddressInfo

  return {
    /** The daemon config that connects to it. */
    config: {
      daemonId: DAEMON_ID,
      controlPlane: { enabled: true, url: `ws://127.0.0.1:${port}`, key: 'example-key' }
    },
    /** The payload of the first frame of this type, once the daemon has sent one. */
    payloadOf: (type: string) => received.find((frame) => frame.type === type)?.payload,
    close: () => {
      for (const client of server.clients) client.terminate()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
