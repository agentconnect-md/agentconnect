// The daemon's own inbound path records what a witness check needs (organization-handbook.md §6.2, §6.3).
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Daemon } from '../src/daemon.js'
import { isMessageReference } from '../src/messages/provenance.js'
import type { PlatformChannelInfo } from '../src/platforms/contract.js'
import { confirmsInternalAudience } from '../src/platforms/read-ports.js'
import { sessionKey, transcriptChannelKey } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const TEST_ORG = 'org_test0000000000000000000'
const AGENTS = ['bot-a', 'bot-b']
const THREAD = '1720000000.000100'

/** Two agents in one channel, each behind its own Slack app, so each has its own transport scope. */
function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-provenance-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  for (const id of AGENTS) {
    const dir = join(root, 'agents', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'agent.json'),
      JSON.stringify({
        id,
        name: id,
        status: 'active',
        runtime: 'claude',
        workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
        integrations: [
          {
            id: `int-${id}`,
            platform: 'slack',
            core: { bindRules: [{ match: { kind: 'auto' }, channel: 'C1' }] },
            config: { botToken: `xoxb-${id}`, appToken: `xapp-${id}` }
          }
        ],
        output: { mode: 'low' }
      })
    )
  }
  return root
}

async function boot(audience: { layer: 'shared' | 'person' | 'place'; external: boolean } | Error) {
  let release: () => void = () => {}
  const turn = new Promise<void>((resolve) => (release = resolve))
  const daemon = new Daemon({
    root: scaffold(),
    hostFactory: () =>
      ({
        __started: true,
        start: vi.fn(async () => {}),
        newSession: vi.fn(async () => 'acp-1'),
        // The turn stays live until the test lets it end.
        prompt: vi.fn(async () => {
          await turn
          return 'end_turn'
        }),
        cancel: vi.fn(),
        stop: vi.fn()
      }) as any,
    // A well-formed workspace id: the session source gate binds a channel session to its workspace.
    // The person is a full member of that workspace, as Slack's own user lookup says.
    slackAppFactory: fakeSlackAppFactory({
      teamId: 'T0EXAMPLE',
      users: { U0PERSON: { id: 'U0PERSON', team_id: 'T0EXAMPLE' } }
    })
  })
  await daemon.start()
  const d = daemon as any
  const placements = AGENTS.map((agentId) => ({
    agentId,
    daemonId: 'local-daemon',
    integrationId: `int-${agentId}`,
    name: agentId,
    botAppId: `A-${agentId}`,
    callPolicy: 'all' as const,
    allowedCallerAgentIds: [],
    outboundPolicy: 'all' as const,
    allowedTargetAgentIds: []
  }))
  d.cpCollab.replace({
    generation: 1,
    channels: [{ orgId: TEST_ORG, platform: 'slack', channelId: 'C1', agents: placements }],
    agents: placements.map((p) => ({ ...p, orgId: TEST_ORG }))
  })
  const answer = audience instanceof Error ? { layer: 'shared' as const, external: false } : audience
  d.memoryLayers.audienceOf = async () => ({ ...answer, confirmed: answer.layer === 'shared' })
  // Only the lookup ingestion makes fails: the turn's own memory layer keeps its answer.
  if (audience instanceof Error)
    d.messageAudiences.deps.resolve = async () => {
      throw audience
    }
  return { daemon, d, release }
}

const post = (ts: string, over: Record<string, unknown> = {}) => ({
  msgId: `slack:C1:${ts}`,
  traceId: 't',
  source: 'user' as const,
  platform: 'slack' as const,
  channel: 'C1',
  thread: THREAD,
  sender: { id: 'U0PERSON', isBot: false, authoredBy: 'person' as const },
  text: 'releases go out on Tuesdays',
  mentionedBots: [] as string[],
  isDm: false,
  ...over
})

/** The one transcript row a message left in an agent's scope. */
async function rowOf(d: any, agentId: string, ts: string) {
  const scope = d.transportScopeForIntegrationIds([`int-${agentId}`])
  const record = await d.store.channelRecordRef(transcriptChannelKey('C1', scope), ts, agentId)
  return { scope, record }
}

const settled = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition never held')
}

