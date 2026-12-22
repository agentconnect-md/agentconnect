// A guest or an outside person already in a place when the daemon connects (organization-handbook.md §5.1, §6.4): every case starts from the platform's own answers.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandbookAudience } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { HANDBOOK_TOPIC_WITHHELD } from '../src/handbook/reads.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { PlaceOutsiders } from '../src/handbook/outsiders.js'
import { confirmsInternalAudience, reportsOutsideMembers } from '../src/platforms/read-ports.js'
import { conversationTrustLevel } from '../src/router/routing-rule.js'
import { platformIds } from '../src/platforms/integration-config.js'
import { OUTSIDE_MEMBERS_MAX } from '../src/slack/connection.js'
import { sessionKey, transcriptChannelKey } from '../src/store/local-store.js'
import { FakeMattermostServer, fakeMmId } from './fakes/mattermost-server.js'
import { fakeSlackAppFactory, type FakeSlackIdentity } from './fakes/slack-app.js'

const AGENT = 'bot-a'
const INTEGRATION = 'int-bot-a'
const THREAD = '1720000000.000100'
const TEAM = 'T0EXAMPLE'

const roots: string[] = []
const daemons: Daemon[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scaffold(integration: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-guest-audience-'))
  roots.push(root)
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } },
      features: { handbook: true, handbookWrite: false }
    })
  )
  const dir = join(root, 'agents', AGENT)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
      integrations: [{ id: INTEGRATION, ...integration }],
      output: { mode: 'low' }
    })
  )
  return root
}

/** A runtime whose turn stays live until the test ends, so the message that started it can be judged. */
const liveHost = () => {
  let release: () => void = () => {}
  const turn = new Promise<void>((resolve) => (release = resolve))
  const hostFactory = () =>
    ({
      __started: true,
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'acp-1'),
      hasSession: () => true,
      prompt: vi.fn(async () => {
        await turn
        return 'end_turn'
      }),
      cancel: vi.fn(),
      stop: vi.fn()
    }) as any
  return { hostFactory, release }
}

const settled = async (check: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition never held')
}

const member = (id: string) => ({ id, team_id: TEAM })
const guest = (id: string) => ({ id, team_id: TEAM, is_restricted: true })
const PUBLIC = { C1: { id: 'C1', name: 'general', is_channel: true, is_private: false } }

/** One Slack agent in the public channel C1; `slack` is what Slack answers, as it stood before the daemon connected. */
async function slackDaemon(slack: FakeSlackIdentity) {
  const { hostFactory, release } = liveHost()
  const daemon = new Daemon({
    root: scaffold({
      platform: 'slack',
      core: { bindRules: [{ match: { kind: 'auto' }, channel: 'C1' }] },
      config: { botToken: 'xoxb-example', appToken: 'xapp-example' }
    }),
    hostFactory,
    slackAppFactory: fakeSlackAppFactory({ teamId: TEAM, channels: PUBLIC, ...slack })
  })
  daemons.push(daemon)
  await daemon.start()
  const d = daemon as any
  const conn = d.connForIntegration(INTEGRATION)
  const listings = vi.spyOn(conn.app.client.conversations, 'members')
  const lookups = vi.spyOn(conn.app.client.users, 'info')
  const scope = d.transportScopeForIntegrationIds([INTEGRATION])
  const post = (ts: string, sender: string) => ({
    msgId: `slack:C1:${ts}`,
    traceId: 't',
    source: 'user' as const,
    platform: 'slack' as const,
    channel: 'C1',
    thread: THREAD,
    sender: { id: sender, isBot: false, authoredBy: 'person' as const },
    text: 'releases go out on Tuesdays',
    mentionedBots: [] as string[],
    isDm: false
  })
  /** Deliver a message and answer the one row it left once its audience is stamped. */
  const deliver = async (ts: string, sender: string) => {
    await d.onInboundOutcome(post(ts, sender), [INTEGRATION])
    const scopeOf = {
      transcriptChannel: transcriptChannelKey('C1', scope),
      coordinate: THREAD,
      sessionKey: sessionKey('slack', 'C1', THREAD, AGENT, scope),
      agentId: AGENT
    }
    let row: any
    await settled(async () => {
      row = (await d.store.dreamTranscriptText(scopeOf, 50)).find((r: any) => r.sender === sender)
      return row?.audience !== undefined
    })
    let sessionId: string | undefined
    await settled(async () => (sessionId = await d.store.outwardSessionIdFor(scopeOf.sessionKey, AGENT)) !== undefined)
    return { row, citation: { agentId: AGENT, sessionId: sessionId as string, ref: row.ref as string } }
  }
  const place = () => d.memoryPlaceOf(AGENT, { platform: 'slack', channel: 'C1', transportScope: scope })
  const external = () => conversationTrustLevel(d.integrationConfigById(INTEGRATION), 'C1') === 'external'
  const ctx = { agentId: AGENT, platform: 'slack', channel: 'C1', thread: THREAD, transportScope: scope }
  return { daemon, d, conn, listings, lookups, deliver, place, external, ctx, release }
}

