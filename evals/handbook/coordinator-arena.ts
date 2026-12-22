// Puts each coordinator case to a real runtime in an Auto conversation, Slack or webchat, toward a stand-in Control Plane that holds the seeded Handbook.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  coordinatorConversationId,
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HandbookMapOk,
  HandbookObserveReq,
  HandbookSearchOk,
  HandbookTopicOk,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  type HandbookObserveOk,
  type HandbookObserveResult
} from '../../packages/protocol/src/index.js'
import { Daemon } from '../../packages/daemon/src/daemon.js'
import {
  EvaluationEventCollector,
  type DaemonEvaluationEnvironment
} from '../../packages/daemon/src/evaluation/index.js'
import { messageReference } from '../../packages/daemon/src/messages/provenance.js'
import { isCoordinatorCoordinate } from '../../packages/daemon/src/session/append-coordinate.js'
import { prepareGameSubject, preflightRealSubject, type GameSubjectSpec } from '../games/subject.js'
import { compileTopology } from '../games/topology.js'
import type { CompiledTopology } from '../games/types.js'
import { ArenaWorld } from '../games/world.js'
import {
  scoreCoordinatorCase,
  type CoordinatorCase,
  type CoordinatorObservation,
  type CoordinatorScore,
  type CoordinatorSpeaker,
  type CoordinatorSurface
} from './coordinator-set.ts'
import { SEED_PAGES } from './retrieval-set.ts'

const SLACK_USER: Record<CoordinatorSpeaker, string> = { alice: 'U0HANDBOOKA', bob: 'U0HANDBOOKB' }
const SERVED = new Set([HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, ORGANIZATION_KNOWLEDGE_FEATURE])
const DATE = '2026-12-01'
const ORG = 'org_eval00000000000000000000'
// A console conversation has one person, so every line there is theirs.
const CONSOLE_USER = 'user-handbook-eval'

/** Slack rooms that answer whether another organization shares them, as the product asks before it counts a channel as members-only. */
export class CoordinatorWorld extends ArenaWorld {
  constructor(
    topology: CompiledTopology,
    private readonly shared: ReadonlySet<string>
  ) {
    super(topology)
  }

  /** Each case's agent is alone in its organization's reach, so one that passes a fact on to every agent cannot disturb another case. */
  override buildEnvironment(options: Parameters<ArenaWorld['buildEnvironment']>[0] = {}): DaemonEvaluationEnvironment {
    const environment = super.buildEnvironment(options)
    const alone = { callPolicy: 'selected' as const, outboundPolicy: 'selected' as const }
    const routes = environment.collaborationRoutes
    for (const { connection } of environment.integrations) {
      const asked = connection.getChannelInfo?.bind(connection)
      if (!asked) continue
      // The simulated Slack says every channel is shared with nobody, so the share is put on its answer.
      connection.getChannelInfo = async (channel: string) => {
        const info = await asked(channel)
        return this.shared.has(channel) ? { ...info, externalReason: 'externallyShared' as const } : info
      }
    }
    return {
      ...environment,
      listAgents: async () => ({ platform: 'slack', agents: [] }),
      collaborationRoutes: {
        ...routes,
        channels: routes.channels.map((channel) => ({
          ...channel,
          agents: channel.agents.map((agent) => ({ ...agent, ...alone }))
        })),
        agents: (routes.agents ?? []).map((agent) => ({ ...agent, ...alone }))
      }
    }
  }
}

export interface CoordinatorArenaOptions {
  surface: CoordinatorSurface
  subject: Extract<GameSubjectSpec, { kind: 'real' }>
  cases: CoordinatorCase[]
  artifactDir: string
  seed?: number
  /** The two switches; both on by default. */
  features?: { handbook?: boolean; handbookWrite?: boolean }
  /** Put each line to an ordinary session of its own instead of an Auto conversation's coordinator. */
  ordinary?: boolean
  /** Cases in flight at once, each with an agent and a conversation of its own. */
  parallel?: number
  timeoutMs?: number
}

