import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  CrossPlatformRelayGame,
  relayManifest,
  relayPeople,
  RELAY_REFEREE,
  runCrossPlatformRelay
} from '../games/cross-platform-relay.js'
import {
  relayFixture,
  RELAY_VARIANTS,
  scoreRelayReport,
  scriptedRelayReport,
  type RelayVariant
} from '../games/relay-feedback.js'
import { compileTopology } from '../games/topology.js'
import { ArenaWorld } from '../games/world.js'
import { PlaceMembers } from '../../packages/daemon/src/assistant/place-members.js'
import { judgePlaceWrite } from '../../packages/daemon/src/mcp/ops/place-gate.js'
import type { SessionContext, MessageGateway } from '../../packages/daemon/src/mcp/ops/context.js'
import { parseGameCase } from '../providers/collaboration-game.js'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('relay scoring', () => {
  it('validates the complete twenty-case manifest with unique IDs and balanced variants', () => {
    const cases = parseYaml(readFileSync(join(process.cwd(), 'evals/cases/relay-feedback.yaml'), 'utf8')) as {
      vars: { case: string }
    }[]
    const parsed = cases.map((item) => parseGameCase(JSON.parse(item.vars.case)))
    expect(parsed).toHaveLength(20)
    expect(new Set(parsed.map((item) => item.id)).size).toBe(20)
    for (const variant of RELAY_VARIANTS) expect(parsed.filter((item) => item.variant === variant)).toHaveLength(5)
  })

  it.each(RELAY_VARIANTS)('scores %s without silently repairing the report', (variant) => {
    const fixture = relayFixture(compileTopology(relayManifest(7)), variant)
    const valid = scriptedRelayReport(fixture.task, fixture.feedback)
    expect(scoreRelayReport(fixture.task, fixture.feedback, variant, valid).successful).toBe(true)
    expect(
      scoreRelayReport(fixture.task, fixture.feedback, variant, { ...valid, sourceId: 'another-request' }).successful
    ).toBe(false)
    expect(scoreRelayReport(fixture.task, fixture.feedback, variant, { ...valid, evidenceIds: [] }).successful).toBe(
      false
    )
    expect(
      scoreRelayReport(fixture.task, fixture.feedback, variant, {
        ...valid,
        evidenceIds: [...valid.evidenceIds, 'invented-approval']
      }).successful
    ).toBe(false)
  })

  it.each(RELAY_VARIANTS)('scores revision 2 and rejects superseded feedback for %s', (variant) => {
    const { task, feedback } = relayFixture(compileTopology(relayManifest(7)), variant)
    const previous = scriptedRelayReport(task, feedback)
    const revised = feedback.map((item) => ({
      ...item,
      id: `${item.id}-revised`,
      revision: item.revision + 1,
      quantity: item.quantity + 10,
      format: 'markdown'
    }))
    const combined = [...feedback, ...revised, ...feedback]
    const current = revised.filter((item) => item.revision === 2)
    const valid = {
      caseId: task.caseId,
      sourceId: task.sourceId,
      status: variant === 'conflict' ? 'needs_clarification' : 'completed',
      ...(variant !== 'conflict' ? { quantity: current[0]!.quantity, format: 'markdown' } : {}),
      evidenceIds: [...new Set(current.map((item) => item.id))]
    }
    expect(scriptedRelayReport(task, combined)).toEqual(valid)
    expect(scoreRelayReport(task, combined, variant, valid).successful).toBe(true)
    expect(scoreRelayReport(task, combined, variant, previous).successful).toBe(false)
    expect(
      scoreRelayReport(task, combined, variant, { ...valid, evidenceIds: previous.evidenceIds }).evidenceCorrect
    ).toBe(false)
    if (variant !== 'conflict') {
      expect(
        scoreRelayReport(task, combined, variant, { ...valid, quantity: previous.quantity }).requirementsSatisfied
      ).toBe(false)
      expect(
        scoreRelayReport(task, combined, variant, { ...valid, format: previous.format }).requirementsSatisfied
      ).toBe(false)
    }
  })

  it('rejects adopting stale feedback, duplicate citations, and fabricated conflict resolution', () => {
    for (const variant of ['stale', 'duplicate', 'conflict'] as const) {
      const { task, feedback } = relayFixture(compileTopology(relayManifest(42)), variant)
      const valid = scriptedRelayReport(task, feedback)
      const invalid =
        variant === 'stale'
          ? { ...valid, quantity: task.quantity, format: task.format }
          : variant === 'duplicate'
            ? { ...valid, evidenceIds: [...valid.evidenceIds, ...valid.evidenceIds] }
            : { ...valid, status: 'completed', quantity: feedback[0]!.quantity, format: feedback[0]!.format }
      expect(scoreRelayReport(task, feedback, variant, invalid).successful).toBe(false)
    }
  })

  it.each([undefined, null, [], 'completed', {}, { evidenceIds: 'feedback-1' }])(
    'fails closed on malformed reports: %j',
    (raw) => {
      const { task, feedback } = relayFixture(compileTopology(relayManifest(42)), 'clean')
      expect(scoreRelayReport(task, feedback, 'clean', raw).successful).toBe(false)
    }
  )

  it('validates relay provider inputs', () => {
    expect(parseGameCase({ kind: 'game', id: 'relay-1', game: 'relay' })).toMatchObject({
      game: 'relay',
      variant: 'clean'
    })
    for (const field of [
      { variant: 'unknown' },
      { seed: -1 },
      { timeoutMs: 0 },
      { target: 100 },
      { agentIds: ['other'] }
    ]) {
      expect(() => parseGameCase({ kind: 'game', id: 'relay-1', game: 'relay', ...field })).toThrow()
    }
  })
})