describe('the outside-members capability', () => {
  it('is declared by every platform that can confirm a members-only channel', () => {
    const confirming = platformIds().filter((platform) => confirmsInternalAudience(platform))
    expect(confirming.sort()).toEqual(['mattermost', 'msteams', 'slack'])
    for (const platform of confirming) expect(reportsOutsideMembers(platform)).toBe(true)
  })
})

describe('Slack: who is in a channel now', () => {
  it('records a member’s message as members-only and proves it a witness when Slack lists no guest', async () => {
    const { daemon, d, listings, lookups, deliver, place, external, ctx, release } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0PERSON', 'U0OTHER'] },
      users: { U0PERSON: member('U0PERSON'), U0OTHER: member('U0OTHER') }
    })
    try {
      const { row, citation } = await deliver('1720000000.000200', 'U0PERSON')
      expect(row).toMatchObject({ authorClass: 'person', audience: 'members' })
      expect(await daemon.witnesses.verify(citation)).toMatchObject({ witness: true, supports: 'witness' })
      expect(await daemon.turnStartWitness(ctx as any)).toMatchObject({ witness: true, supports: 'witness' })
      expect(await d.handbookAudienceAt(place())).toBe('members')
      expect(external()).toBe(false)
      // One listing for the place within the minute, and the members looked up; the bot itself is never asked about.
      expect(listings).toHaveBeenCalledTimes(1)
      expect(listings).toHaveBeenCalledWith({ channel: 'C1', limit: OUTSIDE_MEMBERS_MAX + 1 })
      expect([...new Set(lookups.mock.calls.map(([args]: any) => args.user))].sort()).toEqual(['U0OTHER', 'U0PERSON'])
    } finally {
      release()
    }
  })

  it('never calls a channel members-only when a guest was in it before the daemon connected', async () => {
    const { daemon, d, listings, deliver, place, external, ctx, release } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0PERSON', 'U0GUEST'] },
      users: { U0PERSON: member('U0PERSON'), U0GUEST: guest('U0GUEST') }
    })
    try {
      expect(external()).toBe(false)
      // The guest never joined while the daemon was connected: only the listing knows them.
      const { row, citation } = await deliver('1720000000.000200', 'U0PERSON')
      expect(row).toMatchObject({ authorClass: 'person', audience: 'external' })
      expect(external()).toBe(true)
      expect(await daemon.witnesses.verify(citation)).toMatchObject({ witness: false, audience: 'external' })
      expect(await daemon.turnStartWitness(ctx as any)).toMatchObject({ witness: false })
      expect(await d.handbookAudienceAt(place())).toBe('outsiders')
      expect(listings).toHaveBeenCalledTimes(1)
    } finally {
      release()
    }
  })

  it('refuses the guest’s own message as a witness and as a statement', async () => {
    const { daemon, deliver, ctx, release } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0PERSON', 'U0GUEST'] },
      users: { U0PERSON: member('U0PERSON'), U0GUEST: guest('U0GUEST') }
    })
    try {
      const { row, citation } = await deliver('1720000000.000200', 'U0GUEST')
      expect(row).toMatchObject({ authorClass: 'person', audience: 'external' })
      const verdict = await daemon.witnesses.verify(citation)
      expect(verdict).toMatchObject({ witness: false, audience: 'external' })
      expect(verdict.supports).toBeUndefined()
      // The statement path judges the message that started the turn by the same check.
      const started = await daemon.turnStartWitness(ctx as any)
      expect(started.supports).toBeUndefined()
      expect(started.audience).toBe('external')
    } finally {
      release()
    }
  })

  it('answers unknown, with one call, for a channel longer than the cap, and still refuses a guest author there', async () => {
    const crowd = Array.from({ length: OUTSIDE_MEMBERS_MAX + 5 }, (_, i) => `U0M${i}`)
    const { daemon, d, listings, lookups, deliver, place, external, release } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0GUEST', ...crowd] },
      users: { U0GUEST: guest('U0GUEST'), ...Object.fromEntries(crowd.map((id) => [id, member(id)])) }
    })
    try {
      // Slack answers at most the limit asked for, and a cursor for the rest.
      listings.mockImplementation(async () => ({
        members: ['U_FAKE_BOT', 'U0GUEST', ...crowd].slice(0, OUTSIDE_MEMBERS_MAX + 1),
        response_metadata: { next_cursor: 'more' }
      }))
      const { row, citation } = await deliver('1720000000.000200', 'U0GUEST')
      expect(row).toMatchObject({ authorClass: 'person', audience: 'unconfirmed' })
      expect(await d.handbookAudienceAt(place())).toBe('unknown')
      expect(listings).toHaveBeenCalledTimes(1)
      // No member of a roster that long is looked up: only the sender's own profile was read.
      const asked = () => [...new Set(lookups.mock.calls.map(([args]: any) => args.user))]
      expect(asked().filter((user) => user.startsWith('U0M'))).toEqual([])
      expect(external()).toBe(false)
      // The roster could not be read, so the author's own standing is what refuses them, and marks the place.
      expect(await daemon.witnesses.verify(citation)).toMatchObject({
        witness: false,
        refusal: 'author-outside',
        audience: 'external'
      })
      expect(asked()).toEqual(['U0GUEST'])
      expect(external()).toBe(true)
    } finally {
      release()
    }
  })

  it('answers unknown when Slack cannot say what a member is, and for a member of another workspace says outside', async () => {
    const { conn } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0PERSON', 'U0NOBODY'], C2: ['U0PERSON', 'U0VISITOR'], C3: ['U0PERSON', 'B0APP'] },
      users: {
        U0PERSON: member('U0PERSON'),
        U0VISITOR: { id: 'U0VISITOR', team_id: 'T0ELSEWHERE' },
        B0APP: { id: 'B0APP', team_id: TEAM, is_bot: true }
      }
    })
    await expect(conn.outsideMemberReason('C1')).rejects.toThrow()
    expect(await conn.outsideMemberReason('C2')).toBe('externalMember')
    // An app's account is neither a full member nor a guest, and holds nobody back.
    expect(await conn.outsideMemberReason('C3')).toBeNull()
    expect(await conn.outsidePersonReason('U0PERSON')).toBeNull()
    expect(await conn.outsidePersonReason('U0VISITOR')).toBe('externalMember')
    await expect(conn.outsidePersonReason('U0NOBODY')).rejects.toThrow()
  })

  it('counts a member of another workspace of the same Enterprise Grid organization as one of the organization', async () => {
    const grid = (id: string, team: string, enterprise: string) => ({
      id,
      team_id: team,
      enterprise_user: { enterprise_id: enterprise }
    })
    const { conn } = await slackDaemon({
      enterpriseId: 'E0EXAMPLE',
      members: { C1: ['U0PERSON', 'U0SIBLING'], C2: ['U0PERSON', 'U0ELSEWHERE'] },
      users: {
        U0PERSON: grid('U0PERSON', TEAM, 'E0EXAMPLE'),
        U0SIBLING: grid('U0SIBLING', 'T0SIBLING', 'E0EXAMPLE'),
        U0ELSEWHERE: grid('U0ELSEWHERE', 'T0ELSEWHERE', 'E0ELSEWHERE')
      }
    })
    expect(await conn.outsideMemberReason('C1')).toBeNull()
    expect(await conn.outsideMemberReason('C2')).toBe('externalMember')
  })

  it('does not ask again about a member it found to be a full member, while it lists the channel each time', async () => {
    const { conn, listings, lookups } = await slackDaemon({
      members: { C1: ['U_FAKE_BOT', 'U0PERSON', 'U0OTHER'] },
      users: { U0PERSON: member('U0PERSON'), U0OTHER: member('U0OTHER') }
    })
    expect(await conn.outsideMemberReason('C1')).toBeNull()
    expect(await conn.outsideMemberReason('C1')).toBeNull()
    expect(listings).toHaveBeenCalledTimes(2)
    expect(lookups).toHaveBeenCalledTimes(2)
  })
})