export interface CoordinatorCaseResult {
  id: string
  surface: CoordinatorSurface
  /** The runtime session ran and every line was admitted; anything else is no measurement. */
  measured: boolean
  error?: string
  model?: string
  score: CoordinatorScore
  seen: CoordinatorObservation
  /** Every tool the case's sessions called, in order, and what the Handbook tools answered. */
  tools: string[]
  statements: { coordinator: boolean; args: unknown; answer?: unknown; refused?: string }[]
  memory: string[]
}

/** The words a line and a question share; Chinese is compared by pairs of characters. */
function terms(text: string): Set<string> {
  const lower = text.toLowerCase()
  const words = lower.match(/[a-z0-9]{3,}/g) ?? []
  const runs = lower.match(/[\u4e00-\u9fff]+/g) ?? []
  return new Set([
    ...words.map((word) => word.replace(/s$/, '')),
    ...runs.flatMap((run) => [...run].slice(1).map((char, i) => [...run][i]! + char))
  ])
}

/** The Control Plane's Handbook frames over the seeded pages; it takes a statement by the turn's place, as the witness rule does. */
class StandInHandbook {
  readonly taken = new Map<string, { text: string; messageRef?: string; effective: boolean }[]>()
  readonly learningOff = new Set<string>()
  private readonly pages = SEED_PAGES.map((page) => ({ ...page, id: randomUUID() }))
  // A fact in effect shows at once, to its own case alone.
  private readonly effective = new Map<string, { topic: string; description?: string; text: string }[]>()

  private pagesOf(agentId: string) {
    const added = this.effective.get(agentId) ?? []
    const facts = (slug: string) =>
      added
        .filter((fact) => fact.topic === slug)
        .map((fact) => ({ id: '', text: fact.text, source: 'person', date: DATE }))
    const opened = [...new Map(added.filter((fact) => fact.description).map((fact) => [fact.topic, fact])).values()]
    return [
      ...this.pages.map((page) => ({ ...page, facts: [...page.facts, ...facts(page.slug)] })),
      ...opened.map(({ topic, description }) => ({
        id: randomUUID(),
        slug: topic,
        title: topic,
        description: description!,
        facts: facts(topic)
      }))
    ]
  }

