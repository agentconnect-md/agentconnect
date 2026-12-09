/**
 * Session views — DB-backed metadata list + daemon-local transcript pulls.
 *
 * - `GET /sessions` reads CP-stored metadata synced from daemon `event/session`
 *   snapshots; transcript bodies remain daemon-local.
 * - `GET /sessions/:id/messages` authorizes the Session audience independently
 *   from owning-Agent Team visibility, then proxies one history page; 404 for
 *   an unknown/hidden Session, 503 unplaced/offline.
 *
 * Driven with `app.inject`, a spy `ControlSender`, and a liveness override that
 * marks the seeded daemon connected.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedDaemon, seedAgent } from '../fixtures/seed.js'
import { joinPool } from '../fakes/member-set.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { ControlSender, NoConnection } from '../../src/orchestrator/outbound.js'
import { ConnectionClosed } from '../../src/ws/registry.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import type { DaemonLiveness } from '../../src/ports.js'
import {
  TRANSCRIPT_IMAGE_MAX_COUNT,
  type SessionListReq,
  type SessionListPage,
  type SessionHistoryReq,
  type SessionHistoryPage
} from '@agentconnect.md/protocol'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_EMAIL, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

// Console routes are org-scoped: /orgs/:orgId/… (devAuth = seeded owner of the default org).
const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

let running: HttpApp | undefined

afterEach(async () => {
  await running?.close()
  running = undefined
})

const DAEMON = 'd0d0d0d0-dddd-4ddd-8ddd-dddddddddddd'
const OTHER_DAEMON = 'e0e0e0e0-eeee-4eee-8eee-eeeeeeeeeeee'
const POOL_MEMBER = 'b0b0b0b0-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_POOL_MEMBER = 'c0c0c0c0-cccc-4ccc-8ccc-cccccccccccc'
const AGENT = 'a0a0a0a0-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SESSION = '50505050-5555-4555-8555-555555555555'

/** Marks DAEMON connected so history pulls can reach it. */
const LIVE: DaemonLiveness = {
  get: (id) => (id === DAEMON ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined)
}

/** Both pool members connected — a store's readers are tried in order. */
const POOL_LIVE: DaemonLiveness = {
  get: (id) =>
    id === POOL_MEMBER || id === OTHER_POOL_MEMBER ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined
}

/** A ControlSender spy answering sessionList + sessionHistory with canned data. Daemons in
 *  `unreachable` record the call and then throw `NoConnection`, as an absent socket would. */
class SpyControl {
  listCalls: Array<{ daemonId: string; req: SessionListReq }> = []
  histCalls: Array<{ daemonId: string; orgId: string; req: SessionHistoryReq }> = []
  constructor(
    private readonly list: SessionListPage,
    private readonly hist: SessionHistoryPage,
    private readonly unreachable: readonly string[] = []
  ) {}
  async sessionList(daemonId: string, req: SessionListReq): Promise<SessionListPage> {
    this.listCalls.push({ daemonId, req })
    return this.list
  }
  async sessionHistory(daemonId: string, orgId: string, req: SessionHistoryReq): Promise<SessionHistoryPage> {
    this.histCalls.push({ daemonId, orgId, req })
    if (this.unreachable.includes(daemonId)) throw new NoConnection(daemonId)
    return this.hist
  }
}

const emptyHist: SessionHistoryPage = { sessionId: SESSION, messages: [] }

async function seedSession(agentId = AGENT, daemonId?: string, contentSetId?: string): Promise<void> {
  await prisma.sessionMeta.create({
    data: {
      id: SESSION,
      agentId,
      ...(daemonId ? { daemonId } : {}),
      ...(contentSetId ? { contentSetId } : {}),
      orgId: DEFAULT_ORG_ID,
      platform: 'slack',
      channel: '#deploys',
      phase: 'start',
      lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
    }
  })
}

