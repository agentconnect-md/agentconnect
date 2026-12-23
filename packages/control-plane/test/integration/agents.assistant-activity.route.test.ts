// The Activity view over the REST surface (assistant-mode.md §1.7, §5.11): who may read and edit what, in assistant mode or not, proxied to the daemon and kept nowhere.
import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  ACTIVITY_EVERY_AGENT_V1_FEATURE,
  ASSISTANT_ACTIVITY_FEATURE,
  ASSISTANT_CONVERSATION_PROPOSALS_FEATURE,
  ASSISTANT_DRAFT_DECISION_FEATURE,
  ASSISTANT_SUBSESSION_PANEL_FEATURE,
  ASSISTANT_TASK_HANDLE_FEATURE,
  FOLLOW_UP_TASKS_V1_FEATURE,
  SUBSESSION_COORDINATE_PREFIX,
  TASK_LIST_FEATURE,
  type AssistantActivityDraft,
  type AssistantActivityPermission,
  type AssistantSubsessionStopResult,
  type AssistantActivityReadReq,
  type AssistantActivityReadResult,
  type AssistantActivityWriteReq,
  type AssistantActivityWriteResult
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon, seedSessionMeta } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { NoConnection } from '../../src/orchestrator/outbound.js'
import type { DaemonLiveness } from '../../src/ports.js'
import { ProtocolError } from '../../src/domain/errors.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgSessionRepo } from '../../src/persistence/repositories/session.repo.js'
import { AgentId, OrgId, SessionId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd5d5d5d5-dddd-4ddd-8ddd-ddddddddd0a1'
const AGENT = 'a5a5a5a5-aaaa-4aaa-8aaa-aaaaaaaaa0a1'
/** A daemon whose store kept a conversation after its agent moved to `DAEMON`. */
const HOLDER = 'd5d5d5d5-dddd-4ddd-8ddd-ddddddddd0a2'
const CAPABILITIES = {
  platforms: ['slack'],
  runtimes: ['claude'],
  acp: true,
  features: [
    ASSISTANT_ACTIVITY_FEATURE,
    ASSISTANT_DRAFT_DECISION_FEATURE,
    ASSISTANT_SUBSESSION_PANEL_FEATURE,
    ASSISTANT_CONVERSATION_PROPOSALS_FEATURE
  ]
}
const LIVE: DaemonLiveness = {
  get: (id) => (id === DAEMON || id === HOLDER ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined)
}
const ITEM = {
  id: 'item-1',
  title: 'Ship the release notes',
  status: 'active' as const,
  doneWhen: 'The notes are published',
  nextCheck: '2026-10-10T09:00:00.000Z',
  origin: { platform: 'slack', channel: 'D0ALICE' },
  places: [{ platform: 'slack', channel: 'C0SUPPORT' }],
  createdAt: '2026-10-09T09:00:00.000Z',
  updatedAt: '2026-10-09T09:00:00.000Z'
}

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()))
})

/** The two daemon seams under test, recording every forwarded request and answering from fixtures. */
class ActivitySpy {
  reads: AssistantActivityReadReq[] = []
  writes: AssistantActivityWriteReq[] = []
  subsessions: Extract<AssistantActivityReadResult, { operation: 'subsessions' }>['subsessions'] = []
  nextCursor: string | null = null
  /** What a read of one task answers. */
  task: Extract<AssistantActivityReadResult, { operation: 'task' }>['task'] = null
  /** Unset: the daemon predates listing sub-sessions' permission requests. */
  permissions: AssistantActivityPermission[] | undefined
  /** What a read narrowed to one conversation answers. */
  conversationDrafts: AssistantActivityDraft[] = []
  stopResult: AssistantSubsessionStopResult = 'stopped'
  found = true
  decision: Omit<Extract<AssistantActivityWriteResult, { operation: 'decide-draft' }>, 'operation'> = {
    result: 'decided',
    status: 'succeeded',
    failure: null
  }
  failure: Error | null = null
  /** The daemon every read must reach. */
  reader = DAEMON

  async assistantActivityRead(daemonId: string, req: AssistantActivityReadReq): Promise<AssistantActivityReadResult> {
    expect(daemonId).toBe(this.reader)
    this.reads.push(req)
    if (this.failure) throw this.failure
    switch (req.operation) {
      case 'items':
        return { operation: 'items', items: [ITEM], truncated: true }
      case 'item':
        return {
          operation: 'item',
          item:
            req.itemId === ITEM.id
              ? {
                  ...ITEM,
                  summary: 'In review.',
                  observations: [{ text: 'PR opened', at: '2026-10-09T10:00:00.000Z' }]
                }
              : null
        }
      case 'task':
        return { operation: 'task', task: this.task }
      case 'subsessions':
        return req.parent
          ? {
              operation: 'subsessions',
              subsessions: this.subsessions,
              truncated: this.nextCursor !== null,
              nextCursor: this.nextCursor
            }
          : { operation: 'subsessions', subsessions: this.subsessions, truncated: false }
      case 'drafts':
        if (req.conversation) return { operation: 'drafts', drafts: this.conversationDrafts, truncated: false }
        return {
          operation: 'drafts',
          drafts: [
            {
              id: 'draft-1',
              kind: 'elsewhere',
              target: {
                platform: 'slack',
                integrationId: 'int-1',
                channel: 'C0SUPPORT',
                thread: null,
                name: 'support',
                dm: false,
                external: false
              },
              text: 'The release is out.',
              approver: null,
              createdAt: '2026-10-09T09:00:00.000Z',
              expiresAt: '2026-10-10T09:00:00.000Z'
            }
          ],
          truncated: false,
          ...(this.permissions ? { permissions: this.permissions } : {})
        }
    }
  }

  async assistantActivityWrite(
    daemonId: string,
    req: AssistantActivityWriteReq
  ): Promise<AssistantActivityWriteResult> {
    expect(daemonId).toBe(DAEMON)
    this.writes.push(req)
    if (this.failure) throw this.failure
    if (req.operation === 'decide-draft') return { operation: 'decide-draft', ...this.decision }
    if (req.operation === 'stop-subsession') return { operation: 'stop-subsession', result: this.stopResult }
    if (req.operation === 'stop-follow-up') return { operation: 'stop-follow-up', result: this.stopResult }
    return { operation: req.operation, found: this.found }
  }
}

function app(control: ActivitySpy, userId?: string, deps?: Parameters<typeof buildHttpApp>[4]): HttpApp {
  const running = buildHttpApp(
    prisma,
    userId ? { DEFAULT_OWNER_ID: userId } : undefined,
    LIVE,
    control as unknown as ControlSender,
    deps
  )
  opened.push(running)
  return running
}

async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const users = new PgUserRepo(prisma)
  const email = `${sub}@acme.dev`
  const { userId } = await users.provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

async function seedAssistant(
  opts: { features?: string[]; enabled?: boolean; visibility?: 'org' | 'restricted' } = {}
): Promise<void> {
  await seedDaemon(prisma, DAEMON, {
    capabilities: { ...CAPABILITIES, features: opts.features ?? CAPABILITIES.features }
  })
  await seedAgent(prisma, AGENT, {
    daemonId: DAEMON,
    runtime: 'claude-acp',
    ...(opts.visibility === 'restricted' ? { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] } : {})
  })
  await prisma.agent.update({
    where: { id: AGENT },
    data: { assistantMode: { enabled: opts.enabled ?? true } }
  })
}

const get = (running: HttpApp, path: string) =>
  running.app.inject({ method: 'GET', url: `${ORG}/agents/${AGENT}/assistant${path}` })
const del = (running: HttpApp, path: string) =>
  running.app.inject({ method: 'DELETE', url: `${ORG}/agents/${AGENT}/assistant${path}` })