/** One Mattermost agent over the fake server; whatever the server holds was there before the daemon connected. */
async function mattermostDaemon(server: FakeMattermostServer) {
  const { hostFactory, release } = liveHost()
  const daemon = new Daemon({
    root: scaffold({
      platform: 'mattermost',
      core: { mode: 'direct', bindRules: [{ match: { kind: 'auto' } }], mutedChannels: [], gated: false },
      config: {
        serverUrl: server.serverUrl,
        botToken: server.botToken,
        botUserId: server.botUser.id,
        botUsername: server.botUser.username
      }
    }),
    hostFactory,
    mattermostTransport: { createSocket: server.createSocket, fetchImpl: server.fetchImpl, sendIntervalMs: 0 }
  })
  daemons.push(daemon)
  await daemon.start()
  const d = daemon as any
  await vi.waitFor(() => expect(d.mattermostConnByIntegration.get(INTEGRATION)?.connected).toBe(true))
  const conn = d.mattermostConnByIntegration.get(INTEGRATION)
  const statsReads = () => server.requests.filter((r) => r.path.endsWith('/stats')).length
  const scope = d.transportScopeForIntegrationIds([INTEGRATION])
  const place = (channel: string) => d.memoryPlaceOf(AGENT, { platform: 'mattermost', channel, transportScope: scope })
  const external = (channel: string) =>
    conversationTrustLevel(d.integrationConfigById(INTEGRATION), channel) === 'external'
  return { daemon, d, conn, statsReads, scope, place, external, release }
}

