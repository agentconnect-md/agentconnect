// `usage/webchat-voice` → `webchat_voice_usage` → `GET /usage` `voiceInput` (webchat-voice-input.md §5.2).
import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { AnyFrame, WEBCHAT_VOICE_BUDGET_V1_FEATURE, WEBCHAT_VOICE_USAGE_V1_FEATURE } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { seedDaemon, seedAgent } from '../fixtures/seed.js'
import { buildHttpApp } from '../fakes/build-http.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { PgAgentRepo, PgWebchatVoiceUsageRepo } from '../../src/persistence/index.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { handleWebchatVoiceUsage } from '../../src/ws/handlers/index.js'
import { handleProviderCredentials } from '../../src/ws/handlers/provider-credentials.js'
import { AgentMutationGate } from '../../src/orchestrator/agentMutationGate.js'
import type { DaemonConnection } from '../../src/ws/connection.js'
import type { DaemonWsDeps } from '../../src/ws/deps.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const DAEMON = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
const OTHER_DAEMON = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const AGENT = 'a0a0a0a0-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_AGENT = 'b0b0b0b0-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = Date.parse('2026-07-05T12:00:00.000Z')
const DAY = '2026-07-05'
const WINDOW = 'from=2026-07-05T00%3A00%3A00.000Z&to=2026-07-06T00%3A00%3A00.000Z'

let clock = new FakeClock(NOW)

function deps(withStore = true): DaemonWsDeps {
  return {
    agent: new PgAgentRepo(prisma),
    agentMutations: new AgentMutationGate(),
    clock,
    ...(withStore ? { webchatVoiceUsage: new PgWebchatVoiceUsageRepo(prisma) } : {})
  } as unknown as DaemonWsDeps
}

interface Sent {
  reportId?: string
  agentId?: string
  day?: string
  calls?: number
  billedSeconds?: number
  daemonId?: string
  /** The organization the connection was authenticated for; null is an install-wide member, which names it on the frame. */
  connOrgId?: string | null
  frameOrgId?: string
  withStore?: boolean
}

async function report(sent: Sent = {}): Promise<string> {
  const reportId = sent.reportId ?? randomUUID()
  // Decoded as the socket edge decodes it, so the frame contract is exercised too.
  const frame = AnyFrame.parse({
    v: 1,
    id: randomUUID(),
    ts: new Date(NOW).toISOString(),
    type: 'usage/webchat-voice',
    ...(sent.frameOrgId ? { orgId: sent.frameOrgId } : {}),
    payload: {
      reportId,
      agentId: sent.agentId ?? AGENT,
      day: sent.day ?? DAY,
      calls: sent.calls ?? 1,
      billedSeconds: sent.billedSeconds ?? 10
    }
  })
  const conn = {
    daemonId: sent.daemonId ?? DAEMON,
    orgId: sent.connOrgId === undefined ? DEFAULT_ORG_ID : sent.connOrgId
  }
  await handleWebchatVoiceUsage(frame, conn as DaemonConnection, deps(sent.withStore ?? true))
  return reportId
}

const rows = async () =>
  (await prisma.webchatVoiceUsage.findMany({ orderBy: [{ orgId: 'asc' }, { day: 'asc' }] })).map((row) => ({
    orgId: row.orgId,
    day: row.day.toISOString().slice(0, 10),
    calls: row.calls,
    billedSeconds: row.billedSeconds
  }))

async function seed() {
  clock = new FakeClock(NOW)
  await seedDaemon(prisma, DAEMON)
  await seedDaemon(prisma, OTHER_DAEMON)
  await seedAgent(prisma, AGENT, { daemonId: DAEMON })
  await seedAgent(prisma, OTHER_AGENT, { daemonId: OTHER_DAEMON })
}

async function voiceInput(as?: string, window = WINDOW) {
  const { app, close } = buildHttpApp(prisma, as ? { DEFAULT_OWNER_ID: as } : undefined)
  try {
    const res = await app.inject({ method: 'GET', url: `${ORG}/usage?${window}` })
    return { status: res.statusCode, voiceInput: (res.json() as { voiceInput?: unknown }).voiceInput }
  } finally {
    await close()
  }
}