describe('GET /sessions (metadata list from CP DB)', () => {
  it('lists CP-stored session metadata and maps the row shape', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await prisma.sessionMeta.create({
      data: {
        id: SESSION,
        agentId: AGENT,
        orgId: DEFAULT_ORG_ID,
        platform: 'slack',
        channel: '#deploys',
        thread: 'T1',
        phase: 'end',
        title: 'Roll out api@1.4.2',
        status: 'idle',
        lastActivityAt: new Date('2026-07-05T10:51:00.000Z'),
        triggeredBy: 'U-DANA',
        channelName: 'deploys',
        triggeredByName: 'Dana Reyes',
        threadUrl: 'https://slack.example/archives/C1/p1'
      }
    })
    await prisma.sessionUsage.create({
      data: {
        agentId: AGENT,
        sessionId: SESSION,
        platform: 'slack',
        channel: '#deploys',
        lastActivityAt: new Date('2026-07-05T10:51:00.000Z'),
        totalTokens: 4820,
        inputTokens: 3600,
        outputTokens: 1220
      }
    })
    running = buildHttpApp(prisma)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat` })
    expect(res.statusCode).toBe(200)
    const body = res.json() as {
      sessions: Array<{
        sessionId: string
        sessionKey: { platform: string; channel: string; thread?: string }
        title: string | null
        status: string | null
        lastActivityAt: string
        usage: { totalTokens?: number; inputTokens?: number } | null
        triggeredBy: string | null
        channelName: string | null
        triggeredByName: string | null
        threadUrl: string | null
      }>
      nextCursor: string | null
    }
    expect(body.sessions).toHaveLength(1)
    expect(body.nextCursor).toBeNull()
    expect(body.sessions[0]!.sessionId).toBe(SESSION)
    expect(body.sessions[0]!.sessionKey.channel).toBe('#deploys')
    expect(body.sessions[0]!.sessionKey.thread).toBe('T1')
    expect(body.sessions[0]!.title).toBe('Roll out api@1.4.2')
    expect(body.sessions[0]!.status).toBe('idle')
    expect(body.sessions[0]!.lastActivityAt).toBe('2026-07-05T10:51:00.000Z')
    expect(body.sessions[0]!.usage?.totalTokens).toBe(4820)
    expect(body.sessions[0]!.usage?.inputTokens).toBe(3600)
    expect(body.sessions[0]!.triggeredBy).toBe('U-DANA')
    expect(body.sessions[0]!.channelName).toBe('deploys')
    expect(body.sessions[0]!.triggeredByName).toBe('Dana Reyes')
    expect(body.sessions[0]!.threadUrl).toBe('https://slack.example/archives/C1/p1')
  })

  it('returns DB sessions even when the owning daemon is offline', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await prisma.sessionMeta.create({
      data: {
        id: SESSION,
        agentId: AGENT,
        orgId: DEFAULT_ORG_ID,
        platform: 'slack',
        channel: '#deploys',
        phase: 'start',
        title: 'offline-visible',
        lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
      }
    })
    running = buildHttpApp(prisma) // default liveness: nothing connected
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat` })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { sessions: Array<{ sessionId: string }> }).sessions.map((s) => s.sessionId)).toEqual([
      SESSION
    ])
  })

  it('sorts DB metadata by last activity descending', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const older = randomUUID()
    const newer = randomUUID()
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: older,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:08:00.000Z')
        },
        {
          id: newer,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T10:51:00.000Z')
        }
      ]
    })
    running = buildHttpApp(prisma)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat` })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { sessions: Array<{ sessionId: string }> }
    expect(body.sessions.map((s) => s.sessionId)).toEqual([newer, older])
  })

  it('paginates DB metadata with a stable cursor', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const oldest = 'cursor-oldest'
    const tieA = 'cursor-tie-a'
    const tieM = 'cursor-tie-m'
    const tieZ = 'cursor-tie-z'
    const tiedActivity = new Date('2026-07-05T10:10:00.000Z')
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: oldest,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:08:00.000Z')
        },
        {
          id: tieA,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: tiedActivity,
          startedAt: tiedActivity
        },
        {
          id: tieM,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: tiedActivity,
          startedAt: tiedActivity
        },
        {
          id: tieZ,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: tiedActivity,
          startedAt: tiedActivity
        }
      ]
    })
    running = buildHttpApp(prisma)

    const first = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&limit=2` })
    expect(first.statusCode).toBe(200)
    const firstBody = first.json() as { sessions: Array<{ sessionId: string }>; nextCursor: string | null }
    expect(firstBody.sessions.map((s) => s.sessionId)).toEqual([tieZ, tieM])
    expect(firstBody.nextCursor).toEqual(expect.any(String))

    const second = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions?view=flat&limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`
    })
    expect(second.statusCode).toBe(200)
    const secondBody = second.json() as {
      sessions: Array<{ sessionId: string }>
      total: number | null
      nextCursor: string | null
    }
    expect(secondBody.sessions.map((s) => s.sessionId)).toEqual([tieA, oldest])
    expect(secondBody.total).toBeNull()
    expect(secondBody.nextCursor).toBeNull()
  })

  it('filters before pagination and returns independent facets from every visible session', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const older = randomUUID()
    const newer = randomUUID()
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: older,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: 'C-OLDER',
          channelName: 'older',
          triggeredBy: 'U-OLDER',
          triggeredByName: 'Older User',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
        },
        {
          id: newer,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: 'C-NEWER',
          channelName: 'newer',
          triggeredBy: 'U-NEWER',
          triggeredByName: 'Newer User',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T09:00:00.000Z')
        }
      ]
    })
    running = buildHttpApp(prisma)

    const first = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&limit=1` })
    expect(first.statusCode).toBe(200)
    const firstBody = first.json() as {
      sessions: Array<{ sessionId: string }>
      total: number
    }
    expect(firstBody.sessions.map((session) => session.sessionId)).toEqual([newer])
    expect(firstBody.total).toBe(2)

    const facets = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/facets` })
    expect(facets.statusCode).toBe(200)
    const facetsBody = facets.json() as {
      channels: Array<{ value: string }>
      triggers: Array<{ value: string }>
    }
    expect(facetsBody.channels.map((channel) => channel.value)).toEqual(['C-NEWER', 'C-OLDER'])
    expect(facetsBody.triggers.map((trigger) => trigger.value)).toEqual(['U-NEWER', 'U-OLDER'])

    const filtered = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions?view=flat&limit=1&channel=C-OLDER&triggeredBy=U-OLDER`
    })
    expect(filtered.statusCode).toBe(200)
    const filteredBody = filtered.json() as {
      sessions: Array<{ sessionId: string }>
      total: number
      nextCursor: string | null
    }
    expect(filteredBody.sessions.map((session) => session.sessionId)).toEqual([older])
    expect(filteredBody.total).toBe(1)
    expect(filteredBody.nextCursor).toBeNull()
  })

  it("filters a member's sessions under both their user id and their email", async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const byId = randomUUID()
    const byEmail = randomUUID()
    const other = randomUUID()
    const row = (id: string, triggeredBy: string, at: string) => ({
      id,
      agentId: AGENT,
      orgId: DEFAULT_ORG_ID,
      platform: 'webchat',
      channel: id,
      triggeredBy,
      phase: 'start' as const,
      lastActivityAt: new Date(at)
    })
    await prisma.sessionMeta.createMany({
      data: [
        row(byId, DEFAULT_OWNER_ID, '2026-07-05T09:00:00.000Z'),
        row(byEmail, DEFAULT_OWNER_EMAIL, '2026-07-05T08:00:00.000Z'),
        row(other, 'someone@example.test', '2026-07-05T07:00:00.000Z')
      ]
    })
    running = buildHttpApp(prisma)

    for (const value of [DEFAULT_OWNER_ID, DEFAULT_OWNER_EMAIL]) {
      const res = await running.app.inject({
        method: 'GET',
        url: `${ORG}/sessions?view=flat&triggeredBy=${encodeURIComponent(value)}`
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { sessions: Array<{ sessionId: string }> }
      expect(body.sessions.map((session) => session.sessionId)).toEqual([byId, byEmail])
    }
  })

  it('lists the caller’s own sessions and those shared with them for mine, and no one else’s', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    const started = randomUUID()
    const shared = randomUUID()
    const others = randomUUID()
    const row = (
      id: string,
      triggeredBy: string,
      at: string,
      extra: { visibility?: 'private'; ownerIdentity?: string; sharedWith?: string[] } = {}
    ) => ({
      id,
      agentId: AGENT,
      orgId: DEFAULT_ORG_ID,
      platform: 'webchat',
      channel: id,
      triggeredBy,
      phase: 'start' as const,
      lastActivityAt: new Date(at),
      ...extra
    })
    await prisma.sessionMeta.createMany({
      data: [
        row(started, DEFAULT_OWNER_ID, '2026-07-05T09:00:00.000Z'),
        row(shared, 'colleague@example.test', '2026-07-05T08:00:00.000Z', {
          visibility: 'private',
          ownerIdentity: 'colleague@example.test',
          sharedWith: [DEFAULT_OWNER_ID]
        }),
        row(others, 'colleague@example.test', '2026-07-05T07:00:00.000Z')
      ]
    })
    running = buildHttpApp(prisma)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&platform=webchat&mine=true` })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { sessions: Array<{ sessionId: string }>; total: number }
    expect(body.sessions.map((session) => session.sessionId)).toEqual([started, shared])
    expect(body.total).toBe(2)

    // The home reads the grouped list.
    const grouped = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?platform=webchat&mine=true` })
    expect(grouped.statusCode).toBe(200)
    const conversations = (grouped.json() as { conversations: Array<{ sessions: Array<{ sessionId: string }> }> })
      .conversations
    expect(conversations.flatMap((c) => c.sessions.map((session) => session.sessionId))).toEqual([started, shared])
  })

  it('cascades each facet through the other active filters while keeping its own alternatives', async () => {
    const secondAgent = 'b0b0b0b0-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await seedAgent(prisma, secondAgent, { daemonId: DAEMON })
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: randomUUID(),
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: 'C-A-SLACK',
          triggeredBy: 'U-A-SLACK',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T10:00:00.000Z')
        },
        {
          id: randomUUID(),
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'discord',
          channel: 'C-A-DISCORD',
          triggeredBy: 'U-A-DISCORD',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T09:00:00.000Z')
        },
        {
          id: randomUUID(),
          agentId: secondAgent,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: 'C-B-SLACK',
          triggeredBy: 'U-B-SLACK',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
        }
      ]
    })
    running = buildHttpApp(prisma)

    type Facets = {
      agents: string[]
      integrations: string[]
      channels: Array<{ value: string }>
      triggers: Array<{ value: string }>
    }
    const facetsFor = async (query: string): Promise<Facets> => {
      const response = await running!.app.inject({ method: 'GET', url: `${ORG}/sessions/facets?${query}` })
      expect(response.statusCode).toBe(200)
      return response.json() as Facets
    }

    const byAgentAndIntegration = await facetsFor(`agentId=${AGENT}&integration=slack`)
    expect(byAgentAndIntegration.agents).toEqual(expect.arrayContaining([AGENT, secondAgent]))
    expect(byAgentAndIntegration.integrations).toEqual(expect.arrayContaining(['slack', 'discord']))
    expect(byAgentAndIntegration.channels.map((channel) => channel.value)).toEqual(['C-A-SLACK'])
    expect(byAgentAndIntegration.triggers.map((trigger) => trigger.value)).toEqual(['U-A-SLACK'])

    const byAgentAndChannel = await facetsFor(`agentId=${AGENT}&channel=C-A-SLACK`)
    expect(byAgentAndChannel.agents).toEqual([AGENT])
    expect(byAgentAndChannel.integrations).toEqual(['slack'])
    expect(byAgentAndChannel.channels.map((channel) => channel.value)).toEqual(['C-A-SLACK', 'C-A-DISCORD'])
    expect(byAgentAndChannel.triggers.map((trigger) => trigger.value)).toEqual(['U-A-SLACK'])

    const byAgentAndTrigger = await facetsFor(`agentId=${AGENT}&triggeredBy=U-A-SLACK`)
    expect(byAgentAndTrigger.agents).toEqual([AGENT])
    expect(byAgentAndTrigger.integrations).toEqual(['slack'])
    expect(byAgentAndTrigger.channels.map((channel) => channel.value)).toEqual(['C-A-SLACK'])
    expect(byAgentAndTrigger.triggers.map((trigger) => trigger.value)).toEqual(['U-A-SLACK', 'U-A-DISCORD'])
  })

  it('groups same-repository GitHub triggers and filters sessions from every matching hook', async () => {
    const secondAgent = 'b0b0b0b0-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const firstHook = randomUUID()
    const secondHook = randomUUID()
    const otherHook = randomUUID()
    const firstSession = randomUUID()
    const secondSession = randomUUID()
    const otherSession = randomUUID()
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await seedAgent(prisma, secondAgent, { daemonId: DAEMON })
    await prisma.hookDef.createMany({
      data: [
        {
          id: firstHook,
          orgId: DEFAULT_ORG_ID,
          agentId: AGENT,
          kind: 'github',
          name: 'acme/infra',
          sessionMode: 'perThread',
          repoId: 123n,
          repoFullName: 'acme/infra'
        },
        {
          id: secondHook,
          orgId: DEFAULT_ORG_ID,
          agentId: secondAgent,
          kind: 'github',
          name: 'acme/infra',
          sessionMode: 'perThread',
          repoId: 123n,
          repoFullName: 'acme/infra'
        },
        {
          id: otherHook,
          orgId: DEFAULT_ORG_ID,
          agentId: AGENT,
          kind: 'github',
          name: 'acme/other',
          sessionMode: 'perThread',
          repoId: 456n,
          repoFullName: 'acme/other'
        }
      ]
    })
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: firstSession,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: 'C-FIRST',
          triggeredBy: `hook:${firstHook}`,
          triggeredByName: 'acme/infra',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
        },
        {
          id: secondSession,
          agentId: secondAgent,
          orgId: DEFAULT_ORG_ID,
          platform: 'hook',
          channel: secondHook,
          triggeredBy: `hook:${secondHook}`,
          triggeredByName: 'acme/infra',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T09:00:00.000Z')
        },
        {
          id: otherSession,
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'hook',
          channel: otherHook,
          triggeredBy: `hook:${otherHook}`,
          triggeredByName: 'acme/other',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T10:00:00.000Z')
        }
      ]
    })
    running = buildHttpApp(prisma)

    const facets = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/facets` })
    expect(facets.statusCode, facets.body).toBe(200)
    const repoFacets = (
      facets.json() as {
        triggers: Array<{ name: string | null; hookKind: string | null; githubRepoId: string | null }>
      }
    ).triggers.filter((trigger) => trigger.githubRepoId === '123')
    expect(repoFacets).toHaveLength(2)
    expect(repoFacets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'acme/infra',
          hookKind: 'github',
          githubRepoId: '123'
        })
      ])
    )

    const filtered = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&githubRepoId=123` })
    expect(filtered.statusCode).toBe(200)
    const filteredBody = filtered.json() as { sessions: Array<{ sessionId: string }>; total: number }
    expect(filteredBody.sessions.map((session) => session.sessionId)).toEqual([secondSession, firstSession])
    expect(filteredBody.total).toBe(2)
  })

  it("finds an installation-wide row's sessions under the repository they ran on", async () => {
    const repoHook = randomUUID()
    const installationHook = randomUUID()
    const repoSession = randomUUID()
    const installationSession = randomUUID()
    const elsewhereSession = randomUUID()
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await prisma.hookDef.createMany({
      data: [
        {
          id: repoHook,
          orgId: DEFAULT_ORG_ID,
          agentId: AGENT,
          kind: 'github',
          name: 'acme/infra',
          sessionMode: 'perThread',
          repoId: 123n,
          repoFullName: 'acme/infra'
        },
        {
          id: installationHook,
          orgId: DEFAULT_ORG_ID,
          agentId: AGENT,
          kind: 'github',
          name: 'acme/*',
          sessionMode: 'perThread',
          installationId: 777n,
          installationAccount: 'acme'
        }
      ]
    })
    const session = (id: string, hookId: string, channel: string, at: string) => ({
      id,
      agentId: AGENT,
      orgId: DEFAULT_ORG_ID,
      platform: 'hook',
      channel,
      triggeredBy: `hook:${hookId}`,
      phase: 'start' as const,
      lastActivityAt: new Date(at)
    })
    await prisma.sessionMeta.createMany({
      data: [
        session(repoSession, repoHook, 'github:123', '2026-07-05T08:00:00.000Z'),
        session(installationSession, installationHook, 'github:123', '2026-07-05T09:00:00.000Z'),
        session(elsewhereSession, installationHook, 'github:456', '2026-07-05T10:00:00.000Z')
      ]
    })
    running = buildHttpApp(prisma)

    const filtered = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&githubRepoId=123` })
    expect(filtered.statusCode).toBe(200)
    const body = filtered.json() as { sessions: Array<{ sessionId: string }>; total: number }
    expect(body.sessions.map((row) => row.sessionId)).toEqual([installationSession, repoSession])
    expect(body.total).toBe(2)

    // The installation's own trigger still narrows to every repository it ran on.
    const byTrigger = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions?view=flat&triggeredBy=${encodeURIComponent(`hook:${installationHook}`)}`
    })
    expect((byTrigger.json() as { total: number }).total).toBe(2)
  })

  it('filters the metadata set by channel', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await prisma.sessionMeta.createMany({
      data: [
        {
          id: randomUUID(),
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#deploys',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T08:00:00.000Z')
        },
        {
          id: randomUUID(),
          agentId: AGENT,
          orgId: DEFAULT_ORG_ID,
          platform: 'slack',
          channel: '#ops',
          phase: 'start',
          lastActivityAt: new Date('2026-07-05T09:00:00.000Z')
        }
      ]
    })
    running = buildHttpApp(prisma)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&channel=%23ops` })
    const body = res.json() as { sessions: Array<{ sessionKey: { channel: string } }> }
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0]!.sessionKey.channel).toBe('#ops')
  })

  it('400s on an invalid pagination cursor', async () => {
    running = buildHttpApp(prisma)
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat&cursor=not-a-cursor` })
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /sessions/:id/messages (history pull via the session daemon)', () => {
  it('proxies a visible Session even when its owning Agent is hidden', async () => {
    await seedDaemon(prisma, DAEMON)
    const users = new PgUserRepo(prisma)
    const selectedEmail = `history-selected-${randomUUID()}@acme.dev`
    const { userId: selectedViewer } = await users.provisionOidcUser({
      oidcSubject: `history-selected-${randomUUID()}`,
      email: selectedEmail,
      emailVerified: true
    })
    await users.addMemberByEmail(DEFAULT_ORG_ID, selectedEmail, 'collaborator')
    // The caller: a collaborator outside the audience (the seeded default principal is an
    // organization owner, to whom the owner exception would show the Agent).
    const outsiderEmail = `history-outsider-${randomUUID()}@acme.dev`
    const { userId: outsider } = await users.provisionOidcUser({
      oidcSubject: `history-outsider-${randomUUID()}`,
      email: outsiderEmail,
      emailVerified: true
    })
    await users.addMemberByEmail(DEFAULT_ORG_ID, outsiderEmail, 'collaborator')
    await seedAgent(prisma, AGENT, {
      daemonId: DAEMON,
      visibility: 'restricted',
      sharedWith: [selectedViewer]
    })
    await seedSession(AGENT, DAEMON)
    const spy = new SpyControl(
      { sessions: [] },
      {
        sessionId: SESSION,
        messages: [
          {
            seq: 1,
            sender: '@dana',
            trustedAgentBot: true,
            ts: '1718000000.000100',
            kind: 'text',
            text: 'ship it',
            attachments: [
              { name: 'screen.webp', mimeType: 'image/webp', data: 'aW1hZ2U=' },
              { name: 'second.png', mimeType: 'image/png', data: 'aW1hZ2U=' }
            ]
          }
        ],
        nextCursor: 'c-50',
        liveCursor: '77',
        liveMore: true
      }
    )
    running = buildHttpApp(prisma, { DEFAULT_OWNER_ID: outsider }, LIVE, spy as unknown as ControlSender)

    // Agent Team visibility still protects Agent configuration/workspace routes.
    expect((await running.app.inject({ method: 'GET', url: `${ORG}/agents/${AGENT}` })).statusCode).toBe(404)

    const res = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${SESSION}/messages?cursor=c-100&limit=25`
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as {
      messages: Array<{ text: string; trustedAgentBot?: boolean; attachments?: Array<{ name: string }> }>
      nextCursor: string | null
      liveCursor: string | null
      liveMore: boolean
    }
    expect(body.messages[0]!.text).toBe('ship it')
    expect(body.messages[0]!.trustedAgentBot).toBe(true)
    // Several images on one row survive the response schema, which the request told the daemon it admits.
    expect(body.messages[0]!.attachments?.map((image) => image.name)).toEqual(['screen.webp', 'second.png'])
    expect(body.nextCursor).toBe('c-50')
    expect(body.liveCursor).toBe('77')
    expect(body.liveMore).toBe(true)
    expect(spy.histCalls[0]!.daemonId).toBe(DAEMON)
    expect(spy.histCalls[0]!.req).toEqual({
      agentId: AGENT,
      sessionId: SESSION,
      cursor: 'c-100',
      limit: 25,
      imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT
    })

    const tail = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${SESSION}/messages?after=77&limit=200`
    })
    expect(tail.statusCode).toBe(200)
    expect(spy.histCalls[1]!.req).toEqual({
      agentId: AGENT,
      sessionId: SESSION,
      after: '77',
      limit: 200,
      imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT
    })

    const conflicting = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${SESSION}/messages?cursor=older&after=77`
    })
    expect(conflicting.statusCode).toBe(400)
  })

  it('404s for an unknown session', async () => {
    running = buildHttpApp(prisma)
    const res = await running.app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${SESSION}/messages`
    })
    expect(res.statusCode).toBe(404)
  })

  it('reads from the recorded daemon after the agent moves elsewhere', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedDaemon(prisma, OTHER_DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: OTHER_DAEMON })
    await seedSession(AGENT, DAEMON)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    running = buildHttpApp(prisma, undefined, LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls).toEqual([
      {
        daemonId: DAEMON,
        orgId: DEFAULT_ORG_ID,
        req: { agentId: AGENT, sessionId: SESSION, limit: 50, imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT }
      }
    ])
  })

  it('503s when legacy session metadata has no recorded daemon', async () => {
    await seedAgent(prisma, AGENT)
    await seedSession()
    running = buildHttpApp(prisma)
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toMatchObject({ message: 'session has no recorded daemon' })
  })

  it('503s when the owning daemon is offline (NoConnection → 503)', async () => {
    await seedDaemon(prisma, DAEMON)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })
    await seedSession(AGENT, DAEMON)
    const offline = new ControlSender(
      { get: () => undefined } as unknown as ConstructorParameters<typeof ControlSender>[0],
      { currentLaunch: async () => undefined } as unknown as ConstructorParameters<typeof ControlSender>[1]
    )
    running = buildHttpApp(prisma, undefined, undefined, offline)
    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })
    expect(res.statusCode).toBe(503)
  })

  // A pool member is bound to its Pod UID and reaped 15 min after it goes silent, which SetNulls
  // `daemonId` on every session it recorded. The rows survive it — they were written to the store
  // its peers share — so a live peer still serves them. The agent holds no duty anywhere here:
  // readability is a property of the store, not of who serves the agent.
  it('reads a retired pool recorder‘s session from a peer on its store', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.create({ data: { id: POOL_MEMBER, orgId: null, status: 'ready', maxAgents: 4 } })
    const setId = await joinPool(prisma, POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    running = buildHttpApp(prisma, undefined, POOL_LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    // Explicit org: a peer that never served this agent resolves none from its id, and would
    // answer SCOPE_DENIED before the frame left the CP.
    expect(spy.histCalls).toEqual([
      {
        daemonId: POOL_MEMBER,
        orgId: DEFAULT_ORG_ID,
        req: { agentId: AGENT, sessionId: SESSION, limit: 50, imagesPerMessage: TRANSCRIPT_IMAGE_MAX_COUNT }
      }
    ])
  })

  it('prefers the recording member over its peers while it is still connected', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.createMany({
      data: [POOL_MEMBER, OTHER_POOL_MEMBER].map((id) => ({ id, orgId: null, status: 'ready' as const, maxAgents: 4 }))
    })
    const setId = await joinPool(prisma, POOL_MEMBER, OTHER_POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, OTHER_POOL_MEMBER, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    running = buildHttpApp(prisma, undefined, POOL_LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([OTHER_POOL_MEMBER])
  })

  it('tries every peer on the store, not just the first', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.createMany({
      data: [POOL_MEMBER, OTHER_POOL_MEMBER].map((id) => ({ id, orgId: null, status: 'ready' as const, maxAgents: 4 }))
    })
    const setId = await joinPool(prisma, POOL_MEMBER, OTHER_POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist, [POOL_MEMBER])
    running = buildHttpApp(prisma, undefined, POOL_LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([POOL_MEMBER, OTHER_POOL_MEMBER])
  })

  // Ordinary during a rollout: the socket is in the registry at send time and dies before the
  // reply. That is unavailability, not a failed read — keep going.
  it('falls through a peer whose socket dies mid-request', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.createMany({
      data: [POOL_MEMBER, OTHER_POOL_MEMBER].map((id) => ({ id, orgId: null, status: 'ready' as const, maxAgents: 4 }))
    })
    const setId = await joinPool(prisma, POOL_MEMBER, OTHER_POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    const firstDiesInFlight = {
      ...spy,
      sessionHistory: async (daemonId: string, orgId: string, req: SessionHistoryReq) => {
        if (daemonId === POOL_MEMBER) throw new ConnectionClosed()
        return spy.sessionHistory(daemonId, orgId, req)
      }
    }
    running = buildHttpApp(prisma, undefined, POOL_LIVE, firstDiesInFlight as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([OTHER_POOL_MEMBER])
  })

  // A rollout spans two images, so one member can answer an error for rows every member holds.
  // A member that FAILED a read is no more authoritative about its peers' rows than one whose
  // socket died, so an error moves to the next holder too.
  it('falls through a peer that answers an error, not only an unreachable one', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.createMany({
      data: [POOL_MEMBER, OTHER_POOL_MEMBER].map((id) => ({ id, orgId: null, status: 'ready' as const, maxAgents: 4 }))
    })
    const setId = await joinPool(prisma, POOL_MEMBER, OTHER_POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    const firstRefuses = {
      ...spy,
      sessionHistory: async (daemonId: string, orgId: string, req: SessionHistoryReq) => {
        if (daemonId === POOL_MEMBER) throw new Error('cannot resolve the transcript organization')
        return spy.sessionHistory(daemonId, orgId, req)
      }
    }
    running = buildHttpApp(prisma, undefined, POOL_LIVE, firstRefuses as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([OTHER_POOL_MEMBER])
  })

  // The other half of that rule: a read no holder answered must not be dressed up as a 503, or a
  // bug that breaks the read on EVERY member reads as "the daemon is offline, try later".
  it('surfaces the failure when every holder of the store answers an error', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.daemon.createMany({
      data: [POOL_MEMBER, OTHER_POOL_MEMBER].map((id) => ({ id, orgId: null, status: 'ready' as const, maxAgents: 4 }))
    })
    const setId = await joinPool(prisma, POOL_MEMBER, OTHER_POOL_MEMBER)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    const allRefuse = {
      ...spy,
      sessionHistory: async (daemonId: string, orgId: string, req: SessionHistoryReq) => {
        await spy.sessionHistory(daemonId, orgId, req)
        throw new Error('cannot resolve the transcript organization')
      }
    }
    running = buildHttpApp(prisma, undefined, POOL_LIVE, allRefuse as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(500)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([POOL_MEMBER, OTHER_POOL_MEMBER])
  })

  // Content does not follow an agent move, so neither does reader eligibility. A session recorded
  // on a private store gets no pool reader just because its agent has since moved onto the pool —
  // the pool would answer an EMPTY page, dressing a lost transcript up as an empty one.
  it('gives a session written on a private store no pool reader after its agent moves onto the pool', async () => {
    await seedDaemon(prisma, DAEMON)
    await prisma.daemon.create({ data: { id: POOL_MEMBER, orgId: null, status: 'ready', maxAgents: 4 } })
    const setId = await joinPool(prisma, POOL_MEMBER)
    await seedAgent(prisma, AGENT)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, DAEMON) // recorded on DAEMON's own store ⇒ no contentSetId
    const spy = new SpyControl({ sessions: [] }, emptyHist, [DAEMON])
    running = buildHttpApp(prisma, undefined, POOL_LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(503)
    expect(res.json()).toMatchObject({ message: 'owning daemon is offline' })
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([DAEMON])
  })

  // The mirror: the agent has moved off the pool, but the session it left behind is still in the
  // pool's store, so the pool's members are still its readers.
  it('keeps a pooled session readable after its agent moves off the pool', async () => {
    await seedDaemon(prisma, DAEMON)
    await prisma.daemon.create({ data: { id: POOL_MEMBER, orgId: null, status: 'ready', maxAgents: 4 } })
    const setId = await joinPool(prisma, POOL_MEMBER)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON }) // moved off: machine-placed, setId null
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    running = buildHttpApp(prisma, undefined, POOL_LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(200)
    expect(spy.histCalls.map((c) => c.daemonId)).toEqual([POOL_MEMBER])
  })

  // An org set is an operator's grouping of machines that may each keep a private store.
  it('never stands a peer in across an org set', async () => {
    const setId = randomUUID()
    await prisma.memberSet.create({ data: { id: setId, orgId: DEFAULT_ORG_ID, name: 'self-hosted' } })
    await seedDaemon(prisma, DAEMON)
    await prisma.memberSetMember.create({ data: { setId, daemonId: DAEMON } })
    await seedAgent(prisma, AGENT)
    await prisma.agent.update({ where: { id: AGENT }, data: { placementKind: 'set', setId, daemonId: null } })
    await seedSession(AGENT, undefined, setId)
    const spy = new SpyControl({ sessions: [] }, emptyHist)
    running = buildHttpApp(prisma, undefined, LIVE, spy as unknown as ControlSender)

    const res = await running.app.inject({ method: 'GET', url: `${ORG}/sessions/${SESSION}/messages` })

    expect(res.statusCode).toBe(503)
    expect(res.json()).toMatchObject({ message: 'session has no recorded daemon' })
    expect(spy.histCalls).toEqual([])
  })
})