function mattermostServer() {
  const server = new FakeMattermostServer()
  const team = [...server.teams.keys()][0]!
  const alice = server.addUser({ id: fakeMmId('alice', 1), username: 'alice', is_bot: false, roles: 'system_user' })
  const visitor = server.addUser({
    id: fakeMmId('visitor', 1),
    username: 'visitor',
    is_bot: false,
    roles: 'system_guest'
  })
  const channel = (seed: string, members: string[]) =>
    server.addChannel({ id: fakeMmId(seed, 1), team_id: team, type: 'O', name: seed, display_name: seed }, [
      server.botUser.id,
      ...members
    ])
  return { server, alice, visitor, channel }
}

describe('Mattermost: who is in a channel now', () => {
  it('reads a channel’s guest count in one call, and says nothing where the server reports none', async () => {
    const { server, alice, visitor, channel } = mattermostServer()
    const open = channel('town', [alice.id])
    const visited = channel('visited', [alice.id, visitor.id])
    const { conn, statsReads } = await mattermostDaemon(server)
    expect(await conn.outsideMemberReason(open.id)).toBeNull()
    expect(await conn.outsideMemberReason(visited.id)).toBe('guestMember')
    expect(statsReads()).toBe(2)
    expect(await conn.outsidePersonReason(alice.id)).toBeNull()
    expect(await conn.outsidePersonReason(visitor.id)).toBe('guestMember')
    // A server that sends no guest count cannot vouch for the channel.
    server.reportsGuestCount = false
    await expect(conn.outsideMemberReason(open.id)).rejects.toThrow(/guest count/)
  })

  it('records a message as members-only only in a channel with no guest, and marks the one a guest was already in', async () => {
    const { server, alice, visitor, channel } = mattermostServer()
    const open = channel('town', [alice.id])
    const visited = channel('visited', [alice.id, visitor.id])
    const { daemon, d, statsReads, scope, place, external, release } = await mattermostDaemon(server)
    try {
      const delivered = async (channelId: string, author: string) => {
        const posted = server.addPost({
          channel_id: channelId,
          user_id: author,
          message: 'releases go out on Tuesdays'
        })
        server.lastSocket.emitPosted(posted, { mentions: [] })
        const scopeOf = {
          transcriptChannel: transcriptChannelKey(channelId, scope),
          coordinate: posted.id,
          sessionKey: sessionKey('mattermost', channelId, posted.id, AGENT, scope),
          agentId: AGENT
        }
        let row: any
        await settled(async () => {
          row = (await d.store.dreamTranscriptText(scopeOf, 50)).find((r: any) => r.sender === author)
          return row?.audience !== undefined
        })
        let sessionId: string | undefined
        await settled(
          async () => (sessionId = await d.store.outwardSessionIdFor(scopeOf.sessionKey, AGENT)) !== undefined
        )
        return { audience: row.audience, citation: { agentId: AGENT, sessionId: sessionId as string, ref: row.ref } }
      }
      const town = await delivered(open.id, alice.id)
      expect(town.audience).toBe('members')
      expect(await daemon.witnesses.verify(town.citation)).toMatchObject({ witness: true, supports: 'witness' })
      expect(await d.handbookAudienceAt(place(open.id))).toBe('members')
      expect(external(open.id)).toBe(false)

      // The guest joined before the daemon connected, so no join event ever named them.
      expect(external(visited.id)).toBe(false)
      const guests = await delivered(visited.id, visitor.id)
      expect(guests.audience).toBe('external')
      expect(external(visited.id)).toBe(true)
      const verdict = await daemon.witnesses.verify(guests.citation)
      expect(verdict).toMatchObject({ witness: false, audience: 'external' })
      expect(verdict.supports).toBeUndefined()
      expect(await d.handbookAudienceAt(place(visited.id))).toBe('outsiders')
      // One statistics read per channel within the minute, whatever asked.
      expect(statsReads()).toBe(2)
    } finally {
      release()
    }
  })

  it('reads a channel as unknown when the server cannot say who is in it', async () => {
    const { server, alice, channel } = mattermostServer()
    const open = channel('town', [alice.id])
    server.reportsGuestCount = false
    const { d, place, external } = await mattermostDaemon(server)
    expect(await d.handbookAudienceAt(place(open.id))).toBe('unknown')
    expect(external(open.id)).toBe(false)
  })
})