async function member(role?: 'owner' | 'collaborator' | 'viewer'): Promise<string> {
  const users = new PgUserRepo(prisma)
  const email = `voice-usage-${randomUUID()}@example.test`
  const { userId } = await users.provisionOidcUser({
    oidcSubject: `voice-usage-${randomUUID()}`,
    email,
    emailVerified: true
  })
  if (role) await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

describe('the count of webchat voice input (webchat-voice-input.md §5.2)', () => {
  it('adds a report once though it is sent twice', async () => {
    await seed()
    const reportId = await report({ calls: 3, billedSeconds: 41.5 })
    await report({ reportId, calls: 3, billedSeconds: 41.5 })
    // Sent again at the same instant too, as two replicas might receive it.
    const raced = randomUUID()
    await Promise.all([
      report({ reportId: raced, calls: 1, billedSeconds: 2 }),
      report({ reportId: raced, calls: 1, billedSeconds: 2 })
    ])
    expect(await rows()).toEqual([{ orgId: DEFAULT_ORG_ID, day: DAY, calls: 4, billedSeconds: 43.5 }])
    expect(await prisma.webchatVoiceUsageReport.count()).toBe(2)
  })

  it("sums two daemons' reports for one organization and day, and keeps another day apart", async () => {
    await seed()
    await report({ calls: 2, billedSeconds: 30 })
    await report({ daemonId: OTHER_DAEMON, agentId: OTHER_AGENT, calls: 5, billedSeconds: 12.25 })
    await report({ day: '2026-07-04', calls: 1, billedSeconds: 4 })
    expect(await rows()).toEqual([
      { orgId: DEFAULT_ORG_ID, day: '2026-07-04', calls: 1, billedSeconds: 4 },
      { orgId: DEFAULT_ORG_ID, day: DAY, calls: 7, billedSeconds: 42.25 }
    ])
  })

  it('refuses a report for an agent that is not placed on the daemon that sent it, and counts it nowhere', async () => {
    await seed()
    await report({ daemonId: OTHER_DAEMON })
    await report({ agentId: randomUUID() })
    // No store: the feature is not advertised and the frame is ignored.
    await report({ withStore: false })
    expect(await rows()).toEqual([])
    // A refused report is not remembered, so the daemon that does serve the agent can still send under any id.
    expect(await prisma.webchatVoiceUsageReport.count()).toBe(0)
  })

  it('never counts against an organization the sending daemon does not serve', async () => {
    await seed()
    const foreign = await prisma.org.create({ data: { slug: `voice-usage-other-${randomUUID()}` } })
    const foreignDaemon = randomUUID()
    // A daemon of another organization names this organization's agent: the agent is not its to report.
    await report({ daemonId: foreignDaemon, connOrgId: foreign.id })
    // An install-wide member names another organization on the frame for an agent it does serve: the agent is not that organization's.
    await report({ connOrgId: null, frameOrgId: foreign.id })
    expect(await rows()).toEqual([])

    // The same member naming the agent's own organization is counted there, from the Control Plane's record of the agent.
    await report({ connOrgId: null, frameOrgId: DEFAULT_ORG_ID })
    expect(await rows()).toEqual([{ orgId: DEFAULT_ORG_ID, day: DAY, calls: 1, billedSeconds: 10 }])
  })

  it('refuses a report that names an organization, a user or a conversation at the frame edge', () => {
    for (const extra of [{ orgId: DEFAULT_ORG_ID }, { userId: 'u1' }, { conversationId: 'c1' }]) {
      expect(
        AnyFrame.safeParse({
          v: 1,
          id: randomUUID(),
          ts: new Date(NOW).toISOString(),
          type: 'usage/webchat-voice',
          payload: { reportId: randomUUID(), agentId: AGENT, day: DAY, calls: 1, billedSeconds: 1, ...extra }
        }).success
      ).toBe(false)
    }
  })

  it('forgets a report id after a day, and no sooner', async () => {
    await seed()
    const first = await report()
    clock.advance(23 * 60 * 60 * 1000)
    await report()
    expect(await prisma.webchatVoiceUsageReport.count()).toBe(2)
    clock.advance(2 * 60 * 60 * 1000)
    await report()
    expect((await prisma.webchatVoiceUsageReport.findMany()).map((row) => row.id)).not.toContain(first)
    expect(await prisma.webchatVoiceUsageReport.count()).toBe(2)
  })
})

describe("the organization's voice input budget (webchat-voice-input.md §5.2)", () => {
  const HOUR_MS = 3_600_000
  const budget = (orgId = DEFAULT_ORG_ID) =>
    new PgWebchatVoiceUsageRepo(prisma).budget(orgId, new Date(clock.now() - HOUR_MS))

  it("sums the last hour of every daemon's reports for the organization, by when each arrived", async () => {
    await seed()
    expect(await budget()).toEqual({ secondsPerHour: null, usedSeconds: 0 })
    await report({ billedSeconds: 30 })
    await report({ daemonId: OTHER_DAEMON, agentId: OTHER_AGENT, billedSeconds: 12.25 })
    // A report is counted once for the budget too.
    const again = await report({ billedSeconds: 4 })
    await report({ reportId: again, billedSeconds: 4 })
    expect(await budget()).toEqual({ secondsPerHour: null, usedSeconds: 46.25 })
    // The day a report names is the usage page's; the budget goes by the Control Plane's clock at arrival.
    await report({ day: '2026-07-04', billedSeconds: 1 })
    expect((await budget()).usedSeconds).toBe(47.25)
    clock.advance(HOUR_MS - 1)
    expect((await budget()).usedSeconds).toBe(47.25)
    clock.advance(1)
    expect((await budget()).usedSeconds).toBe(0)
  })

  it("reads the organization's own budget, and counts nothing of another organization's use", async () => {
    await seed()
    await report({ billedSeconds: 30 })
    const other = await prisma.org.create({ data: { name: 'Other', slug: 'voice-budget-other' } })
    await prisma.org.update({ where: { id: DEFAULT_ORG_ID }, data: { voiceInputSecondsPerHour: 600 } })
    expect(await budget()).toEqual({ secondsPerHour: 600, usedSeconds: 30 })
    expect(await budget(other.id)).toEqual({ secondsPerHour: null, usedSeconds: 0 })
    await prisma.org.update({ where: { id: DEFAULT_ORG_ID }, data: { voiceInputSecondsPerHour: 0 } })
    expect((await budget()).secondsPerHour).toBe(0)
  })

  it('refuses a voice credential once the reports that arrived use the budget, and serves it again an hour on', async () => {
    await seed()
    await prisma.org.update({ where: { id: DEFAULT_ORG_ID }, data: { voiceInputSecondsPerHour: 10 } })
    const key = { apiKey: 'example-key', endpoint: null, headers: {} }
    const ask = async () => {
      const frame = AnyFrame.parse({
        v: 1,
        id: randomUUID(),
        ts: new Date(NOW).toISOString(),
        type: 'provider-credentials/request',
        payload: { agentId: AGENT, provider: 'openai', purpose: 'webchat-voice' }
      })
      const conn = { daemonId: DAEMON, orgId: DEFAULT_ORG_ID, replyTo: vi.fn(), sendError: vi.fn() }
      const all = { ...deps(), providerKey: { get: async () => key }, config: {} }
      await handleProviderCredentials(frame, conn as unknown as DaemonConnection, all as unknown as DaemonWsDeps)
      return conn
    }
    expect((await ask()).replyTo).toHaveBeenCalledWith(expect.anything(), 'provider-credentials/reply', {
      credentials: key
    })
    // Two daemons' reports make up the hour: no one daemon has used the budget, the organization has.
    await report({ billedSeconds: 6 })
    await report({ daemonId: OTHER_DAEMON, agentId: OTHER_AGENT, billedSeconds: 4 })
    const refused = await ask()
    expect(refused.replyTo).not.toHaveBeenCalled()
    expect(refused.sendError).toHaveBeenCalledWith(expect.any(String), 'RATE_LIMITED', expect.any(String), false)
    clock.advance(HOUR_MS)
    expect((await ask()).replyTo).toHaveBeenCalled()
  })
})

describe('usage/webchat-voice on the daemon socket', () => {
  it('is advertised at register, and a report sent on the socket is added for the agent the daemon serves', async () => {
    const h = buildWsHarness(prisma)
    const token = await h.mintToken(DAEMON, { approved: true })
    const { stub } = h.connect()
    stub.inject('auth', { apiKey: token, daemonId: DAEMON, agentVersion: '1.4.0' }, { id: randomUUID() })
    await stub.expectFrame('auth/ok')
    stub.inject(
      'register',
      {
        host: 'host-1',
        capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true },
        maxAgents: 4,
        localState: { assignments: [], crons: [], leases: [] }
      },
      { id: randomUUID() }
    )
    const registered = await stub.expectFrame('register/ok')
    const { serverFeatures } = registered.payload as { serverFeatures: string[] }
    expect(serverFeatures).toContain(WEBCHAT_VOICE_USAGE_V1_FEATURE)
    // …and that it holds the organization's budget, so a daemon leaves that budget to it.
    expect(serverFeatures).toContain(WEBCHAT_VOICE_BUDGET_V1_FEATURE)
    await seedAgent(prisma, AGENT, { daemonId: DAEMON })

    const payload = { reportId: randomUUID(), agentId: AGENT, day: DAY, calls: 2, billedSeconds: 7.5 }
    stub.inject('usage/webchat-voice', payload)
    // A fire-and-forget EVT: poll for the row, then send the same report again and a second one after it.
    await vi.waitFor(async () => expect(await rows()).toHaveLength(1))
    stub.inject('usage/webchat-voice', payload)
    stub.inject('usage/webchat-voice', { ...payload, reportId: randomUUID(), calls: 1, billedSeconds: 1 })
    await vi.waitFor(async () =>
      expect(await rows()).toEqual([{ orgId: DEFAULT_ORG_ID, day: DAY, calls: 3, billedSeconds: 8.5 }])
    )
  })
})