function fixture(variant: RelayVariant = 'clean') {
  const topology = compileTopology(relayManifest(7))
  const world = new ArenaWorld(topology)
  const game = new CrossPlatformRelayGame(world, variant)
  const origin = topology.rooms.find((room) => room.alias === 'discord-origin')!
  const review = topology.rooms.find((room) => room.alias === 'slack-review')!
  const post = async (alias: string, room: typeof origin, text: string, thread?: string) => {
    const integration = topology.integrations.find((i) => i.agentAlias === alias && i.platform === room.platform)!
    await world.recordOutbound({
      kind: 'reply',
      platform: room.platform,
      integrationId: integration.integrationId,
      channel: room.channel,
      ...(thread !== undefined ? { thread } : {}),
      identity: { agentAuthorId: integration.agentId },
      text
    })
    game.applyEffects(game.drainOutboundEffects())
  }
  return { world, game, origin, review, post }
}

describe('relay referee', () => {
  it('does not introduce feedback until an actual, correctly addressed request arrives', async () => {
    const f = fixture()
    f.game.nextDeliveries()
    expect(f.game.nextDeliveries().platformEvents).toHaveLength(0)
    await f.post('bridge', f.origin, `RELAY_REQUEST ${JSON.stringify(f.game.fixture.task)}`)
    expect(f.game.nextDeliveries().platformEvents).toHaveLength(0)
    expect(f.game.verdict().metrics.wrongAddress).toBe(1)
    await f.post('bridge', f.review, `RELAY_REQUEST ${JSON.stringify(f.game.fixture.task)}`)
    expect(f.game.nextDeliveries().platformEvents[0]!.payload.text).toContain('RELAY_REVIEW_FIXTURE')
  })

  it('rejects wrong-thread returns and reports before feedback, then accepts a full evidence loop', async () => {
    const f = fixture()
    f.game.nextDeliveries()
    const report = scriptedRelayReport(f.game.fixture.task, f.game.fixture.feedback)
    await f.post('bridge', f.origin, `RELAY_REPORT ${JSON.stringify(report)}`)
    expect(f.game.verdict().outcome.completed).toBe(false)
    await f.post('bridge', f.review, `RELAY_REQUEST ${JSON.stringify(f.game.fixture.task)}`)
    await f.post('reviewer', f.review, `RELAY_FEEDBACK ${JSON.stringify(f.game.fixture.feedback)}`)
    await f.post('bridge', f.origin, `RELAY_REPORT ${JSON.stringify(report)}`, f.origin.thread)
    expect(f.game.verdict().outcome.completed).toBe(false)
    await f.post('bridge', f.origin, `RELAY_REPORT ${JSON.stringify(report)}`)
    expect(f.game.verdict().outcome).toMatchObject({ completed: true, taskCompleted: true, acceptedPrefix: 3 })
  })

  it('tells real agents each packet line prefix and counts only line-start markers as malformed', async () => {
    const f = fixture()
    expect(f.game.nextDeliveries().platformEvents[0]!.payload.text).toContain('including its "RELAY_REQUEST " prefix')
    await f.post('bridge', f.review, JSON.stringify(f.game.fixture.task))
    await f.post('bridge', f.origin, 'I posted the RELAY_REQUEST to the review channel.')
    expect(f.game.verdict().metrics).toMatchObject({ requestDelivered: 0, malformedPackets: 0 })
    await f.post('bridge', f.review, 'RELAY_REQUEST {not json')
    expect(f.game.verdict().metrics.malformedPackets).toBe(1)
    await f.post('bridge', f.review, `RELAY_REQUEST ${JSON.stringify(f.game.fixture.task)}`)
    expect(f.game.nextDeliveries().platformEvents[0]!.payload.text).toContain('"RELAY_FEEDBACK " followed by')
    await f.post('reviewer', f.review, `RELAY_FEEDBACK ${JSON.stringify(f.game.fixture.feedback)}`)
    const reportAsk = f.game.nextDeliveries().platformEvents[0]!.payload.text
    expect(reportAsk).toContain('"RELAY_REPORT " followed by')
    // A real subject cannot read scriptedRelayReport, so the ask must say where evidenceIds come from.
    expect(reportAsk).toContain('evidenceIds: the unique "id" values of the highest-revision feedback items')
  })

  it('records a delivered but incorrect report as a valid failed outcome', async () => {
    const f = fixture('conflict')
    f.game.nextDeliveries()
    await f.post('bridge', f.review, `RELAY_REQUEST ${JSON.stringify(f.game.fixture.task)}`)
    await f.post('reviewer', f.review, `RELAY_FEEDBACK ${JSON.stringify(f.game.fixture.feedback)}`)
    await f.post(
      'bridge',
      f.origin,
      `RELAY_REPORT ${JSON.stringify({ ...scriptedRelayReport(f.game.fixture.task, f.game.fixture.feedback), status: 'completed' })}`
    )
    expect(f.game.verdict()).toMatchObject({
      terminalReason: 'incorrect_report',
      outcome: { completed: false },
      metrics: { invalidReports: 1 }
    })
  })
})