describe('the assistant Activity routes', () => {
  it('proxies every section and the item delete for an editor, storing nothing', async () => {
    await seedAssistant()
    const control = new ActivitySpy()
    const running = app(control)
    const sessionsBefore = await prisma.sessionMeta.count()

    const open = await get(running, '/items')
    expect(open.statusCode, open.body).toBe(200)
    expect(open.json()).toEqual({ items: [ITEM], truncated: true })
    const closed = await get(running, '/items?section=closed&limit=20')
    expect(closed.statusCode).toBe(200)
    const item = await get(running, '/items/item-1')
    expect(item.json()).toMatchObject({ id: 'item-1', summary: 'In review.', observations: [{ text: 'PR opened' }] })
    expect((await get(running, '/items/item-2')).statusCode).toBe(404)
    // An agent version that does not list sub-sessions' permission requests has none to show.
    expect((await get(running, '/drafts')).json()).toMatchObject({
      drafts: [{ id: 'draft-1', text: 'The release is out.', target: { name: 'support' } }],
      truncated: false,
      permissionRequests: []
    })

    expect(control.reads).toEqual([
      { agentId: AGENT, operation: 'items', section: 'open', limit: 100 },
      { agentId: AGENT, operation: 'items', section: 'closed', limit: 20 },
      { agentId: AGENT, operation: 'item', itemId: 'item-1' },
      { agentId: AGENT, operation: 'item', itemId: 'item-2' },
      { agentId: AGENT, operation: 'drafts', limit: 50, proposals: true, permissions: true }
    ])

    const deleted = await del(running, '/items/item-1')
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ ok: true })
    control.found = false
    expect((await del(running, '/items/item-1')).statusCode).toBe(404)
    expect(control.writes).toEqual([
      { agentId: AGENT, operation: 'delete-item', itemId: 'item-1' },
      { agentId: AGENT, operation: 'delete-item', itemId: 'item-1' }
    ])
    expect(await prisma.sessionMeta.count()).toBe(sessionsBefore)
  })

  it('lets a viewer read items and sub-sessions, and keeps drafts and the item delete for editors', async () => {
    await seedAssistant()
    const viewer = await makeUser(`activity-viewer-${randomUUID()}`, 'viewer')
    const control = new ActivitySpy()
    const running = app(control, viewer)

    expect((await get(running, '/items')).statusCode).toBe(200)
    expect((await get(running, '/items/item-1')).statusCode).toBe(200)
    expect((await get(running, '/subsessions')).statusCode).toBe(200)
    for (const res of [await get(running, '/drafts'), await del(running, '/items/item-1')]) {
      expect(res.statusCode).toBe(403)
    }
    expect(control.reads.map((r) => r.operation)).toEqual(['items', 'item', 'subsessions'])
    expect(control.writes).toEqual([])

    // A collaborator edits.
    const collaborator = await makeUser(`activity-editor-${randomUUID()}`, 'collaborator')
    expect((await get(app(control, collaborator), '/drafts')).statusCode).toBe(200)
    expect((await del(app(control, collaborator), '/items/item-1')).statusCode).toBe(200)
  })

  it('reads a restricted agent as absent to a member it is not shared with', async () => {
    await seedAssistant({ visibility: 'restricted' })
    const other = await makeUser(`activity-other-${randomUUID()}`, 'collaborator')
    const control = new ActivitySpy()
    const res = await get(app(control, other), '/items')
    expect(res.statusCode).toBe(404)
    expect((await del(app(control, other), '/items/item-1')).statusCode).toBe(404)
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })

  it('refuses an agent outside assistant mode and a daemon without the feature before any daemon I/O', async () => {
    await seedAssistant({ enabled: false })
    const control = new ActivitySpy()
    const off = await get(app(control), '/items')
    expect(off.statusCode).toBe(409)
    expect(off.json()).toMatchObject({ code: 'ASSISTANT_MODE_OFF' })
    expect((await del(app(control), '/items/item-1')).json()).toMatchObject({ code: 'ASSISTANT_MODE_OFF' })

    await prisma.agent.update({
      where: { id: AGENT },
      data: { assistantMode: { enabled: true } }
    })
    await prisma.daemon.update({
      where: { id: DAEMON },
      data: { capabilities: { ...CAPABILITIES, features: [TASK_LIST_FEATURE] } }
    })
    const old = await get(app(control), '/items')
    expect(old.statusCode).toBe(409)
    expect(old.json()).toMatchObject({ code: 'DAEMON_FEATURE_MISSING' })
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })

  it('maps the daemon’s refusals and an offline daemon', async () => {
    await seedAssistant()
    const control = new ActivitySpy()
    const running = app(control)
    control.failure = new ProtocolError('BAD_PAYLOAD', 'not in assistant mode', {
      details: { reason: 'assistant-mode-off' }
    })
    expect((await get(running, '/items')).json()).toMatchObject({ statusCode: 409, code: 'ASSISTANT_MODE_OFF' })
    control.failure = new ProtocolError('BAD_PAYLOAD', 'unknown agent', { details: { reason: 'unknown-agent' } })
    expect((await del(running, '/items/item-1')).statusCode).toBe(404)
    control.failure = new NoConnection(DAEMON)
    expect((await get(running, '/drafts')).json()).toMatchObject({ statusCode: 503, code: 'DAEMON_OFFLINE' })
  })

  it('shows every sub-session’s state, and its conversation only to those who may view it', async () => {
    await seedAssistant()
    const member = await makeUser(`activity-member-${randomUUID()}`, 'collaborator')
    const [team, teamChild, dm, dmChild, foreign] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID()
    ]
    await seedSessionMeta(prisma, team, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT' })
    await prisma.sessionMeta.update({ where: { id: team }, data: { title: 'support', channelName: 'support' } })
    await seedSessionMeta(prisma, teamChild, AGENT, { daemonId: DAEMON, parentSessionId: team })
    await prisma.sessionMeta.update({ where: { id: teamChild }, data: { title: 'Fix the flaky test' } })
    // A sub-session of the owner's DM takes the DM's audience.
    await seedSessionMeta(prisma, dm, AGENT, {
      daemonId: DAEMON,
      visibility: 'private',
      ownerIdentity: `user:${DEFAULT_OWNER_ID}`
    })
    await seedSessionMeta(prisma, dmChild, AGENT, {
      daemonId: DAEMON,
      visibility: 'private',
      ownerIdentity: `user:${DEFAULT_OWNER_ID}`,
      parentSessionId: dm
    })
    // Another agent's session is never this agent's sub-session.
    const otherAgent = randomUUID()
    await seedAgent(prisma, otherAgent, { daemonId: DAEMON })
    await seedSessionMeta(prisma, foreign, otherAgent, { daemonId: DAEMON })

    const control = new ActivitySpy()
    control.subsessions = [
      { sessionId: teamChild, parentSessionId: team, state: 'open', createdAt: '2026-10-09T09:00:00.000Z' },
      { sessionId: null, parentSessionId: team, state: 'open', createdAt: '2026-10-09T08:30:00.000Z' },
      { sessionId: dmChild, parentSessionId: dm, state: 'done', createdAt: '2026-10-09T08:00:00.000Z' },
      { sessionId: foreign, parentSessionId: foreign, state: 'failed', createdAt: '2026-10-09T07:00:00.000Z' }
    ]
    const parent = { sessionId: team, title: 'support', platform: 'slack', channelName: 'support' }

    const asMember = (await get(app(control, member), '/subsessions')).json()
    expect(asMember).toEqual({
      subsessions: [
        {
          sessionId: teamChild,
          title: 'Fix the flaky test',
          state: 'open',
          startedAt: '2026-10-09T09:00:00.000Z',
          visible: true,
          canStop: true,
          parent
        },
        {
          sessionId: null,
          title: null,
          state: 'open',
          startedAt: '2026-10-09T08:30:00.000Z',
          visible: true,
          canStop: false,
          parent
        },
        {
          sessionId: null,
          title: null,
          state: 'done',
          startedAt: '2026-10-09T08:00:00.000Z',
          visible: false,
          canStop: false,
          parent: null
        },
        {
          sessionId: null,
          title: null,
          state: 'failed',
          startedAt: '2026-10-09T07:00:00.000Z',
          visible: false,
          canStop: false,
          parent: null
        }
      ],
      truncated: false,
      nextCursor: null
    })

    // The DM's owner sees their own sub-session and where it came from.
    const asOwner = (await get(app(control), '/subsessions')).json()
    expect(asOwner.subsessions[2]).toMatchObject({ sessionId: dmChild, visible: true, parent: { sessionId: dm } })
    expect(asOwner.subsessions[3]).toMatchObject({ sessionId: null, visible: false, parent: null })
  })

  it('carries a follow-up from a daemon that keeps them, its details only to those who may view it, and refuses items', async () => {
    await seedAssistant({ features: [...CAPABILITIES.features, FOLLOW_UP_TASKS_V1_FEATURE] })
    const member = await makeUser(`activity-member-${randomUUID()}`, 'collaborator')
    const [team, dm] = [randomUUID(), randomUUID()]
    await seedSessionMeta(prisma, team, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT' })
    await seedSessionMeta(prisma, dm, AGENT, {
      daemonId: DAEMON,
      visibility: 'private',
      ownerIdentity: `user:${DEFAULT_OWNER_ID}`
    })
    const control = new ActivitySpy()
    const CHECKS = [
      {
        at: '2026-10-09T09:00:00.000Z',
        observation: 'The build is still running.',
        reported: false,
        startedBy: 'wake' as const,
        events: ['checks' as const]
      }
    ]
    // What it watches is shown, like its title, only where its conversation may be seen (assistant-mode.md §5.14).
    const WATCH = {
      url: 'https://github.com/example-org/example-repo/pull/12',
      target: 'example-org/example-repo#12',
      state: 'watching' as const,
      reason: null
    }
    const followUp = (title: string) => ({
      title,
      doneWhen: 'The release is published',
      status: 'waiting' as const,
      nextCheck: '2026-10-10T09:00:00.000Z',
      recentChecks: CHECKS,
      watch: WATCH
    })
    control.subsessions = [
      {
        sessionId: null,
        parentSessionId: team,
        state: 'open',
        createdAt: '2026-10-09T08:00:00.000Z',
        kind: 'follow-up',
        followUp: followUp('Watch the release')
      },
      {
        sessionId: null,
        parentSessionId: dm,
        state: 'open',
        createdAt: '2026-10-09T07:00:00.000Z',
        kind: 'follow-up',
        // A getting-to-know task keeps its label wherever its row is listed (assistant-mode.md §5.13).
        followUp: { ...followUp('Renew the certificate'), gettingToKnow: true }
      },
      {
        sessionId: null,
        parentSessionId: team,
        state: 'done',
        createdAt: '2026-10-09T06:00:00.000Z',
        kind: 'delegated'
      }
    ]

    const asMember = (await get(app(control, member), '/subsessions')).json()
    expect(asMember.followUps).toBe(true)
    expect(asMember.subsessions).toEqual([
      expect.objectContaining({
        title: 'Watch the release',
        state: 'open',
        visible: true,
        canStop: false,
        kind: 'follow-up',
        followUp: {
          status: 'waiting',
          nextCheck: '2026-10-10T09:00:00.000Z',
          doneWhen: 'The release is published',
          recentChecks: CHECKS,
          watch: WATCH
        }
      }),
      // Its conversation is not the member's to see: its state and next check only.
      expect.objectContaining({
        title: null,
        visible: false,
        kind: 'follow-up',
        followUp: {
          status: 'waiting',
          nextCheck: '2026-10-10T09:00:00.000Z',
          doneWhen: null,
          recentChecks: [],
          gettingToKnow: true
        }
      }),
      expect.objectContaining({ state: 'done', kind: 'delegated' })
    ])
    expect(asMember.subsessions[2]).not.toHaveProperty('followUp')
    expect((await get(app(control), '/subsessions')).json().subsessions[1]).toMatchObject({
      title: 'Renew the certificate',
      visible: true
    })

    // Items became follow-ups: their routes are refused before any daemon I/O.
    const reads = control.reads.length
    const running = app(control)
    for (const res of [
      await get(running, '/items'),
      await get(running, '/items/item-1'),
      await del(running, '/items/item-1')
    ])
      expect(res.json()).toMatchObject({ statusCode: 409, code: 'FOLLOW_UP_TASKS' })
    expect(control.reads).toHaveLength(reads)
    expect(control.writes).toEqual([])
  })

  it('lists sub-sessions’ permission requests for editors, naming each sub-session and conversation only to those who may view it', async () => {
    await seedAssistant()
    const member = await makeUser(`activity-member-${randomUUID()}`, 'collaborator')
    const [team, teamChild, dm, dmChild] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    await seedSessionMeta(prisma, team, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT' })
    await prisma.sessionMeta.update({ where: { id: team }, data: { title: 'support', channelName: 'support' } })
    await seedSessionMeta(prisma, teamChild, AGENT, { daemonId: DAEMON, parentSessionId: team })
    await prisma.sessionMeta.update({ where: { id: teamChild }, data: { title: 'Fix the flaky test' } })
    const owner = { visibility: 'private' as const, ownerIdentity: `user:${DEFAULT_OWNER_ID}` }
    await seedSessionMeta(prisma, dm, AGENT, { daemonId: DAEMON, ...owner })
    await seedSessionMeta(prisma, dmChild, AGENT, { daemonId: DAEMON, ...owner, parentSessionId: dm })

    const control = new ActivitySpy()
    const waiting = (requestId: string, sessionId: string, parentSessionId: string): AssistantActivityPermission => ({
      requestId,
      sessionId,
      parentSessionId,
      tool: 'Write src/app.ts',
      createdAt: '2026-10-09T09:00:00.000Z',
      expiresAt: '2026-10-09T21:00:00.000Z'
    })
    const [teamAsk, dmAsk] = [randomUUID(), randomUUID()]
    control.permissions = [
      { ...waiting(teamAsk, teamChild, team), options: [{ optionId: 'o-allow', name: 'Allow', kind: 'allow_once' }] },
      waiting(dmAsk, dmChild, dm)
    ]

    const asMember = await get(app(control, member), '/drafts')
    expect(asMember.statusCode, asMember.body).toBe(200)
    expect(asMember.json().permissionRequests).toEqual([
      {
        requestId: teamAsk,
        tool: 'Write src/app.ts',
        createdAt: '2026-10-09T09:00:00.000Z',
        expiresAt: '2026-10-09T21:00:00.000Z',
        options: [{ optionId: 'o-allow', name: 'Allow', kind: 'allow_once' }],
        subsession: { sessionId: teamChild, title: 'Fix the flaky test' },
        parent: { sessionId: team, title: 'support', platform: 'slack', channelName: 'support' }
      },
      {
        requestId: dmAsk,
        tool: 'Write src/app.ts',
        createdAt: '2026-10-09T09:00:00.000Z',
        expiresAt: '2026-10-09T21:00:00.000Z',
        subsession: null,
        parent: null
      }
    ])
    const asOwner = (await get(app(control), '/drafts')).json()
    expect(asOwner.permissionRequests[1]).toMatchObject({
      subsession: { sessionId: dmChild },
      parent: { sessionId: dm }
    })
    expect(control.reads.every((r) => r.operation === 'drafts' && r.permissions === true)).toBe(true)
  })
})