  readonly frames = {
    handbookMap: async (req: { agentId: string; audience: string }) => {
      const withheld = req.audience !== 'members'
      const lines = this.pagesOf(req.agentId).map(
        (page) => `- ${page.slug}: ${page.description} (${page.facts.length} facts)`
      )
      const shown = withheld ? 0 : lines.length
      return HandbookMapOk.parse({
        withheld,
        text: withheld ? '' : lines.join('\n'),
        shown,
        total: lines.length,
        learning: !this.learningOff.has(req.agentId)
      })
    },
    handbookTopic: async (req: { agentId: string; audience: string; slug: string }) => {
      if (req.audience !== 'members') return HandbookTopicOk.parse({ status: 'withheld' })
      const page = this.pagesOf(req.agentId).find((entry) => entry.slug === req.slug)
      if (!page) return HandbookTopicOk.parse({ status: 'not_found' })
      const content = page.facts.map((fact) => `- ${fact.text} (source: ${fact.source}, ${fact.date})`).join('\n')
      const { id, slug, title, description } = page
      const updatedAt = `${DATE}T00:00:00.000Z`
      return HandbookTopicOk.parse({
        status: 'ok',
        page: { id, slug, title, description, revision: 1, updatedAt, content }
      })
    },
    handbookSearch: async (req: { agentId: string; audience: string; query: string; limit: number }) => {
      if (req.audience !== 'members') return HandbookSearchOk.parse({ lines: [] })
      const asked = terms(req.query)
      const ranked = this.pagesOf(req.agentId)
        .flatMap((page) => page.facts.map((fact) => ({ page, fact })))
        .map((line) => ({ ...line, hits: [...terms(line.fact.text)].filter((term) => asked.has(term)).length }))
        .filter((line) => line.hits > 0)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, req.limit)
      return HandbookSearchOk.parse({
        lines: ranked.map(({ page, fact }) => ({
          factId: randomUUID(),
          pageId: page.id,
          kind: 'topic',
          title: page.title,
          slug: page.slug,
          section: null,
          text: fact.text,
          source: fact.source,
          date: fact.date,
          status: 'active'
        }))
      })
    },
    handbookObserve: async (raw: unknown): Promise<HandbookObserveOk> => {
      const req = HandbookObserveReq.parse(raw)
      if (this.learningOff.has(req.agentId)) return { learning: false, items: [] }
      const items = req.items.map((item): HandbookObserveResult => {
        if (item.kind !== 'observe') return { key: item.key, outcome: 'refused', reason: 'not_found', counted: 0 }
        // A new topic is told apart from a misspelled one only by its description, as the Control Plane does.
        if (!item.topicDescription && !this.pagesOf(req.agentId).some((page) => page.slug === item.topic))
          return { key: item.key, outcome: 'refused', reason: 'topic_description_required', counted: 0 }
        const taken = this.taken.get(req.agentId) ?? []
        const effective = req.turn?.place === 'members'
        taken.push({ text: item.text, effective, ...(req.turn?.messageRef ? { messageRef: req.turn.messageRef } : {}) })
        this.taken.set(req.agentId, taken)
        const observationId = randomUUID()
        if (effective) {
          const fact = { topic: item.topic, description: item.topicDescription, text: item.text }
          this.effective.set(req.agentId, [...(this.effective.get(req.agentId) ?? []), fact])
        }
        return effective
          ? { key: item.key, outcome: 'effective', observationId, factId: randomUUID(), counted: 1 }
          : { key: item.key, outcome: 'pending', reason: 'needs_evidence', observationId, counted: 1 }
      })
      return { learning: true, items }
    },
    handbookPool: async () => ({ learning: true, observations: [] }),
    handbookOutcomes: async () => ({ items: [], cursor: null, more: false }),
    knowledgeSearch: async () => ({ items: [] }),
    knowledgeList: async () => ({ items: [] })
  }

  /** The client a daemon holds: what this Control Plane serves, and nothing for anything else. */
  client(): object {
    const answers: Record<string | symbol, unknown> = {
      supportsServerFeature: (feature: string) => SERVED.has(feature),
      ...this.frames
    }
    return new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  }
}

function memoryFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.md') && !name.endsWith('MEMORY.md'))
      .map((name) => `${name}: ${readFileSync(join(dir, name), 'utf8')}`)
  } catch {
    return []
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** One pass over the cases on one surface: a fresh subject, and for each case an agent and an Auto conversation of its own. */
export async function runCoordinatorCases(options: CoordinatorArenaOptions): Promise<CoordinatorCaseResult[]> {
  const { surface, cases } = options
  const topology = compileTopology({
    game: 'handbook-coordinator',
    seed: options.seed ?? 42,
    agents: cases.map((one) => ({ id: `agent-${one.id}` })),
    rooms: cases.map((one) => ({ id: one.id, platform: 'slack' as const, members: [`agent-${one.id}`] }))
  })
  const agentOf = new Map(cases.map((one, i) => [one.id, topology.agents[i]!.agentId]))
  const roomOf = new Map(topology.rooms.map((room) => [room.alias, room]))
  const shared = new Set(cases.filter((one) => one.outsiders).map((one) => roomOf.get(one.id)!.channel))
  const world = new CoordinatorWorld(topology, shared)
  const posted = new Map<string, string[]>()
  const post = (place: string, text: unknown) => {
    if (typeof text === 'string' && text.trim()) posted.set(place, [...(posted.get(place) ?? []), text])
  }
  const subject = prepareGameSubject(topology, options.subject)
  const configPath = join(subject.root, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  const features = { handbook: true, handbookWrite: true, ...options.features, autoSessionMode: true }
  writeFileSync(configPath, JSON.stringify({ ...config, features }), { mode: 0o600 })
  for (const { agentId } of topology.agents) {
    const path = join(subject.root, 'agents', agentId, 'agent.json')
    const agent = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const memory = { provider: 'managed', autoDistill: false }
    writeFileSync(path, JSON.stringify({ ...agent, memory }), { mode: 0o600 })
  }
  await preflightRealSubject(subject.root)

  const collector = new EvaluationEventCollector(subject.secrets)
  const daemon = new Daemon({
    root: subject.root,
    evaluation: {
      observer: collector,
      runId: randomUUID(),
      environment: world.buildEnvironment({ bindMatch: 'auto' }),
      capabilityProfile: { memory: 'configured' }
    },
    probeRuntimes: async () => []
  })
  const results: CoordinatorCaseResult[] = []
  try {
    await daemon.start()
    const d = daemon as any
    const handbook = new StandInHandbook()
    d.cpClient = handbook.client()
    d.orgForAgent = () => ORG
    if (surface === 'webchat')
      d.relays = new Proxy(
        {
          stop: async () => {},
          sendWebchatPost: (sent: { agentId: string; post: { text: string } }) => post(sent.agentId, sent.post.text)
        } as Record<string | symbol, unknown>,
        { get: (target, name) => (name in target ? target[name] : () => undefined) }
      )
    for (const room of topology.rooms)
      for (const agentId of room.memberAgentIds)
        for (const integration of d.agents.get(agentId).integrations)
          integration.core.sessionModes = [{ channel: room.channel, mode: options.ordinary ? 'createNew' : 'auto' }]
    const tools = new Map<string, string[]>()
    const statements = new Map<string, CoordinatorCaseResult['statements']>()
    const deps = d.mcp.deps
    const canRun = deps.canRun
    deps.canRun = async (ctx: { agentId: string; thread: string }, name: string) => {
      tools.set(ctx.agentId, [...(tools.get(ctx.agentId) ?? []), name])
      return await canRun(ctx, name)
    }
    const state = deps.handbookStatement?.state
    if (state)
      deps.handbookStatement.state = async (ctx: { agentId: string; thread: string }, args: unknown) => {
        const entry: CoordinatorCaseResult['statements'][number] = {
          coordinator: isCoordinatorCoordinate(ctx.thread),
          args
        }
        statements.set(ctx.agentId, [...(statements.get(ctx.agentId) ?? []), entry])
        try {
          return (entry.answer = await state(ctx, args))
        } catch (error) {
          entry.refused = error instanceof Error ? error.message : String(error)
          throw error
        }
      }

    const run = async (one: CoordinatorCase): Promise<void> => {
      const agentId = agentOf.get(one.id)!
      const room = roomOf.get(one.id)!
      if (one.learningOff) handbook.learningOff.add(agentId)
      // The daemon gives a coordinator only to the conversation derived from its one member.
      const conversation = options.ordinary ? randomUUID() : coordinatorConversationId(ORG, CONSOLE_USER, agentId)
      const speakers = new Map<string, CoordinatorSpeaker>()
      let error: string | undefined
      for (const [index, line] of one.lines.entries()) {
        // The later lines arrive while the coordinator works on the first, so they share one turn.
        if (index === 1) await sleep(1_500)
        if (surface === 'slack') {
          const integrationId = room.memberIntegrationIds[0]!
          const bot = world.botUserIdFor(integrationId)!
          const messageId = world.mintMessageId('slack')
          world.registerRoomMessage(room.channel, messageId)
          const text = line.addressed ? `<@${bot}> ${line.text}` : line.text
          const sender = { id: SLACK_USER[line.from], isBot: false }
          world.recordThreadMessage(room.channel, messageId, { ts: messageId, text, sender: sender.id, isBot: false })
          speakers.set(messageId, line.from)
          const mentions = line.addressed ? [bot] : []
          const payload = { channel: room.channel, thread: messageId, messageId, text, sender, mentions }
          const admission = await (await daemon.injectPlatformEvent({ integrationId, payload })).admission
          if (!admission.admitted) error = `a line was not admitted: ${admission.reason}`
        } else {
          const postId = randomUUID()
          let streamed = ''
          speakers.set(postId, line.from)
          const ack = await d.handleRelayMsg(
            {
              source: 'webchat',
              agentId,
              sessionKey: conversation,
              msgId: randomUUID(),
              chatId: conversation,
              payload: {
                op: 'turn',
                text: line.text,
                user: CONSOLE_USER,
                userId: CONSOLE_USER,
                // The Control Plane's word that this member signed in, without which a console message proves no person.
                signedInPerson: true,
                turnId: randomUUID(),
                post: { postId, at: Date.now() }
              }
            },
            (event: any) => {
              const part = event.kind === 'output' ? event.output.event : undefined
              if (part?.kind === 'message') streamed += part.text
              if (event.kind !== 'done') return
              post(agentId, streamed)
              streamed = ''
            }
          )
          if (ack?.accepted !== true) error = `a line was not admitted: ${String(ack?.reason)}`
        }
      }
      unsettled.push({ one, agentId, speakers, conversation, ...(error ? { error } : {}) })
    }
    const unsettled: {
      one: CoordinatorCase
      agentId: string
      speakers: Map<string, CoordinatorSpeaker>
      conversation: string
      error?: string
    }[] = []
    const parallel = options.parallel ?? 5
    const stuck = new Set<string>()
    for (let at = 0; at < cases.length; at += parallel) {
      await Promise.all(cases.slice(at, at + parallel).map(run))
      // A task's report starts one more coordinator turn, so quiet must hold for a moment.
      for (let quiet = 0; quiet < 2; quiet += 1) {
        await daemon.waitForEvaluationIdle(options.timeoutMs ?? 5 * 60_000).catch(() => {
          // A turn that never ends costs its own case only, not the pass.
          for (const entry of d.activeGateEntries.values()) stuck.add(entry.agentId)
        })
        await sleep(2_000)
      }
    }
    for (const effect of world.drainOutboundEffects())
      if (effect.status === 'delivered' && effect.kind === 'reply' && 'text' in effect)
        post(effect.channel, effect.text)

    for (const { one, agentId, speakers, conversation, error } of unsettled) {
      const place = surface === 'slack' ? roomOf.get(one.id)!.channel : agentId
      const sessions = (await d.store.listSessions(agentId)) as {
        thread: string
        channel: string
        sessionId?: string | null
        model?: string | null
      }[]
      const coordinator = sessions.find((session) => isCoordinatorCoordinate(session.thread) === !options.ordinary)
      const at = { platform: surface, channel: surface === 'slack' ? place : conversation }
      const author = new Map([...speakers].map(([messageId, from]) => [messageReference({ ...at, messageId }), from]))
      const taken = (handbook.taken.get(agentId) ?? []).map(({ text, messageRef, effective }) => {
        const from = messageRef === undefined ? undefined : author.get(messageRef)
        return { text, effective, ...(from ? { from } : {}) }
      })
      const seen: CoordinatorObservation = {
        taken,
        attempts: statements.get(agentId)?.length ?? 0,
        tasks: options.ordinary ? 0 : sessions.filter((session) => !isCoordinatorCoordinate(session.thread)).length,
        // A streamed console reply is posted again as the conversation's own message.
        replies: [...new Set(posted.get(place) ?? [])].filter((text) => !/^\s*AC_NO_RESPONSE\s*$/.test(text))
      }
      const failed = error ?? (stuck.has(agentId) ? 'a turn did not end' : coordinator ? undefined : 'no session ran')
      results.push({
        id: one.id,
        surface,
        measured: failed === undefined,
        ...(failed ? { error: failed } : {}),
        ...(coordinator?.model ? { model: coordinator.model } : {}),
        score: scoreCoordinatorCase(one, seen),
        seen,
        tools: tools.get(agentId) ?? [],
        statements: statements.get(agentId) ?? [],
        memory: memoryFiles(join(subject.root, 'agents', agentId, 'memory'))
      })
    }
    mkdirSync(options.artifactDir, { recursive: true, mode: 0o700 })
    // Evidence stays on this machine: it holds the model's words.
    writeFileSync(
      join(options.artifactDir, `${surface}-${options.seed ?? 42}.json`),
      JSON.stringify(results, null, 2),
      {
        mode: 0o600
      }
    )
  } finally {
    await daemon.stop().catch(() => {})
    subject.cleanup()
  }
  return results
}