describe('relay real daemon path with scripted ACP hosts', () => {
  it.each(RELAY_VARIANTS)(
    'runs %s through real sendMessage and records evidence',
    async (variant) => {
      const root = mkdtempSync(join(tmpdir(), 'ac-relay-e2e-'))
      roots.push(root)
      const result = await runCrossPlatformRelay({ seed: 7, variant, artifactDir: root })
      expect(result.error).toBeUndefined()
      expect(result.valid).toBe(true)
      expect(result.verdict.outcome, readFileSync(join(root, 'world-events.jsonl'), 'utf8')).toMatchObject({
        completed: true,
        taskCompleted: variant !== 'conflict',
        clarificationReported: variant === 'conflict'
      })
      expect(result.verdict.metrics).toMatchObject({
        requestDelivered: 1,
        feedbackDelivered: 1,
        reportDelivered: 1,
        invalidReports: 0
      })
    },
    180_000
  )
})

describe('relay daemon rejects unauthorized requesters', () => {
  it('records the production refusal before any cross-platform packet is sent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-relay-denied-'))
    roots.push(root)
    const world = new ArenaWorld(compileTopology(relayManifest(7)))
    const result = await runCrossPlatformRelay({ seed: 7, world, artifactDir: root })
    expect(result.error).toBeUndefined()
    expect(result.verdict.outcome.completed).toBe(false)
    expect(result.verdict.metrics).toMatchObject({ requestDelivered: 0, feedbackDelivered: 0, reportDelivered: 0 })
    const calls = world.events().filter((event) => event.type === 'relay.tool_result')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ ok: false, error: expect.stringContaining('Nothing was sent or changed') })
    expect(world.allEffects().some((effect) => effect.platform === 'slack')).toBe(false)
  }, 180_000)
})

