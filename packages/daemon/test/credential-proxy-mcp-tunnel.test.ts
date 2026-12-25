import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo, LookupFunction } from 'node:net'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { afterAll, describe, expect, it } from 'vitest'
import { generateCa } from '@anthropic-ai/sandbox-runtime'
import { createMitmCA } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { mintLeafCert } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-leaf.js'
import { loadProxyCa } from '../src/credential-proxy/ca.js'
import { loadPlaceholderKey } from '../src/credential-proxy/placeholder.js'
import { CredentialProxy } from '../src/credential-proxy/proxy.js'

// An srt session's MCP servers reach the relay through the agent's proxy socket, since SRT refuses a name that resolves to this host (#5055).

const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const RELAY = 'relay.example.test'
const quiet = { info: () => {}, warn: () => {} }

const toLoopback: LookupFunction = (_host, options, callback) => {
  if (options.all)
    (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [
      { address: '127.0.0.1', family: 4 }
    ])
  else callback(null, '127.0.0.1', 4)
}

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function proxyWith(tunnels: (agentId: string) => string[], lookup?: LookupFunction) {
  // A short root, so the socket path fits AF_UNIX.
  const dir = mkdtempSync('/tmp/acpt-')
  dirs.push(dir)
  const ca = loadProxyCa(join(dir, 'ca'))
  const proxy = new CredentialProxy({
    key: loadPlaceholderKey(join(dir, 'proxy.key')),
    ca,
    mint: async () => ({ username: 'x-access-token', token: 'ghs_minted', access: 'write' as const }),
    workspaceRepo: () => undefined,
    instancesOf: () => [],
    runningAgents: () => [AGENT, OTHER],
    knownAgent: () => true,
    mcpTunnelsOf: tunnels,
    log: quiet,
    ...(lookup ? { upstream: { lookupFor: () => lookup } } : {})
  })
  return { proxy, dir }
}

/** A CONNECT over the agent's socket: its status, and with `ca` the TLS peer's issuer once the tunnel opened. */
function connectThrough(socketPath: string, authority: string, ca?: string): Promise<{ status: number; cn?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method: 'CONNECT', path: authority })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200 || ca === undefined) {
        socket.destroy()
        return resolve({ status: res.statusCode ?? 0 })
      }
      const tls = tlsConnect({ socket, servername: authority.replace(/:\d+$/, ''), ca }, () => {
        const cn = tls.getPeerCertificate().issuer?.CN
        tls.end()
        resolve({ status: 200, ...(typeof cn === 'string' ? { cn } : {}) })
      })
      tls.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('an srt session’s MCP servers through the agent’s proxy socket', () => {
  it('routes each HTTPS MCP server’s host to the agent’s own socket, and no other agent’s', () => {
    const { proxy } = proxyWith((agentId) =>
      agentId === AGENT ? [`https://${RELAY}/mcp/1`, 'http://plain.example.test/mcp/2', 'not a url'] : []
    )
    expect(proxy.domainsFor(AGENT)).toEqual([RELAY])
    expect(proxy.domainsFor(OTHER)).toEqual([])
  })

  // The Unix socket is srt's route, which Windows never runs.
  it('tunnels the relay untouched on its own port only, and leaves other names as they were', async () => {
    const relayCa = generateCa({ cn: 'relay CA' })
    const leaf = mintLeafCert(createMitmCA({ caCertPem: relayCa.certPem, caKeyPem: relayCa.keyPem }), RELAY)
    const relay = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
    const port = (relay.address() as AddressInfo).port
    // Another service on the same host, which the relay's name must not reach.
    const sshd = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => sshd.listen(0, '127.0.0.1', resolve))
    const other = (sshd.address() as AddressInfo).port
    const { proxy, dir } = proxyWith(
      (agentId) => (agentId === AGENT ? [`https://${RELAY}:${port}/mcp/1`] : []),
      toLoopback
    )
    await proxy.start(join(dir, 'run'))
    try {
      const socketPath = proxy.socketFor(AGENT)
      // The relay's own certificate answers, so the proxy neither terminates nor reads the session's MCP traffic.
      expect(await connectThrough(socketPath, `${RELAY}:${port}`, relayCa.certPem)).toEqual({
        status: 200,
        cn: 'relay CA'
      })
      // Another port on the same name is refused: the route is the MCP server, not the host.
      expect((await connectThrough(socketPath, `${RELAY}:${other}`)).status).not.toBe(200)
      // A name the agent has no MCP server on reaches the socket as before.
      expect((await connectThrough(socketPath, `elsewhere.example.test:${other}`)).status).toBe(200)
    } finally {
      await proxy.stop()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
      await new Promise<void>((resolve) => sshd.close(() => resolve()))
    }
  })

  it('refuses a removed MCP server’s name, which srt still routes to the socket', async () => {
    const relay = createHttpsServer({}, (_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
    const port = (relay.address() as AddressInfo).port
    let tunnels = [`https://${RELAY}:${port}/mcp/1`]
    const { proxy, dir } = proxyWith((agentId) => (agentId === AGENT ? tunnels : []), toLoopback)
    await proxy.start(join(dir, 'run'))
    try {
      const socketPath = proxy.socketFor(AGENT)
      expect(proxy.domainsFor(AGENT)).toContain(RELAY)
      tunnels = []
      expect((await connectThrough(socketPath, `${RELAY}:${port}`)).status).not.toBe(200)
    } finally {
      await proxy.stop()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
    }
  })

  it('still refuses an MCP server whose name resolves to loopback', async () => {
    const relay = createHttpsServer({}, (_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
    const port = (relay.address() as AddressInfo).port
    const { proxy, dir } = proxyWith((agentId) => (agentId === AGENT ? [`https://localhost:${port}/mcp/1`] : []))
    await proxy.start(join(dir, 'run'))
    try {
      expect((await connectThrough(proxy.socketFor(AGENT), `localhost:${port}`)).status).not.toBe(200)
    } finally {
      await proxy.stop()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
    }
  })
})
