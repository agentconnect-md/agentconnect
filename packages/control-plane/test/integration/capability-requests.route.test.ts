import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CAPABILITY_REQUESTS_FEATURE,
  type CapabilityForward,
  type CapabilityReopened,
  type CapabilityRequestReq,
  type SessionCapabilitySettled
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import type { ControlSender } from '../../src/orchestrator/outbound.js'
import { DEFAULT_ORG_ID, DEFAULT_ORG_SLUG } from '../../prisma/seed.js'
import { CapabilityRequestService } from '../../src/capability/capability-request.service.js'
import { systemClock } from '../../src/domain/clock.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import { PgAgentRepo } from '../../src/persistence/repositories/agent.repo.js'
import { PgIntegrationRepo } from '../../src/persistence/repositories/integration.repo.js'
import { PgCapabilityRequestRepo } from '../../src/persistence/repositories/capability-request.repo.js'
import { PgMcpProviderRepo } from '../../src/persistence/repositories/mcp.repo.js'
import { PgOrgRepo } from '../../src/persistence/repositories/org.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd7d7d7d7-dddd-4ddd-8ddd-dddddddddddd'

let running: HttpApp[] = []
afterEach(async () => {
  for (const app of running) await app.close()
  running = []
})

async function member(role: 'collaborator' | 'viewer', name: string): Promise<string> {
  const email = `${randomUUID()}@example.test`
  const users = new PgUserRepo(prisma)
  const { userId } = await users.provisionOidcUser({ oidcSubject: email, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  await prisma.user.update({ where: { id: userId }, data: { displayName: name } })
  return userId
}

function service(sent: {
  reopened: CapabilityReopened[]
  forwarded: CapabilityForward[]
  settled?: SessionCapabilitySettled[]
}) {
  return new CapabilityRequestService({
    clock: systemClock,
    requests: new PgCapabilityRequestRepo(prisma),
    agents: new PgAgentRepo(prisma),
    mcpProviders: new PgMcpProviderRepo(prisma),
    skillSources: { getByName: async () => null },
    orgs: new PgOrgRepo(prisma),
    facts: {
      // A chat integration is read from its real row; every other kind keeps the fixed answer.
      load: async (agent, asked) =>
        asked.kind === 'connection' && asked.want.type === 'chat-integration'
          ? {
              integrationConnected: (await new PgIntegrationRepo(prisma).activeForAgents([agent.id])).some(
                (i) => i.platform === (asked.want as { platform: string }).platform
              )
            }
          : { mcpProvider: { providerId: null, connected: false, headerPresent: false } },
      unknownTarget: async () => undefined
    },
    webAppUrl: 'https://console.example.test',
    placement: { dispatchDaemon: async () => DAEMON as never },
    daemon: () => ({ state: 'READY', capabilities: { features: [CAPABILITY_REQUESTS_FEATURE] } }),
    sendSettled: async (_d, _o, wake) => {
      sent.settled?.push(wake)
      return { accepted: true }
    },
    sendReopened: async (_d, _o, frame) => void sent.reopened.push(frame),
    sendForward: async (_d, _o, frame) => {
      sent.forwarded.push(frame)
      return { delivered: true }
    },
    log: { debug: () => undefined, warn: () => undefined }
  })
}

const ask = (agentId: string, want: Record<string, unknown>): CapabilityRequestReq => ({
  agentId,
  sessionId: 's1',
  sessionKey: 'slack:C1:1.0',
  ask: { kind: 'agent-settings', want } as CapabilityRequestReq['ask'],
  reason: 'the task needs a stronger model',
  askers: {
    people: [{ kind: 'member', platform: 'slack', integrationId: 'i-1', userId: 'U1', name: 'Ana' }],
    nobody: false
  },
  platform: 'slack',
  placeLabel: '#bugs'
})

describe('capability request routes', () => {
  it('completes a chat integration request when the integration is created, and wakes the conversation that asked', async () => {
    await seedDaemon(prisma, DAEMON, {
      capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [] }
    })
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON, runtime: 'claude-acp' })
    const sent = { reopened: [], forwarded: [], settled: [] as SessionCapabilitySettled[] }
    const capabilityRequests = service(sent)
    capabilityRequests.start()
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const asked = await capabilityRequests.request(agent, {
      ...ask(agentId, {}),
      ask: { kind: 'connection', want: { type: 'chat-integration', platform: 'slack' } }
    })
    const id = asked.requestId!
    const control = { integrationUpsert: async () => undefined } as unknown as ControlSender
    const app = buildHttpApp(prisma, undefined, undefined, control, { capabilityRequests })
    running.push(app)

    // Looking again before anything is connected settles nothing.
    const early = await app.app.inject({ method: 'POST', url: `${ORG}/capability-requests/${id}/recheck` })
    expect(early.statusCode, early.body).toBe(200)
    expect(early.json()).toMatchObject({ status: 'open' })

    const created = await app.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { name: 'bugrepro-bot', platform: 'slack', agentId, slack: { botToken: 'xoxb-1', appToken: 'xapp-1' } }
    })
    expect(created.statusCode, created.body).toBe(201)

    await vi.waitFor(async () => {
      await capabilityRequests.settle()
      expect(sent.settled).toEqual([expect.objectContaining({ requestId: id, status: 'completed' })])
    })
    const page = await app.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${id}` })
    expect(page.json()).toMatchObject({ status: 'completed', current: { connected: true } })
    capabilityRequests.stop()
  })

  it('completes a satisfied request on recheck when its trigger was missed', async () => {
    await seedDaemon(prisma, DAEMON, {
      capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [] }
    })
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON, runtime: 'claude-acp' })
    const capabilityRequests = service({ reopened: [], forwarded: [] })
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const asked = await capabilityRequests.request(agent, {
      ...ask(agentId, {}),
      ask: { kind: 'connection', want: { type: 'chat-integration', platform: 'slack' } }
    })
    // Built without the service, so the create below reaches no trigger.
    const silent = buildHttpApp(prisma, undefined, undefined, {
      integrationUpsert: async () => undefined
    } as unknown as ControlSender)
    const app = buildHttpApp(prisma, undefined, undefined, undefined, { capabilityRequests })
    running.push(silent, app)
    const created = await silent.app.inject({
      method: 'POST',
      url: `${ORG}/integrations`,
      payload: { name: 'bugrepro-bot', platform: 'slack', agentId, slack: { botToken: 'xoxb-1', appToken: 'xapp-1' } }
    })
    expect(created.statusCode, created.body).toBe(201)
    const url = `${ORG}/capability-requests/${asked.requestId!}`
    expect((await app.app.inject({ method: 'GET', url })).json()).toMatchObject({ status: 'open' })
    const checked = await app.app.inject({ method: 'POST', url: `${url}/recheck` })
    expect(checked.statusCode, checked.body).toBe(200)
    expect(checked.json()).toMatchObject({ status: 'completed', settledBy: null })
  })

  it('shows a request to whoever sees the agent and lets only an editor settle, decline and reopen it', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON, runtime: 'claude-acp' })
    const editor = await member('collaborator', 'Ana')
    const viewer = await member('viewer', 'Vic')
    const sent = { reopened: [] as CapabilityReopened[], forwarded: [] as CapabilityForward[] }
    const capabilityRequests = service(sent)
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const asked = await capabilityRequests.request(agent, ask(agentId, { permissionMode: 'bypassPermissions' }))
    expect(asked.status).toBe('pending')
    const id = asked.requestId!

    const asViewer = buildHttpApp(prisma, { DEFAULT_OWNER_ID: viewer }, undefined, undefined, { capabilityRequests })
    const asEditor = buildHttpApp(prisma, { DEFAULT_OWNER_ID: editor }, undefined, undefined, { capabilityRequests })
    running.push(asViewer, asEditor)

    const page = await asViewer.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${id}` })
    expect(page.statusCode, page.body).toBe(200)
    expect(page.json()).toMatchObject({
      kind: 'agent-settings',
      summary: 'set the permission mode to "bypassPermissions"',
      status: 'open',
      current: { permissionMode: null },
      warnings: [expect.stringContaining('never asks')],
      origins: [{ sessionId: 's1', placeLabel: '#bugs', askers: [{ kind: 'member', name: 'Ana', platform: 'slack' }] }],
      viewer: {
        canComplete: false,
        canDecline: false,
        canForward: true,
        whoCan: expect.arrayContaining([{ userId: editor, name: 'Ana' }])
      }
    })
    const listed = await asViewer.app.inject({
      method: 'GET',
      url: `${ORG}/capability-requests?agentId=${agentId}&status=open`
    })
    expect(listed.json().requests.map((r: { id: string }) => r.id)).toEqual([id])

    const refused = await asViewer.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/decline`,
      payload: {}
    })
    expect(refused.statusCode).toBe(403)

    const forward = await asViewer.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/forward`,
      payload: { userId: editor }
    })
    expect(forward.json()).toEqual({ forwarded: 'dm' })
    expect(sent.forwarded).toEqual([
      expect.objectContaining({ consoleUserId: editor, forwardedBy: 'Vic', requestId: id })
    ])
    // Forwarding to the same person again within the hour sends nothing more.
    const repeated = await asViewer.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/forward`,
      payload: { userId: editor }
    })
    expect(repeated.json()).toEqual({ forwarded: 'dm' })
    expect(sent.forwarded).toHaveLength(1)
    const forwardToViewer = await asViewer.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/forward`,
      payload: { userId: viewer }
    })
    expect(forwardToViewer.statusCode).toBe(400)

    const declined = await asEditor.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/decline`,
      payload: { note: 'too risky' }
    })
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json()).toMatchObject({
      status: 'declined',
      note: 'too risky',
      settledBy: { kind: 'console', name: 'Ana' },
      viewer: { canReopen: true }
    })
    expect(
      (await asEditor.app.inject({ method: 'POST', url: `${ORG}/capability-requests/${id}/decline`, payload: {} }))
        .statusCode
    ).toBe(409)

    const reopened = await asEditor.app.inject({ method: 'POST', url: `${ORG}/capability-requests/${id}/reopen` })
    expect(reopened.json()).toMatchObject({ status: 'open', generation: 2 })
    expect(sent.reopened).toEqual([
      expect.objectContaining({
        requestId: id,
        generation: 2,
        link: `https://console.example.test/${DEFAULT_ORG_SLUG}/requests/${id}`
      })
    ])

    // Only a scheduled-task request takes the task it was saved as.
    const notCron = await asEditor.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${id}/settle`,
      payload: { cronId: randomUUID() }
    })
    expect(notCron.statusCode, notCron.body).toBe(400)
    const settled = await asEditor.app.inject({ method: 'POST', url: `${ORG}/capability-requests/${id}/settle` })
    expect(settled.statusCode, settled.body).toBe(200)
    expect(settled.json()).toMatchObject({ status: 'completed', differs: true, settledBy: { name: 'Ana' } })
    // The save usually completes the request itself, so settling a completed one still answers with it.
    const again = await asEditor.app.inject({ method: 'POST', url: `${ORG}/capability-requests/${id}/settle` })
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json()).toMatchObject({ status: 'completed' })
  })

  it('lets only an editor of the agent complete a scheduled-task request, new or a change (§14.12)', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    const editor = await member('collaborator', 'Ana')
    const chatter = await member('collaborator', 'Cy')
    await seedAgent(prisma, agentId, {
      daemonId: DAEMON,
      runtime: 'claude-acp',
      visibility: 'restricted',
      sharedWith: [editor, chatter]
    })
    await prisma.agent.update({ where: { id: agentId }, data: { chatOnly: [chatter] } })
    const cronId = randomUUID()
    await prisma.cronDef.create({
      data: { id: cronId, orgId: DEFAULT_ORG_ID, agentId, schedule: '0 9 * * *', timezone: 'UTC', trigger: 'old' }
    })
    const capabilityRequests = service({ reopened: [], forwarded: [] })
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const cronAsk = (want: Record<string, unknown>): CapabilityRequestReq => ({
      ...ask(agentId, {}),
      ask: { kind: 'cron', want } as CapabilityRequestReq['ask']
    })
    const asChatter = buildHttpApp(prisma, { DEFAULT_OWNER_ID: chatter }, undefined, undefined, { capabilityRequests })
    const asEditor = buildHttpApp(prisma, { DEFAULT_OWNER_ID: editor }, undefined, undefined, { capabilityRequests })
    running.push(asChatter, asEditor)

    for (const want of [
      { schedule: '0 8 * * *', timezone: 'UTC', trigger: 'post the summary' },
      { cronId, schedule: '0 10 * * *', timezone: 'UTC', trigger: 'post the summary' }
    ]) {
      const asked = await capabilityRequests.request(agent, cronAsk(want))
      expect(asked.status, JSON.stringify(asked)).toBe('pending')
      const id = asked.requestId!
      const page = await asChatter.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${id}` })
      expect(page.statusCode).toBe(200)
      expect(page.json()).toMatchObject({
        status: 'open',
        viewer: { canComplete: false, canDecline: false, canForward: true }
      })
      expect(page.json().viewer.whoCan.map((w: { userId: string }) => w.userId)).not.toContain(chatter)
      const refused = await asChatter.app.inject({
        method: 'POST',
        url: `${ORG}/capability-requests/${id}/settle`,
        payload: {}
      })
      expect(refused.statusCode).toBe(403)
      expect(
        (await asChatter.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${id}` })).json()
      ).toMatchObject({ status: 'open' })
      expect(
        (await asEditor.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${id}` })).json().viewer
      ).toMatchObject({ canComplete: true })
      const settled = await asEditor.app.inject({
        method: 'POST',
        url: `${ORG}/capability-requests/${id}/settle`,
        payload: {}
      })
      expect(settled.statusCode, settled.body).toBe(200)
      expect(settled.json()).toMatchObject({ status: 'completed' })
    }
  })

  it('names a webchat asker by their member name, and an unknown one by no name rather than their id', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON, runtime: 'claude-acp' })
    const editor = await member('collaborator', 'Ana')
    const capabilityRequests = service({ reopened: [], forwarded: [] })
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    // A webchat turn records its console asker without a name.
    const asked = await capabilityRequests.request(agent, {
      ...ask(agentId, { permissionMode: 'bypassPermissions' }),
      sessionKey: 'webchat:c1',
      platform: 'webchat',
      askers: {
        people: [
          { kind: 'console', userId: editor },
          { kind: 'console', userId: 'departed-user' }
        ],
        nobody: false
      }
    })
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: editor }, undefined, undefined, { capabilityRequests })
    running.push(app)
    const page = await app.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${asked.requestId!}` })
    expect(page.statusCode, page.body).toBe(200)
    expect(page.json().origins[0].askers).toEqual([
      { kind: 'console', userId: editor, name: 'Ana', platform: null },
      { kind: 'console', userId: 'departed-user', name: null, platform: null }
    ])
  })

  it('answers 404 for a request on an agent the caller cannot see', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    const owner = await member('collaborator', 'Ana')
    const outsider = await member('collaborator', 'Oz')
    await seedAgent(prisma, agentId, {
      daemonId: DAEMON,
      visibility: 'restricted',
      sharedWith: [owner],
      createdByUserId: owner
    })
    await new PgMcpProviderRepo(prisma).create({
      orgId: OrgId(DEFAULT_ORG_ID),
      name: 'Linear',
      url: 'https://mcp.example.test/linear'
    })
    const capabilityRequests = service({ reopened: [], forwarded: [] })
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const asked = await capabilityRequests.request(agent, {
      ...ask(agentId, {}),
      ask: { kind: 'mcp-server', want: { server: 'Linear' } }
    })
    const asOutsider = buildHttpApp(prisma, { DEFAULT_OWNER_ID: outsider }, undefined, undefined, {
      capabilityRequests
    })
    const asOwner = buildHttpApp(prisma, { DEFAULT_OWNER_ID: owner }, undefined, undefined, { capabilityRequests })
    running.push(asOutsider, asOwner)
    expect(
      (await asOutsider.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${asked.requestId}` })).statusCode
    ).toBe(404)
    expect((await asOutsider.app.inject({ method: 'GET', url: `${ORG}/capability-requests` })).json().requests).toEqual(
      []
    )
    const page = await asOwner.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${asked.requestId}` })
    expect(page.json()).toMatchObject({
      kind: 'mcp-server',
      current: { attached: false, exists: true },
      viewer: { canComplete: true }
    })
  })

  it('lets only an editor of the MCP server complete a request for its header, and forwards to one', async () => {
    await seedDaemon(prisma, DAEMON)
    const agentId = randomUUID()
    await seedAgent(prisma, agentId, { daemonId: DAEMON })
    const keeper = await member('collaborator', 'Kay')
    const other = await member('collaborator', 'Oz')
    await new PgMcpProviderRepo(prisma).create({
      orgId: OrgId(DEFAULT_ORG_ID),
      name: 'Grafana',
      url: 'https://mcp.example.test/grafana',
      visibility: 'restricted',
      sharedWith: [keeper],
      createdByUserId: keeper
    })
    const sent = { reopened: [] as CapabilityReopened[], forwarded: [] as CapabilityForward[] }
    const capabilityRequests = service(sent)
    const agent = (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(agentId)))!
    const asked = await capabilityRequests.request(agent, {
      ...ask(agentId, {}),
      ask: {
        kind: 'secret',
        want: { name: 'X-Api-Key', description: 'the Grafana key', use: { route: 'mcp-header', server: 'Grafana' } }
      }
    })
    expect(asked).toMatchObject({
      status: 'pending',
      summary: 'set the header "X-Api-Key" of the MCP server "Grafana"'
    })
    const asOther = buildHttpApp(prisma, { DEFAULT_OWNER_ID: other }, undefined, undefined, { capabilityRequests })
    const asKeeper = buildHttpApp(prisma, { DEFAULT_OWNER_ID: keeper }, undefined, undefined, { capabilityRequests })
    running.push(asOther, asKeeper)

    const seen = await asOther.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${asked.requestId}` })
    expect(seen.json()).toMatchObject({
      kind: 'secret',
      current: { present: false },
      viewer: {
        canComplete: false,
        canDecline: true,
        missing: expect.stringContaining('"Grafana"'),
        whoCan: expect.arrayContaining([{ userId: keeper, name: 'Kay' }])
      }
    })
    expect(seen.json().viewer.whoCan.map((m: { userId: string }) => m.userId)).not.toContain(other)
    const refused = await asOther.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${asked.requestId}/settle`
    })
    expect(refused.statusCode).toBe(403)
    expect(
      (await asKeeper.app.inject({ method: 'GET', url: `${ORG}/capability-requests/${asked.requestId}` })).json().viewer
        .canComplete
    ).toBe(true)
    const toOther = await asOther.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${asked.requestId}/forward`,
      payload: { userId: other }
    })
    expect(toOther.statusCode).toBe(400)
    const forwarded = await asOther.app.inject({
      method: 'POST',
      url: `${ORG}/capability-requests/${asked.requestId}/forward`,
      payload: { userId: keeper }
    })
    expect(forwarded.json()).toEqual({ forwarded: 'dm' })
    expect(sent.forwarded).toEqual([expect.objectContaining({ consoleUserId: keeper })])
  })
})