const MAP = '- refunds: When a refund needs approval (2 facts)'

/** A Control Plane that serves the Handbook: the map and a topic page for members, and what it withholds from anyone else. */
function serveHandbook(d: any) {
  const calls = {
    handbookMap: vi.fn(async (req: { audience: HandbookAudience }) =>
      req.audience === 'members'
        ? { withheld: false, text: MAP, shown: 1, total: 1 }
        : { withheld: true, text: '', shown: 0, total: 1 }
    ),
    handbookTopic: vi.fn(async (req: { audience: HandbookAudience }) =>
      req.audience === 'members' ? { status: 'not_found' } : { status: 'withheld' }
    ),
    knowledgeRecordRead: vi.fn(async () => ({ content: '' }))
  }
  const answers: Record<string | symbol, unknown> = { supportsServerFeature: () => true, ...calls }
  d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  return calls
}

/** What a 1:1 DM reads of the Handbook: the session-start map for a message its person typed, and a topic read from a session there. */
function directReads(d: any, platform: string, channel: string) {
  const start = (sender: string) =>
    d.sessions.deps.handbookStandingFor(
      AGENT,
      { platform, channel, thread: channel, isDm: true, source: 'user', sender: { id: sender, isBot: false } },
      INTEGRATION,
      undefined
    )
  const topic = () => {
    const session = { platform, channel, thread: channel, integrationId: INTEGRATION, isDm: true }
    const ctx = {
      agentId: AGENT,
      ...session,
      deliveryThread: channel,
      tools: d.sessionBridgeTools(d.agents.get(AGENT), session)
    } as SessionContext
    return executeTool(ctx, 'findKnowledge', { topic: 'refunds' }, { ...(d.mcp.deps as OpsDeps), canRun: () => true })
  }
  return { start, topic }
}