const subsessionThread = (id: string) => `${SUBSESSION_COORDINATE_PREFIX}${id}`

/** A team conversation and an owner's DM, each with one running sub-session, and another agent's session. */
async function seedConversations() {
  const [team, teamChild, dm, dmChild, plain, foreign] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID()
  ]
  await seedSessionMeta(prisma, team, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT', thread: 'append:1' })
  await seedSessionMeta(prisma, teamChild, AGENT, {
    daemonId: DAEMON,
    channel: 'C0SUPPORT',
    thread: subsessionThread('1'),
    parentSessionId: team
  })
  await prisma.sessionMeta.update({ where: { id: teamChild }, data: { title: 'Fix the flaky test' } })
  const owner = { visibility: 'private' as const, ownerIdentity: `user:${DEFAULT_OWNER_ID}` }
  await seedSessionMeta(prisma, dm, AGENT, { ...owner, daemonId: DAEMON, channel: 'D0OWNER' })
  await seedSessionMeta(prisma, dmChild, AGENT, {
    ...owner,
    daemonId: DAEMON,
    channel: 'D0OWNER',
    thread: subsessionThread('2'),
    parentSessionId: dm
  })
  // An ordinary thread of the agent is not a sub-session, whoever asks.
  await seedSessionMeta(prisma, plain, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT', thread: '1700000000.000100' })
  const otherAgent = randomUUID()
  await seedAgent(prisma, otherAgent, { daemonId: DAEMON })
  await seedSessionMeta(prisma, foreign, otherAgent, { daemonId: DAEMON, thread: subsessionThread('3') })
  return { team, teamChild, dm, dmChild, plain, foreign }
}

describe('one conversation’s sub-sessions', () => {
  it('lists only what the conversation opened, a page at a time, with who may stop each', async () => {
    await seedAssistant()
    const { team, teamChild, dm, foreign } = await seedConversations()
    const member = await makeUser(`panel-member-${randomUUID()}`, 'collaborator')
    const viewer = await makeUser(`panel-viewer-${randomUUID()}`, 'viewer')
    const control = new ActivitySpy()
    control.subsessions = [
      { sessionId: teamChild, parentSessionId: team, state: 'open', createdAt: '2026-10-09T09:00:00.000Z' },
      { sessionId: null, parentSessionId: team, state: 'done', createdAt: '2026-10-09T08:00:00.000Z' },
      // A daemon that answers for another conversation is not believed.
      { sessionId: null, parentSessionId: dm, state: 'open', createdAt: '2026-10-09T07:00:00.000Z' }
    ]
    control.nextCursor = 'next-page'

    const first = await get(app(control, member), `/subsessions?parentSessionId=${team}&limit=2`)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json()).toEqual({
      subsessions: [
        expect.objectContaining({ sessionId: teamChild, state: 'open', visible: true, canStop: true }),
        expect.objectContaining({ sessionId: null, state: 'done', visible: true, canStop: false })
      ],
      truncated: true,
      nextCursor: 'next-page'
    })
    await get(app(control, member), `/subsessions?parentSessionId=${team}&cursor=next-page`)
    expect(control.reads).toEqual([
      { agentId: AGENT, operation: 'subsessions', limit: 2, parent: { sessionId: team } },
      { agentId: AGENT, operation: 'subsessions', limit: 50, parent: { sessionId: team, cursor: 'next-page' } }
    ])

    // A viewer sees the same rows and may stop none.
    const asViewer = (await get(app(control, viewer), `/subsessions?parentSessionId=${team}`)).json()
    expect(asViewer.subsessions[0]).toMatchObject({ sessionId: teamChild, canStop: false })

    // A conversation the caller may not view, another agent's, or none at all is never read.
    control.reads = []
    for (const parent of [dm, foreign, randomUUID()]) {
      expect((await get(app(control, member), `/subsessions?parentSessionId=${parent}`)).statusCode).toBe(404)
    }
    expect((await get(app(control, member), '/subsessions?cursor=next-page')).statusCode).toBe(400)
    expect(control.reads).toEqual([])

    control.failure = new ProtocolError('BAD_PAYLOAD', 'bad cursor', { details: { reason: 'bad-cursor' } })
    const forged = await get(app(control, member), `/subsessions?parentSessionId=${team}&cursor=forged`)
    expect(forged.json()).toMatchObject({ statusCode: 400, code: 'BAD_CURSOR' })
  })

  it('lists the questions of a call under the conversation that sent the bot, with when it ended, and lets nobody stop them', async () => {
    await seedAssistant()
    const { team } = await seedConversations()
    const endedAt = new Date('2026-10-09T09:40:00.000Z')
    const call = await seedSessionMeta(prisma, randomUUID(), AGENT, {
      daemonId: DAEMON,
      channel: 'C0SUPPORT',
      thread: `subsession:call-${randomUUID()}`,
      parentSessionId: team,
      lastActivityAt: endedAt
    })
    const control = new ActivitySpy()
    const row = {
      sessionId: call,
      parentSessionId: team,
      title: 'Questions in the call',
      kind: 'delegated' as const,
      createdAt: '2026-10-09T09:00:00.000Z'
    }
    for (const state of ['open', 'done'] as const) {
      control.subsessions = [{ ...row, state }]
      const page = await get(app(control), `/subsessions?parentSessionId=${team}`)
      expect(page.json().subsessions).toEqual([
        expect.objectContaining({
          sessionId: call,
          state,
          title: 'Questions in the call',
          visible: true,
          canStop: false,
          lastActivityAt: endedAt.toISOString()
        })
      ])
    }
    expect((await stop(app(control), call)).statusCode).toBe(404)
    expect(control.writes).toEqual([])
  })

  it('refuses a daemon that cannot narrow the list or stop one, and keeps the agent-wide list', async () => {
    await seedAssistant({ features: [ASSISTANT_ACTIVITY_FEATURE] })
    const { team, teamChild } = await seedConversations()
    const control = new ActivitySpy()
    const narrowed = await get(app(control), `/subsessions?parentSessionId=${team}`)
    expect(narrowed.statusCode).toBe(409)
    expect(narrowed.json()).toMatchObject({ code: 'DAEMON_FEATURE_MISSING' })
    const stopped = await stop(app(control), teamChild)
    expect(stopped.json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
    expect((await get(app(control), '/subsessions')).statusCode).toBe(200)
  })

  it('stops a sub-session for whoever may continue it, naming them, and nothing else', async () => {
    await seedAssistant()
    const { teamChild, dmChild, plain, foreign } = await seedConversations()
    const member = await makeUser(`panel-stopper-${randomUUID()}`, 'collaborator')
    await new PgUserRepo(prisma).updateProfile(member, { displayName: 'Grace' })
    const control = new ActivitySpy()

    const res = await stop(app(control, member), teamChild)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ result: 'stopped' })
    control.stopResult = 'not-running'
    expect((await stop(app(control, member), teamChild)).json()).toEqual({ result: 'not_running' })
    control.stopResult = 'not-found'
    expect((await stop(app(control, member), teamChild)).statusCode).toBe(404)
    const actor = { userId: member, name: 'Grace' }
    expect(control.writes).toEqual(
      Array.from({ length: 3 }, () => ({ agentId: AGENT, operation: 'stop-subsession', sessionId: teamChild, actor }))
    )

    control.writes = []
    // The owner's DM sub-session is not the member's to see, an ordinary thread is no sub-session, and neither is another agent's.
    for (const id of [dmChild, plain, foreign, randomUUID()]) {
      expect((await stop(app(control, member), id)).statusCode).toBe(404)
    }
    // A viewer may watch but not stop.
    const viewer = await makeUser(`panel-watcher-${randomUUID()}`, 'viewer')
    expect((await stop(app(control, viewer), teamChild)).statusCode).toBe(403)
    expect(control.writes).toEqual([])
    // The DM's owner may stop their own.
    control.stopResult = 'stopped'
    expect((await stop(app(control), dmChild)).json()).toEqual({ result: 'stopped' })

    await prisma.agent.update({ where: { id: AGENT }, data: { assistantMode: { enabled: false } } })
    expect((await stop(app(control, member), teamChild)).json()).toMatchObject({ code: 'ASSISTANT_MODE_OFF' })
    control.failure = new NoConnection(DAEMON)
    await prisma.agent.update({
      where: { id: AGENT },
      data: { assistantMode: { enabled: true } }
    })
    expect((await stop(app(control, member), teamChild)).json()).toMatchObject({ code: 'DAEMON_OFFLINE' })
  })
})