describe('daemon message provenance', () => {
  it('gives one message the same reference on two agents’ bots and on a redelivery, and proves it a witness', async () => {
    const { daemon, d, release } = await boot({ layer: 'shared', external: false })
    try {
      const ts = '1720000000.000200'
      await d.onInboundOutcome(post(ts), ['int-bot-a'])
      await d.onInboundOutcome(post(ts), ['int-bot-b'])
      await d.onInboundOutcome(post(ts, { traceId: 'retry' }), ['int-bot-a'])
      const scopes = AGENTS.map((id) => d.transportScopeForIntegrationIds([`int-${id}`]))
      expect(scopes[0]).not.toBe(scopes[1])

      const sessions: Record<string, string> = {}
      await settled(async () => {
        for (const [i, agentId] of AGENTS.entries()) {
          const id = await d.store.outwardSessionIdFor(sessionKey('slack', 'C1', THREAD, agentId, scopes[i]), agentId)
          if (!id) return false
          sessions[agentId] = id
        }
        return true
      })
      const refs: string[] = []
      for (const [i, agentId] of AGENTS.entries()) {
        const rows = await d.store.dreamTranscriptText(
          {
            transcriptChannel: transcriptChannelKey('C1', scopes[i]),
            coordinate: THREAD,
            sessionKey: sessionKey('slack', 'C1', THREAD, agentId, scopes[i]),
            agentId
          },
          50
        )
        const mine = rows.filter((r: any) => r.sender === 'U0PERSON')
        expect(mine).toHaveLength(1)
        expect(mine[0].authorClass).toBe('person')
        expect(isMessageReference(mine[0].ref)).toBe(true)
        refs.push(mine[0].ref)
      }
      expect(refs[0]).toBe(refs[1])

      // The audience is resolved off the ingress path and stamped once the row exists.
      await settled(
        async () =>
          (await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessions['bot-a']!, ref: refs[0]! })).witness
      )
      for (const agentId of AGENTS)
        expect(await daemon.witnesses.verify({ agentId, sessionId: sessions[agentId]!, ref: refs[0]! })).toEqual({
          witness: true,
          supports: 'witness',
          sessionId: sessions[agentId],
          reference: refs[0],
          authorClass: 'person',
          audience: 'members'
        })
      // One agent cannot cite through another's session.
      expect(
        await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessions['bot-b']!, ref: refs[0]! })
      ).toMatchObject({ witness: false, refusal: 'unknown-session' })

      // The message that started the live turn passes the same check (§6.3).
      const ctx = { agentId: 'bot-a', platform: 'slack', channel: 'C1', thread: THREAD, transportScope: scopes[0] }
      expect(await daemon.turnStartWitness(ctx as any)).toMatchObject({
        witness: true,
        supports: 'witness',
        reference: refs[0]
      })
      release()
      await settled(async () => !d.activeGateEntries.has(sessionKey('slack', 'C1', THREAD, 'bot-a', scopes[0])))
      expect(await daemon.turnStartWitness(ctx as any)).toMatchObject({ witness: false, refusal: 'unknown-session' })
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('calls a person’s post in a place it could not confirm a private share, and a bot’s or an unvouched sender’s nothing', async () => {
    const { daemon, d, release } = await boot({ layer: 'place', external: false })
    try {
      const person = '1720000000.000200'
      const bot = '1720000000.000300'
      const unvouched = '1720000000.000400'
      await d.onInboundOutcome(post(person), ['int-bot-a'])
      await d.onInboundOutcome(post(bot, { sender: { id: 'B0WEBHOOK', isBot: true, authoredBy: 'integration' } }), [
        'int-bot-a'
      ])
      await d.onInboundOutcome(post(unvouched, { sender: { id: 'U0OTHER', isBot: false } }), ['int-bot-a'])
      const { scope } = await rowOf(d, 'bot-a', person)
      const key = sessionKey('slack', 'C1', THREAD, 'bot-a', scope)
      let sessionId: string | undefined
      await settled(async () => (sessionId = await d.store.outwardSessionIdFor(key, 'bot-a')) !== undefined)
      const scopeOf = {
        transcriptChannel: transcriptChannelKey('C1', scope),
        coordinate: THREAD,
        sessionKey: key,
        agentId: 'bot-a'
      }
      await settled(async () =>
        (await d.store.dreamTranscriptText(scopeOf, 50)).some((r: any) => r.audience === 'unconfirmed')
      )
      const rows = await d.store.dreamTranscriptText(scopeOf, 50)
      const classes = Object.fromEntries(rows.map((r: any) => [r.sender, r.authorClass]))
      expect(classes).toMatchObject({ U0PERSON: 'person', B0WEBHOOK: 'integration' })
      expect(classes.U0OTHER).toBeUndefined()
      const supports: Record<string, unknown> = {}
      for (const row of rows.filter((r: any) => r.ref)) {
        const verdict = await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessionId!, ref: row.ref })
        expect(verdict.witness).toBe(false)
        supports[row.sender] = verdict.supports
      }
      expect(supports).toEqual({ U0PERSON: 'private-share', B0WEBHOOK: undefined, U0OTHER: undefined })
    } finally {
      release()
      await daemon.stop()
    }
  })

  it.each([
    ['slack', 'connByIntegration'],
    ['msteams', 'msTeamsConnByIntegration'],
    ['mattermost', 'mattermostConnByIntegration']
  ])('asks the live %s connection whether a place is shared now', async (platform, connections) => {
    const { daemon, d, release } = await boot({ layer: 'shared', external: false })
    try {
      expect(confirmsInternalAudience(platform)).toBe(true)
      const getChannelInfo = vi.fn(async (): Promise<PlatformChannelInfo> => ({
        id: 'C9',
        isIm: false,
        externalReason: null
      }))
      const bound = { id: 'int-live', platform, core: { bindRules: [], externalChannels: [] }, config: {} }
      const configOf = d.integrationConfigById.bind(d)
      d.integrationConfigById = (id: string) => (id === 'int-live' ? bound : configOf(id))
      d[connections].set('int-live', { getChannelInfo })
      expect(await d.placeTrust.confirm('int-live', 'C9')).toBe('internal')
      expect(getChannelInfo).toHaveBeenCalledWith('C9')
      // A lookup that could not tell is neither internal nor remembered.
      getChannelInfo.mockResolvedValueOnce({ id: 'C8', isIm: false })
      expect(await d.placeTrust.confirm('int-live', 'C8')).toBe('unknown')
      expect(await d.placeTrust.confirm('int-live', 'C8')).toBe('internal')
      d[connections].delete('int-live')
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('lets a sign of outside sharing win over a members-only answer cached a moment ago', async () => {
    const { daemon, d, release } = await boot({ layer: 'shared', external: false })
    try {
      const first = '1720000000.000200'
      await d.onInboundOutcome(post(first), ['int-bot-a'])
      const { scope } = await rowOf(d, 'bot-a', first)
      const key = sessionKey('slack', 'C1', THREAD, 'bot-a', scope)
      let sessionId: string | undefined
      await settled(async () => (sessionId = await d.store.outwardSessionIdFor(key, 'bot-a')) !== undefined)
      const scopeOf = {
        transcriptChannel: transcriptChannelKey('C1', scope),
        coordinate: THREAD,
        sessionKey: key,
        agentId: 'bot-a'
      }
      const rowSaying = async (text: string) =>
        (await d.store.dreamTranscriptText(scopeOf, 50)).find((r: any) => r.text === text)
      const verify = async (ref: string) =>
        await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessionId!, ref })
      await settled(async () => (await rowSaying('releases go out on Tuesdays'))?.audience === 'members')
      const earlier = (await rowSaying('releases go out on Tuesdays')).ref
      expect(await verify(earlier)).toMatchObject({ witness: true, supports: 'witness' })

      // Inside the cache's minute the platform delivers a message from the channel as one shared with another organization.
      await d.onInboundOutcome(post('1720000000.000300', { text: 'welcome, partners', externallyShared: true }), [
        'int-bot-a'
      ])
      // A later message carries no flag of its own; what the daemon now knows of the place still wins.
      await d.onInboundOutcome(post('1720000000.000400', { text: 'and deploys are on Fridays' }), ['int-bot-a'])
      for (const text of ['welcome, partners', 'and deploys are on Fridays']) {
        await settled(async () => (await rowSaying(text)) !== undefined)
        const row = await rowSaying(text)
        expect(row).toMatchObject({ authorClass: 'person', audience: 'external' })
        const verdict = await verify(row.ref)
        expect(verdict).toMatchObject({ witness: false, refusal: 'audience', audience: 'external' })
        expect(verdict.supports).toBeUndefined()
      }
      // The message recorded as members-only before the share was known is no witness now either.
      expect(await verify(earlier)).toEqual({
        witness: false,
        refusal: 'audience',
        sessionId,
        reference: earlier,
        authorClass: 'person',
        audience: 'external'
      })
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('asks the platform at verification, so a share no message has shown yet still refuses the witness', async () => {
    const { daemon, d, release } = await boot({ layer: 'shared', external: false })
    try {
      const ts = '1720000000.000200'
      await d.onInboundOutcome(post(ts), ['int-bot-a'])
      const { scope } = await rowOf(d, 'bot-a', ts)
      const key = sessionKey('slack', 'C1', THREAD, 'bot-a', scope)
      let sessionId: string | undefined
      await settled(async () => (sessionId = await d.store.outwardSessionIdFor(key, 'bot-a')) !== undefined)
      const scopeOf = {
        transcriptChannel: transcriptChannelKey('C1', scope),
        coordinate: THREAD,
        sessionKey: key,
        agentId: 'bot-a'
      }
      const mine = async () =>
        (await d.store.dreamTranscriptText(scopeOf, 50)).find((r: any) => r.sender === 'U0PERSON')
      await settled(async () => (await mine())?.audience === 'members')
      const lookup = vi
        .spyOn(d.connForIntegration('int-bot-a'), 'getChannelInfo')
        .mockResolvedValue({ externalReason: 'externallyShared' })
      const ref = (await mine()).ref
      expect(await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessionId!, ref })).toMatchObject({
        witness: false,
        refusal: 'audience',
        audience: 'external'
      })
      expect(lookup).toHaveBeenCalledWith('C1')
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('refuses a witness when the platform cannot say at verification whether the channel is shared', async () => {
    const { daemon, d, release } = await boot({ layer: 'shared', external: false })
    try {
      const ts = '1720000000.000200'
      await d.onInboundOutcome(post(ts), ['int-bot-a'])
      const { scope } = await rowOf(d, 'bot-a', ts)
      const key = sessionKey('slack', 'C1', THREAD, 'bot-a', scope)
      let sessionId: string | undefined
      await settled(async () => (sessionId = await d.store.outwardSessionIdFor(key, 'bot-a')) !== undefined)
      const scopeOf = {
        transcriptChannel: transcriptChannelKey('C1', scope),
        coordinate: THREAD,
        sessionKey: key,
        agentId: 'bot-a'
      }
      const mine = async () =>
        (await d.store.dreamTranscriptText(scopeOf, 50)).find((r: any) => r.sender === 'U0PERSON')
      await settled(async () => (await mine())?.audience === 'members')
      vi.spyOn(d.connForIntegration('int-bot-a'), 'getChannelInfo').mockRejectedValue(new Error('platform unavailable'))
      const ref = (await mine()).ref
      expect(await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessionId!, ref })).toEqual({
        witness: false,
        refusal: 'audience-unconfirmed',
        sessionId,
        reference: ref,
        authorClass: 'person',
        audience: 'members'
      })
      // A webchat conversation has no share to ask a platform about, so the failed lookup never reaches it.
      expect(await d.conversationStandingNow('bot-a', { platform: 'webchat', channel: 'conv-1' })).toBe('internal')
    } finally {
      release()
      await daemon.stop()
    }
  })

  it('never holds a message back when the audience lookup fails, and leaves it unproven', async () => {
    const { daemon, d, release } = await boot(new Error('platform lookup failed'))
    try {
      const ts = '1720000000.000200'
      await d.onInboundOutcome(post(ts), ['int-bot-a'])
      const { scope, record } = await rowOf(d, 'bot-a', ts)
      expect(record).toBeDefined()
      const key = sessionKey('slack', 'C1', THREAD, 'bot-a', scope)
      let sessionId: string | undefined
      await settled(async () => (sessionId = await d.store.outwardSessionIdFor(key, 'bot-a')) !== undefined)
      const rows = await d.store.dreamTranscriptText(
        { transcriptChannel: transcriptChannelKey('C1', scope), coordinate: THREAD, sessionKey: key, agentId: 'bot-a' },
        50
      )
      const mine = rows.find((r: any) => r.sender === 'U0PERSON')
      expect(mine).toMatchObject({ authorClass: 'person' })
      expect(mine.audience).toBeUndefined()
      expect(await daemon.witnesses.verify({ agentId: 'bot-a', sessionId: sessionId!, ref: mine.ref })).toMatchObject({
        witness: false,
        refusal: 'audience'
      })
    } finally {
      release()
      await daemon.stop()
    }
  })
})