describe('GET /usage — voiceInput', () => {
  it('serves the organization-wide count to every role that reads usage, by UTC day', async () => {
    await seed()
    await report({ calls: 2, billedSeconds: 30 })
    await report({ daemonId: OTHER_DAEMON, agentId: OTHER_AGENT, calls: 1, billedSeconds: 12.5 })
    await report({ day: '2026-07-03', calls: 9, billedSeconds: 99 })
    const foreign = await prisma.org.create({ data: { slug: `voice-usage-other-${randomUUID()}` } })
    await new PgWebchatVoiceUsageRepo(prisma).add(
      { reportId: randomUUID(), orgId: foreign.id as never, day: DAY, calls: 50, billedSeconds: 500 },
      new Date(NOW)
    )

    const expected = { status: 200, voiceInput: { calls: 3, billedSeconds: 42.5 } }
    expect(await voiceInput()).toEqual(expected)
    for (const role of ['owner', 'collaborator', 'viewer'] as const) {
      expect(await voiceInput(await member(role))).toEqual(expected)
    }
    // A window that starts inside a UTC day counts that day whole, and one that ends before a day leaves it out.
    expect(
      (await voiceInput(undefined, 'from=2026-07-03T18%3A00%3A00.000Z&to=2026-07-05T00%3A00%3A00.000Z')).voiceInput
    ).toEqual({ calls: 9, billedSeconds: 99 })
  })

  it('answers zeros where nothing was dictated', async () => {
    await seed()
    expect(await voiceInput()).toEqual({ status: 200, voiceInput: { calls: 0, billedSeconds: 0 } })
  })

  it('refuses someone who is not a member of the organization, the one role that does not read usage', async () => {
    await seed()
    await report({ calls: 2, billedSeconds: 30 })
    const outsider = await voiceInput(await member())
    expect(outsider.status).toBe(404)
    expect(outsider.voiceInput).toBeUndefined()
  })
})