describe('a 1:1 DM reads the Handbook as its own person does', () => {
  it('on Slack: a guest gets no map and a withheld topic, a full member gets both, and a failed lookup reads unknown', async () => {
    const { d, lookups, external } = await slackDaemon({
      channels: {
        ...PUBLIC,
        D0GUEST: { id: 'D0GUEST', is_im: true, user: 'U0GUEST' },
        D0PERSON: { id: 'D0PERSON', is_im: true, user: 'U0PERSON' },
        D0NOBODY: { id: 'D0NOBODY', is_im: true, user: 'U0NOBODY' }
      },
      users: { U0PERSON: member('U0PERSON'), U0GUEST: guest('U0GUEST') }
    })
    const calls = serveHandbook(d)

    const visitor = directReads(d, 'slack', 'D0GUEST')
    expect(await visitor.start('U0GUEST')).toBeUndefined()
    expect(calls.handbookMap).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'outsiders' }, expect.any(Number))
    // No message is live in this read, so the DM's person is whom Slack says the DM is with.
    expect(await visitor.topic()).toEqual({ status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD })
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'outsiders', slug: 'refunds' })
    // A DM trusts its person: it is never marked as a place with outsiders.
    expect(conversationTrustLevel(d.integrationConfigById(INTEGRATION), 'D0GUEST')).toBe('internal')
    expect(external()).toBe(false)

    const colleague = directReads(d, 'slack', 'D0PERSON')
    expect((await colleague.start('U0PERSON'))?.map).toBe(MAP)
    await colleague.topic()
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'members', slug: 'refunds' })

    // Slack names nobody for this account, so nothing vouches for the reader.
    const stranger = directReads(d, 'slack', 'D0NOBODY')
    expect(await stranger.start('U0NOBODY')).toBeUndefined()
    expect(calls.handbookMap).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'unknown' }, expect.any(Number))
    lookups.mockRejectedValue(new Error('ratelimited'))
    expect(await stranger.topic()).toEqual({ status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD })
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'unknown', slug: 'refunds' })
  })

  it('on Mattermost: a guest gets no map and a withheld topic, a full member gets both, and a failed lookup reads unknown', async () => {
    const { server, alice, visitor } = mattermostServer()
    const dm = (seed: string, user: string) =>
      server.addChannel({ id: fakeMmId(seed, 1), type: 'D', name: `${user}__${server.botUser.id}` }, [
        server.botUser.id,
        user
      ])
    const withGuest = dm('dmguest', visitor.id)
    const withAlice = dm('dmalice', alice.id)
    const gone = fakeMmId('gone', 1)
    const withNobody = dm('dmgone', gone)
    const { d, external } = await mattermostDaemon(server)
    const calls = serveHandbook(d)

    const guestReads = directReads(d, 'mattermost', withGuest.id)
    expect(await guestReads.start(visitor.id)).toBeUndefined()
    expect(calls.handbookMap).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'outsiders' }, expect.any(Number))
    expect(await guestReads.topic()).toEqual({ status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD })
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'outsiders', slug: 'refunds' })
    expect(external(withGuest.id)).toBe(false)

    const aliceReads = directReads(d, 'mattermost', withAlice.id)
    expect((await aliceReads.start(alice.id))?.map).toBe(MAP)
    await aliceReads.topic()
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'members', slug: 'refunds' })

    // The server knows no such account, so the lookup fails and nothing vouches for the reader.
    const nobodyReads = directReads(d, 'mattermost', withNobody.id)
    expect(await nobodyReads.start(gone)).toBeUndefined()
    expect(calls.handbookMap).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'unknown' }, expect.any(Number))
    expect(await nobodyReads.topic()).toEqual({ status: 'withheld', message: HANDBOOK_TOPIC_WITHHELD })
    expect(calls.handbookTopic).toHaveBeenLastCalledWith({ agentId: AGENT, audience: 'unknown', slug: 'refunds' })
  })
})

