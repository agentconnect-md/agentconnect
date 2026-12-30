import {
  WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR,
  buildEnvelope,
  decodeEnvelope,
  encode,
  type AgentModelProvider,
  type ProviderKeyProvider
} from '@agentconnect.md/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { DaemonConnection } from '../connection.js'
import type { DaemonWsDeps } from '../deps.js'
import { handleProviderCredentials } from './provider-credentials.js'

const agentId = '11111111-1111-4111-8111-111111111111'
const daemonId = '22222222-2222-4222-8222-222222222222'
const orgId = 'example-org'
const credentials = {
  apiKey: 'example-key',
  endpoint: 'https://gateway.example.test',
  headers: { 'x-extra': 'example-header' }
}

function setup(provider: ProviderKeyProvider = 'typesafe', modelProvider?: AgentModelProvider) {
  const agent = vi.fn(async () => ({ id: agentId, orgId, daemonId, ...(modelProvider ? { modelProvider } : {}) }))
  const get = vi.fn(async () => credentials as typeof credentials | null)
  const conn = { daemonId, orgId, replyTo: vi.fn(), sendError: vi.fn() }
  const deps = { agent: { get: agent }, providerKey: { get } }
  const decoded = decodeEnvelope(
    encode(buildEnvelope('provider-credentials/request', { agentId, provider }, { orgId }))
  )
  if (!decoded.ok) throw new Error('invalid request fixture')
  const run = () =>
    handleProviderCredentials(decoded.frame, conn as unknown as DaemonConnection, deps as unknown as DaemonWsDeps)
  return { agent, get, conn, deps, run }
}

describe('provider credential delivery', () => {
  it('delivers the current organization connection and represents only absence as null', async () => {
    const { get, conn, run } = setup()
    await run()
    expect(get).toHaveBeenCalledWith(orgId, 'typesafe')
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
    get.mockResolvedValueOnce(null)
    await run()
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', {
      credentials: null
    })
  })

  it('refuses a foreign organization or lost placement before reading a secret', async () => {
    const { agent, get, conn, run } = setup()
    agent.mockResolvedValueOnce(null as never)
    await run()
    agent.mockResolvedValueOnce({ id: agentId, orgId, daemonId: 'another-daemon' })
    await run()
    expect(get).not.toHaveBeenCalled()
    expect(agent).toHaveBeenCalledWith(orgId, agentId)
    expect(conn.sendError).toHaveBeenCalledWith(expect.any(String), 'SCOPE_DENIED', expect.any(String), false)
  })

  it('rechecks placement after decrypting and keeps read failures distinct from absent credentials', async () => {
    const { agent, get, conn, run } = setup()
    agent.mockResolvedValueOnce({ id: agentId, orgId, daemonId }).mockResolvedValueOnce(null as never)
    await run()
    expect(conn.replyTo).not.toHaveBeenCalled()
    expect(conn.sendError).toHaveBeenLastCalledWith(expect.any(String), 'SCOPE_DENIED', expect.any(String), false)
    get.mockRejectedValueOnce(new Error('example-secret-must-stay-private'))
    await run()
    expect(conn.sendError).toHaveBeenLastCalledWith(
      expect.any(String),
      'INTERNAL',
      'provider credentials could not be read',
      true
    )
    expect(conn.replyTo).not.toHaveBeenCalled()
  })

  it.each([
    ['anthropic', 'anthropic'],
    ['openai', 'openai'],
    ['auto', 'anthropic'],
    ['auto', 'openai']
  ] as const)(
    'delivers a %s model provider agent its %s key for launches and provider slots',
    async (model, provider) => {
      const { get, conn, run } = setup(provider, model)
      await run()
      expect(get).toHaveBeenCalledWith(orgId, provider)
      expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
    }
  )

  it.each(['typesafe', 'openai', 'openrouter'] as const)(
    'delivers the %s Decision provider key to an agent without a model provider',
    async (provider) => {
      const { get, conn, run } = setup(provider)
      await run()
      expect(get).toHaveBeenCalledWith(orgId, provider)
      expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
    }
  )

  it.each([
    ['anthropic', undefined],
    ['anthropic', 'openai'],
    ['cloudflare', 'auto'],
    ['cloudflare', 'anthropic']
  ] as const)('refuses a configured %s key to an agent whose model provider is %s', async (provider, model) => {
    const { get, conn, run } = setup(provider, model)
    await run()
    expect(get).not.toHaveBeenCalled()
    expect(conn.replyTo).not.toHaveBeenCalled()
    expect(conn.sendError).toHaveBeenLastCalledWith(
      expect.any(String),
      'SCOPE_DENIED',
      'that agent does not use this provider',
      false
    )
  })

  it('rechecks the provider after reading and withholds a key the agent stopped using', async () => {
    const { agent, get, conn, run } = setup('anthropic', 'anthropic')
    agent
      .mockResolvedValueOnce({ id: agentId, orgId, daemonId, modelProvider: 'anthropic' })
      .mockResolvedValueOnce({ id: agentId, orgId, daemonId, modelProvider: 'openai' })
    await run()
    expect(get).toHaveBeenCalledWith(orgId, 'anthropic')
    expect(conn.replyTo).not.toHaveBeenCalled()
    expect(conn.sendError).toHaveBeenLastCalledWith(
      expect.any(String),
      'SCOPE_DENIED',
      'that agent no longer uses this provider',
      false
    )
  })
})