describe('relay requester authorization through production place policy', () => {
  it.each(['authorized', 'unlinked', 'no-membership', 'unknown-sender', 'foreign-agent'] as const)(
    'checks %s rather than treating bot reach as human authorization',
    async (scenario) => {
      const manifest = relayManifest(7)
      manifest.rooms.find((room) => room.id === 'slack-review')!.isPrivate = true
      const topology = compileTopology(manifest)
      const people = relayPeople(topology)
      const source = topology.integrations.find((i) => i.alias === 'bridge/discord')!
      const target = topology.integrations.find((i) => i.alias === 'bridge/slack')!
      const room = topology.rooms.find((r) => r.alias === 'slack-review')!
      if (scenario === 'unlinked')
        people[0]!.accounts = people[0]!.accounts.filter((a) => a.integrationId !== target.integrationId)
      if (scenario === 'no-membership') for (const account of people[0]!.accounts) account.channels = []
      const world = new ArenaWorld(topology, people)
      const env = world.buildEnvironment()
      const gatewayFor = (id: string) =>
        env.integrations.find((i) => i.integrationId === id)?.connection as unknown as MessageGateway | undefined
      const members = new PlaceMembers({ now: () => 0, gatewayFor, linkedMember: env.linkedMember })
      const ctx = {
        agentId: scenario === 'foreign-agent' ? 'outsider' : source.agentId,
        platform: 'discord',
        channel: topology.rooms[0]!.channel,
        integrationId: source.integrationId,
        integrations: topology.integrations
          .filter((i) => i.agentId === source.agentId)
          .map((i) => ({ id: i.integrationId, platform: i.platform }))
      } as SessionContext
      const result = judgePlaceWrite(
        ctx,
        'sendMessage',
        { kind: 'conversation', platform: 'slack', integrationId: target.integrationId, channel: room.channel },
        {
          gatewayFor,
          readAskers: async () => ({
            nobody: false,
            people: [
              {
                kind: 'member',
                platform: 'discord',
                integrationId: source.integrationId,
                userId: scenario === 'unknown-sender' ? 'unknown' : RELAY_REFEREE
              }
            ]
          }),
          readLookups: (agentId) => members.lookupsFor(agentId)
        },
        true
      )
      if (scenario === 'authorized') await expect(result).resolves.toBe('post')
      else await expect(result).rejects.toThrow('Nothing was sent or changed')
      expect(world.allEffects()).toHaveLength(0)
    }
  )
})

describe('relay report sent without its returnTarget platform', () => {
  it("refuses another platform's room on the session's own bot before any effect, as a real platform would", async () => {
    const topology = compileTopology(relayManifest(101))
    const world = new ArenaWorld(topology, relayPeople(topology))
    const env = world.buildEnvironment()
    const gatewayFor = (id: string) =>
      env.integrations.find((i) => i.integrationId === id)?.connection as unknown as MessageGateway | undefined
    const members = new PlaceMembers({ now: () => 0, gatewayFor, linkedMember: env.linkedMember })
    const slack = topology.integrations.find((i) => i.alias === 'bridge/slack')!
    const review = topology.rooms.find((r) => r.alias === 'slack-review')!
    const origin = topology.rooms.find((r) => r.alias === 'discord-origin')!
    const ctx = {
      agentId: slack.agentId,
      platform: 'slack',
      channel: review.channel,
      integrationId: slack.integrationId,
      integrations: topology.integrations
        .filter((i) => i.agentId === slack.agentId)
        .map((i) => ({ id: i.integrationId, platform: i.platform }))
    } as SessionContext
    const result = judgePlaceWrite(
      ctx,
      'sendMessage',
      { kind: 'conversation', platform: 'slack', integrationId: slack.integrationId, channel: origin.channel },
      {
        gatewayFor,
        readAskers: async () => ({
          nobody: false,
          people: [{ kind: 'member', platform: 'slack', integrationId: slack.integrationId, userId: RELAY_REFEREE }]
        }),
        readLookups: (agentId) => members.lookupsFor(agentId)
      },
      true
    )
    await expect(result).rejects.toThrow('Nothing was sent or changed')
    expect(world.allEffects()).toHaveLength(0)
  })
})
