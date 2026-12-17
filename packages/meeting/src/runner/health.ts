// The container's liveness endpoint (google-meeting-service.md §5.1): GET /healthz on the slot's own port, 200 while the runner works.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface HealthServer {
  readonly port: number
  close(): Promise<void>
}

export function startHealth(options: { port: number; host?: string; healthy: () => boolean }): Promise<HealthServer> {
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    if (path !== '/healthz') {
      res.writeHead(404).end()
      return
    }
    const ok = options.healthy()
    res.writeHead(ok ? 200 : 503, { 'content-type': 'text/plain' }).end(ok ? 'ok\n' : 'unhealthy\n')
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    // Every interface: the kubelet probes the pod IP, and the slot's port is its own.
    server.listen(options.port, options.host ?? '0.0.0.0', () => {
      server.off('error', reject)
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })
}