describe('the voice input budget on a credential request (webchat-voice-input.md §5.2)', () => {
  const NOW = Date.parse('2026-07-05T12:00:00.000Z')

  /** A request of purpose `webchat-voice` against an organization's own budget, what it has used, and the deployment's. */
  function voice(own: number | null, usedSeconds: number, deployment?: number, purpose = true) {
    const { get, conn, deps } = setup('openai')
    const budget = vi.fn(async () => ({ secondsPerHour: own, usedSeconds }))
    const decoded = decodeEnvelope(
      encode(
        buildEnvelope(
          'provider-credentials/request',
          { agentId, provider: 'openai', ...(purpose ? { purpose: 'webchat-voice' } : {}) },
          { orgId }
        )
      )
    )
    if (!decoded.ok) throw new Error('invalid request fixture')
    const all = {
      ...deps,
      webchatVoiceUsage: { budget },
      clock: { now: () => NOW },
      config: deployment === undefined ? {} : { WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: deployment }
    }
    const run = () =>
      handleProviderCredentials(decoded.frame, conn as unknown as DaemonConnection, all as unknown as DaemonWsDeps)
    return { get, conn, budget, run }
  }

  it('serves the credential under the budget, summing the hour before now', async () => {
    const { get, conn, budget, run } = voice(600, 599.5)
    await run()
    expect(budget).toHaveBeenCalledWith(orgId, new Date(NOW - 3_600_000))
    expect(get).toHaveBeenCalledWith(orgId, 'openai')
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
  })

  it('refuses with RATE_LIMITED once the hour has used the budget, before any secret is read', async () => {
    const { get, conn, run } = voice(600, 600)
    await run()
    expect(get).not.toHaveBeenCalled()
    expect(conn.replyTo).not.toHaveBeenCalled()
    expect(conn.sendError).toHaveBeenLastCalledWith(expect.any(String), 'RATE_LIMITED', expect.any(String), false)
  })

  it("takes the deployment's budget where the organization set none, and the built-in one where neither did", async () => {
    const underDeployment = voice(null, 50, 100)
    await underDeployment.run()
    expect(underDeployment.conn.replyTo).toHaveBeenCalled()
    const overDeployment = voice(null, 100, 100)
    await overDeployment.run()
    expect(overDeployment.conn.sendError).toHaveBeenLastCalledWith(
      expect.any(String),
      'RATE_LIMITED',
      expect.any(String),
      false
    )
    const underBuiltIn = voice(null, WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR - 1)
    await underBuiltIn.run()
    expect(underBuiltIn.conn.replyTo).toHaveBeenCalled()
    const overBuiltIn = voice(null, WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR)
    await overBuiltIn.run()
    expect(overBuiltIn.conn.sendError).toHaveBeenCalled()
  })

  it("lets an organization's own budget stand above or below the deployment's", async () => {
    const raised = voice(1_000, 500, 100)
    await raised.run()
    expect(raised.conn.replyTo).toHaveBeenCalled()
    const lowered = voice(100, 500, 1_000)
    await lowered.run()
    expect(lowered.conn.sendError).toHaveBeenLastCalledWith(
      expect.any(String),
      'RATE_LIMITED',
      expect.any(String),
      false
    )
  })

  it.each([
    ['the organization turned voice input off', 0, 1_000],
    ['the deployment leaves it off and the organization set none', null, 0]
  ] as const)('answers as no credential where %s, and reads no secret', async (_case, own, deployment) => {
    const { get, conn, run } = voice(own, 0, deployment)
    await run()
    expect(get).not.toHaveBeenCalled()
    expect(conn.sendError).not.toHaveBeenCalled()
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', {
      credentials: null
    })
  })

  it('serves an organization that set a budget of its own where the deployment leaves voice input off', async () => {
    const { conn, run } = voice(600, 0, 0)
    await run()
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
  })

  it('checks nothing for a request that names no purpose: a Decision reads the key as before', async () => {
    const { conn, budget, run } = voice(0, 9_999, 0, false)
    await run()
    expect(budget).not.toHaveBeenCalled()
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
  })
})

describe('where the voice input budget sits among the checks', () => {
  const ask = (deps: Record<string, unknown>, conn: unknown) => {
    const decoded = decodeEnvelope(
      encode(
        buildEnvelope(
          'provider-credentials/request',
          { agentId, provider: 'openai', purpose: 'webchat-voice' },
          { orgId }
        )
      )
    )
    if (!decoded.ok) throw new Error('invalid request fixture')
    return handleProviderCredentials(decoded.frame, conn as DaemonConnection, deps as unknown as DaemonWsDeps)
  }

  it('refuses a daemon that does not serve the agent before it reads that organization’s budget', async () => {
    const { agent, conn, deps } = setup('openai')
    const budget = vi.fn(async () => ({ secondsPerHour: 0, usedSeconds: 0 }))
    agent.mockResolvedValueOnce({ id: agentId, orgId, daemonId: 'another-daemon' })
    await ask({ ...deps, webchatVoiceUsage: { budget }, clock: { now: () => 0 }, config: {} }, conn)
    expect(budget).not.toHaveBeenCalled()
    expect(conn.sendError).toHaveBeenLastCalledWith(expect.any(String), 'SCOPE_DENIED', expect.any(String), false)
  })

  it('serves a request that names the purpose where this Control Plane holds no budget', async () => {
    const { conn, deps } = setup('openai')
    await ask(deps, conn)
    expect(conn.replyTo).toHaveBeenLastCalledWith(expect.anything(), 'provider-credentials/reply', { credentials })
  })
})