const stop = (running: HttpApp, sessionId: string) =>
  running.app.inject({ method: 'POST', url: `${ORG}/agents/${AGENT}/assistant/subsessions/${sessionId}/stop` })

const endFollowUp = (running: HttpApp, followUpId: string, parentSessionId: string) =>
  running.app.inject({
    method: 'POST',
    url: `${ORG}/agents/${AGENT}/assistant/follow-ups/${followUpId}/stop`,
    payload: { parentSessionId }
  })

/** A follow-up row whose first check has not run, so it has no session yet. */
const unchecked = (parentSessionId: string, id = 'item-1') => ({
  sessionId: null,
  parentSessionId,
  state: 'open' as const,
  createdAt: '2026-10-09T08:00:00.000Z',
  kind: 'follow-up' as const,
  followUp: {
    id,
    title: 'Watch the release',
    doneWhen: 'The release is published',
    status: 'waiting' as const,
    nextCheck: '2026-10-10T09:00:00.000Z',
    recentChecks: []
  }
})

/** Every table holding `needle` anywhere in a row, so a read that must keep content nowhere is checked against the whole schema. */
async function tablesHolding(needle: string): Promise<string[]> {
  const tables = await prisma.$queryRaw<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
  const hits: string[] = []
  for (const { table_name } of tables) {
    const [row] = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(*) AS n FROM "${table_name}" t WHERE t::text LIKE $1`,
      `%${needle}%`
    )
    if (Number(row?.n ?? 0) > 0) hits.push(table_name)
  }
  return hits
}

// auto-session-mode.md §6.7: a task's summary is conversation content, read through from the daemon and never stored here.
describe('a task’s summary', () => {
  it('is passed through to whoever may view the task with its reply count, and stored nowhere', async () => {
    await seedAssistant()
    const { team, teamChild, dm, dmChild } = await seedConversations()
    const member = await makeUser(`summary-member-${randomUUID()}`, 'collaborator')
    const summary = `Scope: webhook retries ${randomUUID()}. Status: in review.`
    const background = `can you add retry with backoff ${randomUUID()}?`
    const control = new ActivitySpy()
    const task = {
      sessionId: teamChild,
      parentSessionId: team,
      state: 'open' as const,
      createdAt: '2026-10-09T09:00:00.000Z',
      kind: 'delegated' as const,
      title: 'Webhook retries',
      summary,
      summaryUpdatedAt: '2026-10-09T10:00:00.000Z',
      background,
      threaded: true,
      replies: 3,
      lastReplyAt: '2026-10-09T10:05:00.000Z',
      openedForMessageId: '1700000000.000100'
    }
    control.subsessions = [task, { ...task, sessionId: dmChild, parentSessionId: dm }]

    const listed = await get(app(control, member), `/subsessions?parentSessionId=${team}`)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().subsessions).toEqual([
      expect.objectContaining({
        sessionId: teamChild,
        title: 'Fix the flaky test',
        visible: true,
        summary,
        summaryUpdatedAt: '2026-10-09T10:00:00.000Z',
        background,
        threaded: true,
        replies: 3,
        lastReplyAt: '2026-10-09T10:05:00.000Z',
        openedForMessageId: '1700000000.000100'
      })
    ])

    // A task in a conversation the caller may not view shows that it is threaded, and none of its content.
    const hidden = (await get(app(control, member), '/subsessions')).json().subsessions[1]
    expect(hidden).toMatchObject({ sessionId: null, title: null, visible: false, threaded: true })
    expect(hidden).not.toHaveProperty('summary')
    expect(hidden).not.toHaveProperty('summaryUpdatedAt')
    expect(hidden).not.toHaveProperty('background')
    expect(hidden).not.toHaveProperty('replies')
    expect(hidden).not.toHaveProperty('lastReplyAt')
    expect(hidden).not.toHaveProperty('openedForMessageId')

    // The scan finds what is stored (the child's title), so finding neither text means neither was kept.
    expect(await tablesHolding('Fix the flaky test')).toContain('session_meta')
    expect(await tablesHolding(summary)).toEqual([])
    expect(await tablesHolding(background)).toEqual([])
  })
})

describe('a follow-up before its first check, and one task by its session', () => {
  const HANDLE = [...CAPABILITIES.features, FOLLOW_UP_TASKS_V1_FEATURE, ASSISTANT_TASK_HANDLE_FEATURE]

  it('offers ending a follow-up with no session yet by its id, to whoever may continue its conversation', async () => {
    await seedAssistant({ features: HANDLE })
    const { team, dm, plain, teamChild, foreign } = await seedConversations()
    const member = await makeUser(`handle-member-${randomUUID()}`, 'collaborator')
    const viewer = await makeUser(`handle-viewer-${randomUUID()}`, 'viewer')
    await new PgUserRepo(prisma).updateProfile(member, { displayName: 'Grace' })
    const control = new ActivitySpy()
    control.subsessions = [unchecked(team), unchecked(dm, 'item-2')]

    const [own, hidden] = (await get(app(control, member), '/subsessions')).json().subsessions
    expect(own).toMatchObject({ sessionId: null, visible: true, canStop: true, followUp: { id: 'item-1' } })
    // Its conversation is not the member's: no id and nothing to stop.
    expect(hidden).toMatchObject({ visible: false, canStop: false })
    expect(hidden.followUp).not.toHaveProperty('id')
    expect((await get(app(control, viewer), '/subsessions')).json().subsessions[0]).toMatchObject({ canStop: false })

    const res = await endFollowUp(app(control, member), 'item-1', team)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ result: 'stopped' })
    control.stopResult = 'not-running'
    expect((await endFollowUp(app(control, member), 'item-1', team)).json()).toEqual({ result: 'not_running' })
    control.stopResult = 'not-found'
    expect((await endFollowUp(app(control, member), 'item-1', team)).statusCode).toBe(404)
    const actor = { userId: member, name: 'Grace' }
    expect(control.writes).toEqual(
      Array.from({ length: 3 }, () => ({
        agentId: AGENT,
        operation: 'stop-follow-up',
        followUpId: 'item-1',
        parentSessionId: team,
        actor
      }))
    )

    control.writes = []
    // A conversation the member may not view, a task session, another agent's, or none is never written to.
    for (const parent of [dm, teamChild, foreign, randomUUID()]) {
      expect((await endFollowUp(app(control, member), 'item-2', parent)).statusCode).toBe(404)
    }
    // An ordinary thread is a conversation like any other: the daemon decides whether it holds the follow-up.
    control.stopResult = 'not-found'
    expect((await endFollowUp(app(control, member), 'item-2', plain)).statusCode).toBe(404)
    expect(control.writes).toHaveLength(1)
    // A viewer may watch but not end it.
    expect((await endFollowUp(app(control, viewer), 'item-1', team)).statusCode).toBe(403)
    expect(control.writes).toHaveLength(1)
  })

  it('keeps a follow-up with no session unstoppable, and refuses both routes, toward a daemon without the handle', async () => {
    await seedAssistant({ features: [...CAPABILITIES.features, FOLLOW_UP_TASKS_V1_FEATURE] })
    const { team, teamChild } = await seedConversations()
    const control = new ActivitySpy()
    control.subsessions = [unchecked(team)]
    const [row] = (await get(app(control), '/subsessions')).json().subsessions
    expect(row).toMatchObject({ visible: true, canStop: false })
    const ended = await endFollowUp(app(control), 'item-1', team)
    expect(ended.json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    const one = await get(app(control), `/subsessions/${teamChild}`)
    expect(one.json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    expect(control.reads).toHaveLength(1)
    expect(control.writes).toEqual([])
  })

  it('reads one task by its own session for whoever may view it, in the list’s shape', async () => {
    await seedAssistant({ features: HANDLE })
    const { team, teamChild, dmChild, plain, foreign } = await seedConversations()
    const member = await makeUser(`task-reader-${randomUUID()}`, 'collaborator')
    const control = new ActivitySpy()
    const checks = [{ at: '2026-10-09T09:00:00.000Z', observation: 'Still building.', reported: true }]
    control.task = {
      ...unchecked(team),
      sessionId: teamChild,
      followUp: { ...unchecked(team).followUp, recentChecks: checks }
    }

    const res = await get(app(control, member), `/subsessions/${teamChild}`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({
      sessionId: teamChild,
      title: 'Watch the release',
      state: 'open',
      startedAt: '2026-10-09T08:00:00.000Z',
      visible: true,
      canStop: true,
      parent: expect.objectContaining({ sessionId: team }),
      kind: 'follow-up',
      followUp: {
        id: 'item-1',
        status: 'waiting',
        nextCheck: '2026-10-10T09:00:00.000Z',
        doneWhen: 'The release is published',
        recentChecks: checks
      }
    })
    expect(control.reads).toEqual([{ agentId: AGENT, operation: 'task', sessionId: teamChild }])

    // A task the member may not view, another agent's task, or none is never read.
    control.reads = []
    for (const id of [dmChild, foreign, randomUUID()]) {
      expect((await get(app(control, member), `/subsessions/${id}`)).statusCode).toBe(404)
    }
    expect(control.reads).toEqual([])
    // A task the daemon no longer holds, an ordinary thread it holds no task on, or an answer about another session, reads as absent.
    control.task = null
    expect((await get(app(control, member), `/subsessions/${teamChild}`)).statusCode).toBe(404)
    expect((await get(app(control, member), `/subsessions/${plain}`)).statusCode).toBe(404)
    control.task = { ...unchecked(team), sessionId: dmChild }
    expect((await get(app(control, member), `/subsessions/${teamChild}`)).statusCode).toBe(404)
  })

  // auto-session-mode.md §11: a coordinator's threaded task lives on a platform thread, and its page leads back to the coordinator.
  it('reads a coordinator’s threaded task by its own session on its platform thread', async () => {
    await seedAssistant({ features: HANDLE })
    const { team, plain } = await seedConversations()
    const member = await makeUser(`threaded-reader-${randomUUID()}`, 'collaborator')
    const control = new ActivitySpy()
    control.task = {
      sessionId: plain,
      parentSessionId: team,
      state: 'done',
      createdAt: '2026-10-09T08:00:00.000Z',
      kind: 'delegated',
      title: 'Webhook retries',
      summary: 'Scope: webhook retries. Status: in review.',
      threaded: true
    }

    const res = await get(app(control, member), `/subsessions/${plain}`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({
      sessionId: plain,
      title: 'Webhook retries',
      state: 'done',
      visible: true,
      canStop: false,
      parent: { sessionId: team },
      threaded: true,
      summary: 'Scope: webhook retries. Status: in review.'
    })
    expect(control.reads).toEqual([{ agentId: AGENT, operation: 'task', sessionId: plain }])
  })
})

const decide = (running: HttpApp, decision: string, draftId = 'draft-1') =>
  running.app.inject({
    method: 'POST',
    url: `${ORG}/agents/${AGENT}/assistant/drafts/${draftId}/decision`,
    payload: { decision }
  })

describe('deciding a draft from the console', () => {
  it('forwards an editor’s decision under the editor’s own identity and answers its outcome', async () => {
    await seedAssistant()
    const editor = await makeUser(`activity-decider-${randomUUID()}`, 'collaborator')
    await new PgUserRepo(prisma).updateProfile(editor, { displayName: 'Grace' })
    const control = new ActivitySpy()
    const running = app(control, editor)

    control.decision = { result: 'decided', status: 'succeeded', failure: null }
    const approved = await decide(running, 'approve')
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json()).toEqual({ status: 'succeeded', failure: null })

    control.decision = { result: 'decided', status: 'outcome_unknown', failure: 'socket hang up' }
    expect((await decide(running, 'approve', 'draft-2')).json()).toEqual({
      status: 'outcome_unknown',
      failure: 'socket hang up'
    })
    control.decision = { result: 'decided', status: 'denied', failure: null }
    expect((await decide(running, 'discard', 'draft-3')).json()).toMatchObject({ status: 'denied' })

    const decider = { userId: editor, name: 'Grace' }
    expect(control.writes).toEqual([
      { agentId: AGENT, operation: 'decide-draft', draftId: 'draft-1', choice: 'approve', decider },
      { agentId: AGENT, operation: 'decide-draft', draftId: 'draft-2', choice: 'approve', decider },
      { agentId: AGENT, operation: 'decide-draft', draftId: 'draft-3', choice: 'discard', decider }
    ])
  })

  it('refuses an expired, an already decided and an unknown draft with their reasons', async () => {
    await seedAssistant()
    const control = new ActivitySpy()
    const running = app(control)
    control.decision = { result: 'expired', status: 'expired', failure: null }
    const expired = await decide(running, 'approve')
    expect(expired.statusCode).toBe(409)
    expect(expired.json()).toMatchObject({ code: 'DRAFT_EXPIRED', message: 'the draft expired; nothing was posted' })
    control.decision = { result: 'already-decided', status: 'executing', failure: null }
    expect((await decide(running, 'discard')).json()).toMatchObject({ statusCode: 409, code: 'DRAFT_ALREADY_DECIDED' })
    control.decision = { result: 'not-found', status: null, failure: null }
    expect((await decide(running, 'approve')).json()).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' })
    expect((await decide(running, 'approve_always')).statusCode).toBe(400)
    expect(control.writes).toHaveLength(3)
  })

  it('starts an approved proposal, and keeps one waiting while the agent’s background work is at its limit', async () => {
    await seedAssistant()
    const control = new ActivitySpy()
    const running = app(control)
    control.decision = { result: 'decided', status: 'executing', failure: null }
    expect((await decide(running, 'approve', 'proposal-1')).json()).toEqual({
      status: 'executing',
      failure: null
    })
    const limit = 'bot already has 3 pieces of background work running, the most it runs at once.'
    control.decision = { result: 'busy', status: 'awaiting_review', failure: limit }
    const busy = await decide(running, 'approve', 'proposal-2')
    expect(busy.statusCode).toBe(409)
    expect(busy.json()).toMatchObject({ code: 'SUBSESSION_LIMIT', message: limit })
  })

  it('lets no viewer decide', async () => {
    await seedAssistant()
    const control = new ActivitySpy()
    const viewer = await makeUser(`activity-decide-viewer-${randomUUID()}`, 'viewer')
    expect((await decide(app(control, viewer), 'approve')).statusCode).toBe(403)
    expect(control.writes).toEqual([])
  })

  it('reads a restricted agent as absent to a member it is not shared with', async () => {
    await seedAssistant({ visibility: 'restricted' })
    const control = new ActivitySpy()
    const other = await makeUser(`activity-decide-other-${randomUUID()}`, 'collaborator')
    expect((await decide(app(control, other), 'approve')).statusCode).toBe(404)
    expect(control.writes).toEqual([])
  })

  it('refuses a daemon that cannot decide, and reports a decision it sent but could not confirm', async () => {
    await seedAssistant({ features: [ASSISTANT_ACTIVITY_FEATURE] })
    const control = new ActivitySpy()
    const old = await decide(app(control), 'approve')
    expect(old.statusCode).toBe(409)
    expect(old.json()).toMatchObject({ code: 'DAEMON_FEATURE_MISSING' })
    // Reading still works on that daemon.
    expect((await get(app(control), '/drafts')).statusCode).toBe(200)
    expect(control.writes).toEqual([])

    await prisma.daemon.update({ where: { id: DAEMON }, data: { capabilities: CAPABILITIES } })
    control.failure = new ProtocolError('INTERNAL', 'no ack after 1 tries')
    expect((await decide(app(control), 'approve')).json()).toMatchObject({
      statusCode: 503,
      code: 'DECISION_UNCONFIRMED'
    })
    control.failure = new NoConnection(DAEMON)
    expect((await decide(app(control), 'approve')).json()).toMatchObject({ statusCode: 503, code: 'DAEMON_OFFLINE' })
    control.failure = new ProtocolError('BAD_PAYLOAD', 'not in assistant mode', {
      details: { reason: 'assistant-mode-off' }
    })
    expect((await decide(app(control), 'approve')).json()).toMatchObject({ code: 'ASSISTANT_MODE_OFF' })
  })
})

/** A proposal as the daemon lists it, for an item taken in `channel` of `platform`. */
const proposalIn = (id: string, platform: string, channel: string): AssistantActivityDraft => ({
  id,
  kind: 'task',
  target: {
    platform,
    integrationId: platform === 'webchat' ? null : 'int-1',
    channel,
    thread: null,
    name: null,
    dm: false,
    external: false
  },
  text: 'Rebase PR #12 onto main and push.',
  approver: null,
  proposal: {
    sentence: 'I want to rebase PR #12 because it conflicts with main.',
    why: 'The check found a merge conflict.',
    itemId: 'item-1',
    itemTitle: 'Land PR #12'
  },
  inConversation: platform === 'webchat',
  createdAt: '2026-10-09T09:00:00.000Z',
  expiresAt: '2026-10-10T09:00:00.000Z'
})

/** A webchat conversation only its owner may continue, one open to the organization, and sessions that are not webchat conversations of the agent. */
async function seedWebchat(owner: string) {
  const [mine, team, slack, sub, foreign] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const webchat = { daemonId: DAEMON, platform: 'webchat' }
  await seedSessionMeta(prisma, mine, AGENT, {
    ...webchat,
    channel: 'conv-mine',
    visibility: 'private',
    ownerIdentity: `user:${owner}`
  })
  await seedSessionMeta(prisma, team, AGENT, { ...webchat, channel: 'conv-team' })
  await seedSessionMeta(prisma, slack, AGENT, { daemonId: DAEMON, channel: 'C0SUPPORT', thread: 'append:1' })
  await seedSessionMeta(prisma, sub, AGENT, { ...webchat, channel: 'conv-team', thread: subsessionThread('9') })
  const otherAgent = randomUUID()
  await seedAgent(prisma, otherAgent, { daemonId: DAEMON })
  await seedSessionMeta(prisma, foreign, otherAgent, { ...webchat, channel: 'conv-team' })
  return { mine, team, slack, sub, foreign }
}

const proposals = (running: HttpApp, sessionId: string) =>
  running.app.inject({ method: 'GET', url: `${ORG}/agents/${AGENT}/assistant/conversations/${sessionId}/proposals` })
const decideIn = (running: HttpApp, sessionId: string, decision: string, draftId = 'proposal-1') =>
  running.app.inject({
    method: 'POST',
    url: `${ORG}/agents/${AGENT}/assistant/conversations/${sessionId}/proposals/${draftId}/decision`,
    payload: { decision }
  })

describe('a webchat conversation’s proposals', () => {
  it('lists them for the conversation’s owner and for editors, and nothing the daemon answers for elsewhere', async () => {
    await seedAssistant()
    const owner = await makeUser(`proposals-owner-${randomUUID()}`, 'collaborator')
    const editor = await makeUser(`proposals-editor-${randomUUID()}`, 'collaborator')
    const { mine, team } = await seedWebchat(owner)
    const control = new ActivitySpy()
    // A daemon that answers for another conversation or another place is not believed.
    control.conversationDrafts = [
      proposalIn('proposal-1', 'webchat', 'conv-mine'),
      proposalIn('proposal-2', 'webchat', 'conv-team'),
      proposalIn('proposal-3', 'slack', 'conv-mine')
    ]

    const asOwner = await proposals(app(control, owner), mine)
    expect(asOwner.statusCode, asOwner.body).toBe(200)
    expect(asOwner.json()).toEqual({
      proposals: [
        {
          id: 'proposal-1',
          sentence: 'I want to rebase PR #12 because it conflicts with main.',
          why: 'The check found a merge conflict.',
          task: 'Rebase PR #12 onto main and push.',
          itemId: 'item-1',
          itemTitle: 'Land PR #12',
          createdAt: '2026-10-09T09:00:00.000Z',
          expiresAt: '2026-10-10T09:00:00.000Z'
        }
      ],
      truncated: false
    })
    const asEditor = await proposals(app(control, editor), team)
    expect(asEditor.statusCode, asEditor.body).toBe(200)
    expect(asEditor.json().proposals.map((p: { id: string }) => p.id)).toEqual(['proposal-2'])
    expect(control.reads).toEqual([
      { agentId: AGENT, operation: 'drafts', limit: 50, proposals: true, conversation: { sessionId: mine } },
      { agentId: AGENT, operation: 'drafts', limit: 50, proposals: true, conversation: { sessionId: team } }
    ])
  })

  it('decides one for the owner and for an editor under their own identity, bound to the conversation', async () => {
    await seedAssistant()
    const owner = await makeUser(`proposals-decider-${randomUUID()}`, 'collaborator')
    await new PgUserRepo(prisma).updateProfile(owner, { displayName: 'Alice' })
    const editor = await makeUser(`proposals-editor-${randomUUID()}`, 'collaborator')
    await new PgUserRepo(prisma).updateProfile(editor, { displayName: 'Grace' })
    const { mine, team } = await seedWebchat(owner)
    const control = new ActivitySpy()

    control.decision = { result: 'decided', status: 'executing', failure: null }
    const approved = await decideIn(app(control, owner), mine, 'approve')
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json()).toEqual({ status: 'executing', failure: null })
    control.decision = { result: 'decided', status: 'denied', failure: null }
    expect((await decideIn(app(control, editor), team, 'deny', 'proposal-2')).json()).toEqual({
      status: 'denied',
      failure: null
    })
    expect(control.writes).toEqual([
      {
        agentId: AGENT,
        operation: 'decide-draft',
        draftId: 'proposal-1',
        choice: 'approve',
        decider: { userId: owner, name: 'Alice' },
        conversation: { sessionId: mine }
      },
      {
        agentId: AGENT,
        operation: 'decide-draft',
        draftId: 'proposal-2',
        choice: 'discard',
        decider: { userId: editor, name: 'Grace' },
        conversation: { sessionId: team }
      }
    ])
  })

  it('refuses a member who may not continue the conversation, and a session that is not one of its webchat conversations', async () => {
    await seedAssistant()
    const owner = await makeUser(`proposals-mine-${randomUUID()}`, 'collaborator')
    const member = await makeUser(`proposals-member-${randomUUID()}`, 'collaborator')
    const viewer = await makeUser(`proposals-viewer-${randomUUID()}`, 'viewer')
    const { mine, team, slack, sub, foreign } = await seedWebchat(owner)
    const control = new ActivitySpy()

    // A viewer sees the team conversation but may neither continue it nor edit the agent.
    for (const res of [
      await proposals(app(control, viewer), team),
      await decideIn(app(control, viewer), team, 'approve')
    ])
      expect(res.statusCode).toBe(403)
    // Another member's own conversation is not theirs to see, so it reads as absent.
    for (const res of [
      await proposals(app(control, member), mine),
      await decideIn(app(control, member), mine, 'approve')
    ])
      expect(res.statusCode).toBe(404)
    // A Slack conversation, a sub-session's page, another agent's conversation and none at all are no webchat conversation of the agent.
    for (const id of [slack, sub, foreign, randomUUID()]) {
      expect((await proposals(app(control), id)).statusCode).toBe(404)
      expect((await decideIn(app(control), id, 'approve')).statusCode).toBe(404)
    }
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })

  it('refuses a proposal of another conversation, one already decided or expired, and keeps one waiting at the limit', async () => {
    await seedAssistant()
    const owner = await makeUser(`proposals-refused-${randomUUID()}`, 'collaborator')
    const { mine } = await seedWebchat(owner)
    const control = new ActivitySpy()
    const running = app(control, owner)

    control.decision = { result: 'not-found', status: null, failure: null }
    expect((await decideIn(running, mine, 'approve', 'proposal-elsewhere')).json()).toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND'
    })
    control.decision = { result: 'already-decided', status: 'denied', failure: null }
    expect((await decideIn(running, mine, 'approve')).json()).toMatchObject({
      statusCode: 409,
      code: 'DRAFT_ALREADY_DECIDED',
      message: 'the proposal was already decided'
    })
    control.decision = { result: 'expired', status: 'expired', failure: null }
    expect((await decideIn(running, mine, 'deny')).json()).toMatchObject({
      statusCode: 409,
      code: 'DRAFT_EXPIRED',
      message: 'the proposal expired; nothing was run'
    })
    const limit = 'bot already has 3 pieces of background work running, the most it runs at once.'
    control.decision = { result: 'busy', status: 'awaiting_review', failure: limit }
    expect((await decideIn(running, mine, 'approve')).json()).toMatchObject({
      statusCode: 409,
      code: 'SUBSESSION_LIMIT',
      message: limit
    })
    // A proposal is denied, not discarded.
    expect((await decideIn(running, mine, 'discard')).statusCode).toBe(400)
    expect(control.writes).toHaveLength(4)
  })

  it('carries a follow-up form, and the follow-up an approval took with its conversation only to whoever may view it', async () => {
    await seedAssistant()
    const owner = await makeUser(`proposals-form-${randomUUID()}`, 'collaborator')
    const editor = await makeUser(`proposals-form-editor-${randomUUID()}`, 'collaborator')
    const { mine } = await seedWebchat(owner)
    const control = new ActivitySpy()
    const form = {
      title: 'The release date',
      doneWhen: 'A date is posted.',
      nextCheck: '2026-10-20T01:00:00.000Z',
      watch: 'https://github.com/example-org/example-repo/issues/4'
    }
    const base = proposalIn('proposal-1', 'webchat', 'conv-mine')
    control.conversationDrafts = [{ ...base, text: form.title, proposal: { ...base.proposal!, followUp: form } }]
    const listed = await proposals(app(control, owner), mine)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().proposals).toEqual([expect.objectContaining({ task: form.title, followUp: form })])

    control.decision = {
      result: 'decided',
      status: 'succeeded',
      failure: null,
      followUp: { id: 'item-taken', parentSessionId: mine }
    }
    const approved = await decideIn(app(control, owner), mine, 'approve')
    expect(approved.statusCode, approved.body).toBe(200)
    expect(approved.json()).toEqual({
      status: 'succeeded',
      failure: null,
      followUp: {
        id: 'item-taken',
        conversation: expect.objectContaining({ sessionId: mine, platform: 'webchat' })
      }
    })
    // An editor who may not view the owner's private conversation still learns the follow-up was taken, not where.
    const fromActivity = await decide(app(control, editor), 'approve', 'proposal-1')
    expect(fromActivity.statusCode, fromActivity.body).toBe(200)
    expect(fromActivity.json()).toEqual({
      status: 'succeeded',
      failure: null,
      followUp: { id: 'item-taken', conversation: null }
    })
  })

  it('refuses a daemon that cannot narrow proposals to one conversation, before any daemon I/O', async () => {
    await seedAssistant({
      features: [ASSISTANT_ACTIVITY_FEATURE, ASSISTANT_DRAFT_DECISION_FEATURE, ASSISTANT_SUBSESSION_PANEL_FEATURE]
    })
    const owner = await makeUser(`proposals-old-${randomUUID()}`, 'collaborator')
    const { mine } = await seedWebchat(owner)
    const control = new ActivitySpy()
    for (const res of [
      await proposals(app(control, owner), mine),
      await decideIn(app(control, owner), mine, 'approve')
    ])
      expect(res.json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })
})

describe('the Activity of an agent outside assistant mode', () => {
  const EVERY_AGENT = [...CAPABILITIES.features, ACTIVITY_EVERY_AGENT_V1_FEATURE]

  it('serves its sub-sessions, drafts and permission requests on a daemon that serves every agent’s', async () => {
    await seedAssistant({ enabled: false, features: EVERY_AGENT })
    const { team, teamChild } = await seedConversations()
    const editor = await makeUser(`every-agent-editor-${randomUUID()}`, 'collaborator')
    await new PgUserRepo(prisma).updateProfile(editor, { displayName: 'Grace' })
    const control = new ActivitySpy()
    control.subsessions = [
      { sessionId: teamChild, parentSessionId: team, state: 'open', createdAt: '2026-10-09T09:00:00.000Z' }
    ]
    control.permissions = [
      {
        requestId: randomUUID(),
        sessionId: teamChild,
        parentSessionId: team,
        tool: 'Write src/app.ts',
        createdAt: '2026-10-09T09:00:00.000Z',
        expiresAt: '2026-10-09T21:00:00.000Z'
      }
    ]
    const running = app(control, editor)

    const all = await get(running, '/subsessions')
    expect(all.statusCode, all.body).toBe(200)
    expect(all.json().subsessions).toEqual([expect.objectContaining({ sessionId: teamChild, canStop: true })])
    const narrowed = await get(running, `/subsessions?parentSessionId=${team}`)
    expect(narrowed.json().subsessions).toEqual([expect.objectContaining({ sessionId: teamChild, canStop: true })])
    const drafts = await get(running, '/drafts')
    expect(drafts.statusCode, drafts.body).toBe(200)
    expect(drafts.json()).toMatchObject({
      drafts: [{ id: 'draft-1' }],
      permissionRequests: [{ tool: 'Write src/app.ts', subsession: { sessionId: teamChild } }]
    })
    expect((await stop(running, teamChild)).json()).toEqual({ result: 'stopped' })
    expect((await decide(running, 'approve')).json()).toEqual({ status: 'succeeded', failure: null })

    // Proposals are assistant mode's, so its daemon is not asked for them.
    expect(control.reads).toEqual([
      { agentId: AGENT, operation: 'subsessions', limit: 50 },
      { agentId: AGENT, operation: 'subsessions', limit: 50, parent: { sessionId: team } },
      { agentId: AGENT, operation: 'drafts', limit: 50, proposals: false, permissions: true }
    ])
    const actor = { userId: editor, name: 'Grace' }
    expect(control.writes).toEqual([
      { agentId: AGENT, operation: 'stop-subsession', sessionId: teamChild, actor },
      { agentId: AGENT, operation: 'decide-draft', draftId: 'draft-1', choice: 'approve', decider: actor }
    ])
  })

  it('keeps items and a conversation’s proposals assistant mode’s, before any daemon I/O', async () => {
    await seedAssistant({ enabled: false, features: EVERY_AGENT })
    const owner = await makeUser(`every-agent-owner-${randomUUID()}`, 'collaborator')
    const { mine } = await seedWebchat(owner)
    const control = new ActivitySpy()
    for (const res of [
      await get(app(control), '/items'),
      await get(app(control), '/items/item-1'),
      await del(app(control), '/items/item-1'),
      await proposals(app(control, owner), mine),
      await decideIn(app(control, owner), mine, 'approve')
    ])
      expect(res.json()).toMatchObject({ statusCode: 409, code: 'ASSISTANT_MODE_OFF' })
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })

  it('refuses every section as before on a daemon that serves only assistant mode’s, before any daemon I/O', async () => {
    await seedAssistant({ enabled: false })
    const { team, teamChild } = await seedConversations()
    const control = new ActivitySpy()
    for (const res of [
      await get(app(control), '/subsessions'),
      await get(app(control), `/subsessions?parentSessionId=${team}`),
      await get(app(control), '/drafts'),
      await stop(app(control), teamChild),
      await decide(app(control), 'approve')
    ])
      expect(res.json()).toMatchObject({ statusCode: 409, code: 'ASSISTANT_MODE_OFF' })
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })

  it('checks who may read, stop and decide exactly as in assistant mode', async () => {
    await seedAssistant({ enabled: false, features: EVERY_AGENT })
    const { team, teamChild, dmChild } = await seedConversations()
    const control = new ActivitySpy()
    control.subsessions = [
      { sessionId: teamChild, parentSessionId: team, state: 'open', createdAt: '2026-10-09T09:00:00.000Z' }
    ]
    const viewer = await makeUser(`every-agent-viewer-${randomUUID()}`, 'viewer')
    const asViewer = app(control, viewer)
    expect((await get(asViewer, '/subsessions')).json().subsessions).toEqual([
      expect.objectContaining({ sessionId: teamChild, canStop: false })
    ])
    for (const res of [
      await get(asViewer, '/drafts'),
      await decide(asViewer, 'approve'),
      await stop(asViewer, teamChild)
    ])
      expect(res.statusCode).toBe(403)
    // The owner's DM sub-session is not a member's to see.
    const member = await makeUser(`every-agent-member-${randomUUID()}`, 'collaborator')
    expect((await stop(app(control, member), dmChild)).statusCode).toBe(404)
    expect(control.writes).toEqual([])

    await prisma.agent.update({
      where: { id: AGENT },
      data: { visibility: 'restricted', sharedWith: [DEFAULT_OWNER_ID] }
    })
    control.reads = []
    for (const res of [
      await get(app(control, member), '/subsessions'),
      await get(app(control, member), '/drafts'),
      await stop(app(control, member), teamChild),
      await decide(app(control, member), 'approve')
    ])
      expect(res.statusCode).toBe(404)
    expect(control.reads).toEqual([])
    expect(control.writes).toEqual([])
  })
})

describe('a getting-to-know task of a channel the bot just joined', () => {
  // assistant-mode.md §5.13: the place's long session is opened only by the getting-to-know task's report, so while it runs it has no row.
  it('is shown to the channel’s members while it runs, and to no one else', async () => {
    await seedAssistant({ features: [...CAPABILITIES.features, FOLLOW_UP_TASKS_V1_FEATURE] })
    const member = await makeUser(`getting-to-know-member-${randomUUID()}`, 'collaborator')
    const outsider = await makeUser(`getting-to-know-outsider-${randomUUID()}`, 'collaborator')
    const repo = new PgSessionRepo(prisma)
    await repo.setExternalAccessEnabled(OrgId(DEFAULT_ORG_ID), 'slack', true)
    const [place, look, waiting] = [randomUUID(), randomUUID(), randomUUID()]
    const reported = (sessionId: string, own: boolean, parent: string | null = place) =>
      repo.recordMilestone({
        sessionId: SessionId(sessionId),
        ...(parent ? { parentSessionId: SessionId(parent) } : {}),
        agentId: AgentId(AGENT),
        phase: 'start',
        platform: 'slack',
        channel: 'C0EXAMPLE',
        channelName: 'release',
        ...(parent ? { thread: `${SUBSESSION_COORDINATE_PREFIX}check-look-1` } : {}),
        at: new Date(),
        // Reported as the channel's own, as the daemon does with no long session to inherit from; else waiting to inherit.
        ...(own
          ? {
              classification: { visibility: 'org' as const, ownerIdentity: null, source: 'default' as const },
              externalCandidate: {
                provider: 'slack',
                resolution: 'settled' as const,
                scope: {
                  realmKey: 'T0EXAMPLE',
                  resourceKind: 'conversation',
                  resourceKey: 'C0EXAMPLE',
                  credentialKind: 'bot',
                  credentialId: randomUUID()
                }
              }
            }
          : { classification: { inherit: true as const } })
      })
    expect((await reported(look, true)).session).toMatchObject({ visibility: 'external', visibilitySource: 'default' })
    expect((await reported(waiting, false)).session).toMatchObject({ visibilitySource: 'inherited_pending' })
    const control = new ActivitySpy()
    const row = (sessionId: string) => ({
      sessionId,
      parentSessionId: place,
      state: 'open' as const,
      createdAt: '2026-10-09T09:00:00.000Z',
      kind: 'follow-up' as const,
      followUp: {
        title: 'Getting to know release',
        doneWhen: null,
        status: 'checking' as const,
        nextCheck: null,
        recentChecks: [],
        gettingToKnow: true
      }
    })
    control.subsessions = [row(look), row(waiting)]
    // The channel's membership, as the platform answers it for each viewer.
    const members = (inChannel: boolean) => ({
      sessionAccessPlugins: [
        {
          provider: 'slack',
          available: true,
          resolve: async (scopes: readonly { id: string; aclRevision: bigint }[]) => ({
            allowedScopes: inChannel ? [...scopes] : [],
            degraded: false
          })
        }
      ]
    })
    const listed = async (userId: string, inChannel: boolean) =>
      (await get(app(control, userId, members(inChannel)), '/subsessions')).json().subsessions
    // With no long session yet, the row names its place from its own session, never by a title.
    const running = await listed(member, true)
    expect(running).toEqual([
      expect.objectContaining({
        sessionId: look,
        visible: true,
        title: 'Getting to know release',
        parent: null,
        place: { platform: 'slack', channelName: 'release' }
      }),
      // A row that waits on a parent with no row is hidden from everyone until that parent lands.
      expect.objectContaining({ sessionId: null, visible: false })
    ])
    expect(running[1]).not.toHaveProperty('place')
    const hidden = await listed(outsider, false)
    expect(hidden).toEqual([
      expect.objectContaining({ sessionId: null, visible: false, title: null }),
      expect.objectContaining({ sessionId: null, visible: false })
    ])
    expect(hidden[0]).not.toHaveProperty('place')

    // Once the report opens the place's long session, the row names it as its conversation instead.
    await reported(place, true, null)
    const [settled] = await listed(member, true)
    expect(settled).toMatchObject({
      sessionId: look,
      parent: { sessionId: place, platform: 'slack', channelName: 'release' }
    })
    expect(settled).not.toHaveProperty('place')
  })
})

describe('a conversation whose agent moved to another daemon', () => {
  const HANDLE = [...CAPABILITIES.features, FOLLOW_UP_TASKS_V1_FEATURE, ASSISTANT_TASK_HANDLE_FEATURE]

  /** The agent now serves from `DAEMON`; its conversation and task were recorded by `holder`. */
  async function seedMoved(holder: string, features = HANDLE) {
    await seedAssistant({ features: HANDLE })
    await seedDaemon(prisma, holder, { capabilities: { ...CAPABILITIES, features } })
    const [team, teamChild] = [randomUUID(), randomUUID()]
    await seedSessionMeta(prisma, team, AGENT, { daemonId: holder, channel: 'C0SUPPORT', thread: 'append:1' })
    await seedSessionMeta(prisma, teamChild, AGENT, {
      daemonId: holder,
      channel: 'C0SUPPORT',
      thread: subsessionThread('1'),
      parentSessionId: team
    })
    return { team, teamChild }
  }

  it('reads its tasks and one task from the daemon holding it, with the mode the agent has, and offers no Stop', async () => {
    const { team, teamChild } = await seedMoved(HOLDER)
    const control = new ActivitySpy()
    control.reader = HOLDER
    control.subsessions = [
      { sessionId: teamChild, parentSessionId: team, state: 'open', createdAt: '2026-10-09T09:00:00.000Z' }
    ]
    control.task = control.subsessions[0]!

    const listed = await get(app(control), `/subsessions?parentSessionId=${team}`)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().subsessions).toEqual([expect.objectContaining({ sessionId: teamChild, canStop: false })])
    const one = await get(app(control), `/subsessions/${teamChild}`)
    expect(one.statusCode, one.body).toBe(200)
    expect(one.json()).toMatchObject({ sessionId: teamChild, canStop: false })
    const away = { heldElsewhere: { assistantMode: true } }
    expect(control.reads).toEqual([
      { agentId: AGENT, operation: 'subsessions', limit: 50, parent: { sessionId: team }, ...away },
      { agentId: AGENT, operation: 'task', sessionId: teamChild, ...away }
    ])

    // The agent-wide list stays with the daemon serving the agent.
    control.reader = DAEMON
    expect((await get(app(control), '/subsessions')).statusCode).toBe(200)
  })

  it('answers offline or too old for a holder that cannot be read, never a serving daemon’s empty list', async () => {
    const gone = randomUUID()
    const { team } = await seedMoved(gone)
    const control = new ActivitySpy()
    const offline = await get(app(control), `/subsessions?parentSessionId=${team}`)
    expect(offline.json()).toMatchObject({ statusCode: 503, code: 'DAEMON_OFFLINE' })

    await seedDaemon(prisma, HOLDER, { capabilities: { ...CAPABILITIES, features: [ASSISTANT_ACTIVITY_FEATURE] } })
    await prisma.sessionMeta.update({ where: { id: team }, data: { daemonId: HOLDER } })
    const refused = await get(app(control), `/subsessions?parentSessionId=${team}`)
    expect(refused.json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    expect(control.reads).toEqual([])
  })
})