describe('one lookup per place per minute', () => {
  const deps = (answer: () => Promise<'guestMember' | null>) => {
    const found: string[] = []
    let now = 1_000_000
    let asked = 0
    const outsiders = new PlaceOutsiders({
      place: () => async () => {
        asked += 1
        return await answer()
      },
      person: () => async () => await answer(),
      found: (_integrationId, channel, reason) => found.push(`${channel}:${reason}`),
      now: () => now
    })
    return { outsiders, found, asked: () => asked, advance: (ms: number) => (now += ms) }
  }

  it('asks once for every reader within the minute, again after it, and keeps a failure as unknown meanwhile', async () => {
    const { outsiders, asked, advance } = deps(async () => null)
    expect(await Promise.all([outsiders.place('i', 'C1'), outsiders.place('i', 'C1')])).toEqual(['none', 'none'])
    expect(asked()).toBe(1)
    advance(60_000)
    expect(await outsiders.place('i', 'C1')).toBe('none')
    expect(asked()).toBe(2)

    const failing = deps(async () => {
      throw new Error('platform lookup failed')
    })
    expect(await failing.outsiders.place('i', 'C1')).toBe('unknown')
    expect(await failing.outsiders.place('i', 'C1')).toBe('unknown')
    expect(failing.asked()).toBe(1)
    expect(failing.found).toEqual([])
  })

  it('marks a place a guest is found in, but never a 1:1 DM for its person, and stops waiting without stopping the lookup', async () => {
    const { outsiders, found } = deps(async () => 'guestMember')
    expect(await outsiders.person('i', 'U0GUEST', { channel: 'D1', direct: true })).toBe('outside')
    expect(found).toEqual([])
    expect(await outsiders.place('i', 'C1')).toBe('present')
    expect(await outsiders.person('i', 'U0GUEST', { channel: 'G1', direct: false })).toBe('outside')
    expect(found).toEqual(['C1:guestMember', 'G1:guestMember'])

    let answer: (reason: 'guestMember') => void = () => {}
    const slow = deps(async () => await new Promise<'guestMember'>((resolve) => (answer = resolve)))
    expect(await slow.outsiders.place('i', 'C1', 10)).toBe('unknown')
    answer('guestMember')
    await settled(() => slow.found.length === 1)
    expect(await slow.outsiders.place('i', 'C1', 10)).toBe('present')
    expect(slow.asked()).toBe(1)
  })

  it('answers unknown where no live connection offers the lookup', async () => {
    const outsiders = new PlaceOutsiders({
      place: () => undefined,
      person: () => undefined,
      found: () => {},
      now: () => 0
    })
    expect(await outsiders.place('i', 'C1')).toBe('unknown')
    expect(await outsiders.person('i', 'U0PERSON', { channel: 'C1', direct: false })).toBe('unknown')
  })
})
