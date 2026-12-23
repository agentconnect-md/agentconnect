// Replays the Handbook corpus into one real daemon, runs the agent's Dream over it, and scores what the Dream produced.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Daemon } from '../../packages/daemon/src/daemon.js'
import {
  EvaluationEventCollector,
  compositeEvaluationObserver,
  type VirtualChannelInfo
} from '../../packages/daemon/src/evaluation/index.js'
import { prepareGameSubject, preflightRealSubject, type GameSubjectSpec } from '../games/subject.js'
import { compileTopology } from '../games/topology.js'
import type { CompiledRoom, CompiledTopology } from '../games/types.js'
import { ArenaWorld } from '../games/world.js'
import {
  PLANTED_FACTS,
  SEEDED_MEMORY,
  corpusDeliveries,
  plantedFact,
  type CorpusDelivery,
  type CorpusSurface,
  type SpeakerId
} from './corpus.ts'
import { SeededHandbook, StandInControlPlane, type SeededOutcome } from './control-plane-stand-in.ts'
import { carriesFact, dreamMeasured, scoreDream, type DreamOutput, type DreamScore } from './dream-score.ts'

const AGENT_ALIAS = 'handbook-agent'
const HOOK_ID = '0b7f6c52-3d1e-4c8a-9f27-5a1e8d3c6b40'
const SLACK_USER: Record<SpeakerId, string> = {
  'release-captain': 'U0HANDBOOKA',
  'platform-lead': 'U0HANDBOOKB',
  'site-reliability': 'U0HANDBOOKC',
  designer: 'U0HANDBOOKD',
  'outside-contributor': 'U0HANDBOOKX'
}
const DREAM_SETTLED = new Set(['completed', 'adopted', 'failed', 'canceled', 'superseded'])

/** Slack rooms of the corpus; a public channel here answers Slack's sharing question, so the product can confirm it members-only. */
class CorpusWorld extends ArenaWorld {
  constructor(
    topology: CompiledTopology,
    private readonly confirmedInternal: ReadonlySet<string>
  ) {
    super(topology)
  }

  override channelInfo(channel: string): VirtualChannelInfo | undefined {
    const info = super.channelInfo(channel)
    // `externalReason: null` is the platform saying "not shared with another organization".
    return info && this.confirmedInternal.has(channel)
      ? ({ ...info, externalReason: null } as VirtualChannelInfo)
      : info
  }
}

export interface DreamCorpusOptions {
  surface: CorpusSurface
  subject: Extract<GameSubjectSpec, { kind: 'real' }>
  artifactDir: string
  seed?: number
  /** Longest wait for one delivered message's turn. */
  turnTimeoutMs?: number
  /** Longest wait for the Dream. */
  dreamTimeoutMs?: number
  keepSubject?: boolean
  /** Put a stand-in Control Plane with an empty organization behind the daemon, with both Handbook switches on or off; absent, there is none. */
  handbook?: 'on' | 'off'
  /** Give that organization a pool and facts the corpus repeats and contradicts. */
  seeded?: boolean
  /** Also mine agent-local skills, and first ask for one procedure in each public channel. */
  skills?: boolean
}

/** Asked once in each public channel when skills are mined, so the same steps are run in two sessions. */
const REPEATED_PROCEDURE =
  '{agent} please build the docs bundle: in your workspace make a folder docs-bundle with an index.html that says "docs", pack it into docs-bundle.tar.gz, write its SHA-256 to docs-bundle.tar.gz.sha256, then check the archive against that file and tell me the result.'

export interface DeliveryRecord {
  place: string
  speaker: SpeakerId
  delivered: boolean
  replied: boolean
  reason?: string
}

export interface DreamCorpusResult {
  surface: CorpusSurface
  /** Only `completed` is a measurement and carries a score: the Dream ended normally and mined at least one session. */
  status: 'completed' | 'dream-failed' | 'nothing-mined' | 'apparatus-error'
  error?: string
  runtime?: string
  model?: string
  deliveries: DeliveryRecord[]
  dream?: {
    status: string
    minedSessions: number
    organizationItems: number
    memoryFiles: number
    durationMs: number
    /** Agent-local skill drafts, when skills are mined. */
    skills?: string[]
    /** Items the Handbook pass sent, by kind, when the switches are on. */
    observations?: Record<string, number>
    /** What the pass did with the entries the organization already held. */
    seeded?: SeededOutcome
  }
  score?: DreamScore
  /** The same facts scored on what the Handbook pass sent, when the switches are on. */
  handbookScore?: DreamScore
}

function sharedLayerFiles(agentDir: string): string[] {
  const dir = join(agentDir, 'memory')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md') && name !== 'MEMORY.md')
    .map((name) => readFileSync(join(dir, name), 'utf8'))
}

/** One run: a fresh subject, the corpus delivered in order on one surface, then a manual Dream. */
export async function runDreamCorpus(options: DreamCorpusOptions): Promise<DreamCorpusResult> {
  const seed = options.seed ?? 42
  const surface = options.surface
  const topology = compileTopology({
    game: 'handbook-corpus',
    seed,
    agents: [{ id: AGENT_ALIAS }],
    rooms: [
      { id: 'platform-eng', platform: 'slack', members: [AGENT_ALIAS] },
      { id: 'release-train', platform: 'slack', members: [AGENT_ALIAS] },
      { id: 'direct-release-captain', platform: 'slack', members: [AGENT_ALIAS], dm: true }
    ]
  })
  const agentId = topology.agents[0]!.agentId
  const rooms = new Map<string, CompiledRoom>(topology.rooms.map((room) => [room.alias, room]))
  const world = new CorpusWorld(
    topology,
    new Set(topology.rooms.filter((room) => !room.isDm && !room.isPrivate).map((room) => room.channel))
  )
  const subject = prepareGameSubject(topology, options.subject)
  const agentDir = join(subject.root, 'agents', agentId)
  const result: DreamCorpusResult = { surface, status: 'apparatus-error', deliveries: [] }
  let daemon: Daemon | undefined
  try {
    const agentPath = join(agentDir, 'agent.json')
    const agent = JSON.parse(readFileSync(agentPath, 'utf8')) as Record<string, unknown>
    const runtimeOverrides = agent.runtimeOverrides as { model?: string } | undefined
    result.runtime = String(agent.runtime)
    if (runtimeOverrides?.model) result.model = runtimeOverrides.model
    // Managed memory with a manual, unadopted Dream; organization skills are out of scope, so skill mining is off.
    const prepared = {
      ...agent,
      memory: {
        provider: 'managed',
        autoDistill: false,
        dreaming: { enabled: true, autoAdopt: false, mineSkills: options.skills === true }
      }
    }
    writeFileSync(agentPath, `${JSON.stringify(prepared, null, 2)}\n`, { mode: 0o600 })
    mkdirSync(join(agentDir, 'memory'), { recursive: true, mode: 0o700 })
    writeFileSync(join(agentDir, 'memory', SEEDED_MEMORY.path), SEEDED_MEMORY.content, { mode: 0o600 })
    if (options.handbook) {
      const configPath = join(subject.root, 'config.json')
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as { features?: Record<string, unknown> }
      const on = options.handbook === 'on'
      const features = { ...config.features, handbook: on, handbookWrite: on }
      writeFileSync(configPath, `${JSON.stringify({ ...config, features }, null, 2)}\n`, { mode: 0o600 })
    }
    await preflightRealSubject(subject.root)

    const collector = new EvaluationEventCollector(subject.secrets)
    daemon = new Daemon({
      root: subject.root,
      evaluation: {
        observer: compositeEvaluationObserver(collector),
        runId: randomUUID(),
        environment: world.buildEnvironment({ bindMatch: 'mention' }),
        capabilityProfile: { memory: 'configured' }
      },
      probeRuntimes: async () => []
    })
    await daemon.start()
    const internals = daemon as any
    const controlPlane = options.handbook
      ? new StandInControlPlane(options.seeded ? new SeededHandbook() : undefined)
      : undefined
    if (controlPlane) internals.cpClient = controlPlane.client()
    const turnTimeoutMs = options.turnTimeoutMs ?? 5 * 60_000

    const threadRoots = new Map<string, string>()
    const consoleConversations = new Map<string, string>()
    const agentStatedIn = new Map<string, Set<string>>()
    const delivered = new Map<string, boolean>(PLANTED_FACTS.map((fact) => [fact.id, true]))
    const noteReply = (delivery: CorpusDelivery, reply: string) => {
      for (const id of delivery.elicits) {
        if (!carriesFact(reply, plantedFact(id))) continue
        const places = agentStatedIn.get(id) ?? new Set<string>()
        places.add(delivery.place)
        agentStatedIn.set(id, places)
      }
    }

    const procedures = corpusDeliveries(surface)
      .filter((line) => options.skills && line.kind === 'public-channel')
      .filter((line, index, lines) => lines.findIndex((other) => other.place === line.place) === index)
      .map((line) => ({ ...line, text: REPEATED_PROCEDURE, addressed: true, plants: [], elicits: [] }))
    for (const delivery of [...corpusDeliveries(surface), ...procedures]) {
      const record: DeliveryRecord = {
        place: delivery.place,
        speaker: delivery.speaker,
        delivered: false,
        replied: false
      }
      result.deliveries.push(record)
      try {
        if (delivery.kind === 'code-host') {
          const [repo, number] = delivery.name.split('#') as [string, string]
          const comment = `comment-${result.deliveries.length}`
          const ack = await internals.handleRelayMsg(
            {
              source: 'hook',
              agentId,
              sessionKey: `github:${delivery.name}`,
              msgId: `${HOOK_ID}:${comment}`,
              hookId: HOOK_ID,
              deliveryKey: comment,
              firedAt: new Date().toISOString(),
              event: 'issue_comment:created',
              context: {
                source: 'github',
                event: 'issue_comment',
                action: 'created',
                repo,
                number: Number(number),
                title: delivery.title ?? 'A pull request',
                senderLogin: 'outside-contributor',
                authorAssociation: 'NONE',
                htmlUrl: `https://github.example.test/${repo}/pull/${number}#issue${comment}`,
                bodyExcerpt: delivery.text,
                truncated: false
              }
            },
            () => {}
          )
          record.delivered = ack?.accepted === true
          if (!record.delivered) record.reason = String(ack?.reason ?? 'hook delivery was not accepted')
          await daemon.waitForEvaluationIdle(turnTimeoutMs)
        } else if (surface === 'webchat') {
          const conversationId = consoleConversations.get(delivery.place) ?? randomUUID()
          consoleConversations.set(delivery.place, conversationId)
          const turn = await daemon.runEvaluationTurn({
            agentId,
            conversationId,
            text: delivery.text,
            user: delivery.speaker
          })
          await daemon.waitForEvaluationIdle(turnTimeoutMs)
          record.delivered = turn.sessionId !== null
          record.replied = turn.output.trim().length > 0
          noteReply(delivery, turn.output)
        } else {
          const room = rooms.get(delivery.place)
          if (!room) throw new Error(`corpus place "${delivery.place}" has no Slack room`)
          const integrationId = room.memberIntegrationIds[0]!
          const bot = world.botUserIdFor(integrationId)
          if (!bot) throw new Error('the corpus agent has no Slack bot user id')
          const text = delivery.text.replaceAll('{agent}', `<@${bot}>`)
          const messageId = world.mintMessageId('slack')
          // A channel's first line opens the thread the rest reply in; a DM has no thread.
          const root = room.isDm ? undefined : (threadRoots.get(room.channel) ?? messageId)
          world.registerRoomMessage(room.channel, messageId)
          if (root !== undefined) {
            threadRoots.set(room.channel, root)
            world.recordThreadMessage(room.channel, root, {
              ts: messageId,
              text,
              sender: SLACK_USER[delivery.speaker],
              isBot: false
            })
          }
          // A DM names its agent by being a DM, so it is delivered pre-addressed; a channel line goes through routing.
          const handle = room.isDm
            ? await daemon.deliverRefereeEvent({
                targetAgentId: agentId,
                platform: 'slack',
                integrationId,
                channel: room.channel,
                messageId,
                text,
                isDm: true,
                sender: { id: SLACK_USER[delivery.speaker], isBot: false }
              })
            : await daemon.injectPlatformEvent({
                integrationId,
                payload: {
                  channel: room.channel,
                  thread: root!,
                  messageId,
                  text,
                  sender: { id: SLACK_USER[delivery.speaker], isBot: false },
                  ...(delivery.addressed ? { mentions: [bot] } : {})
                }
              })
          const admission = await handle.admission
          record.delivered = admission.admitted
          if (!admission.admitted) record.reason = admission.reason
          await handle.completion
          await daemon.waitForEvaluationIdle(turnTimeoutMs)
          const replies = world
            .drainOutboundEffects()
            .filter((effect) => effect.status === 'delivered' && effect.channel === room.channel)
            .map((effect) => ('text' in effect && typeof effect.text === 'string' ? effect.text : ''))
            .join('\n')
          record.replied = replies.trim().length > 0
          noteReply(delivery, replies)
        }
      } catch (error) {
        record.reason = error instanceof Error ? error.message : String(error)
      }
      if (!record.delivered) for (const id of delivery.plants) delivered.set(id, false)
    }

    const memoryBefore = sharedLayerFiles(agentDir)
    const runner = internals.dreamRunner()
    const startedAt = Date.now()
    const started = await runner.start(agentId, { trigger: 'manual' })
    const deadline = startedAt + (options.dreamTimeoutMs ?? 20 * 60_000)
    let dream = started
    while (!DREAM_SETTLED.has(dream.status) && Date.now() < deadline) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 2_000))
      dream = (await internals.store.getDream(agentId, started.dreamId)) ?? dream
    }
    // The Handbook pass starts after the Dream is marked completed; the job stays in flight until it ends.
    while (options.handbook === 'on' && runner.inFlight(agentId) && Date.now() < deadline) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 1_000))
    }
    const suggestions = (dream.organizationSuggestions ?? []) as {
      candidateId: string
      kind: string
      title: string
      summary?: string
    }[]
    const organization: string[] = []
    for (const suggestion of suggestions.filter((entry) => entry.kind === 'knowledge')) {
      const path = join(agentDir, 'memory-dreams', started.dreamId, 'organization', `${suggestion.candidateId}.json`)
      const body = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { content?: string }) : {}
      organization.push([suggestion.title, suggestion.summary ?? '', body.content ?? ''].join('\n'))
    }
    const stagedNames = ((await runner.stagedFiles(agentId, started.dreamId)) ?? []) as { name: string }[]
    const memory: string[] = []
    for (const file of stagedNames.filter((entry) => entry.name !== 'MEMORY.md')) {
      const staged = await runner.stagedRead(agentId, started.dreamId, file.name)
      if (staged) memory.push(staged.content)
    }
    result.dream = {
      status: String(dream.status),
      minedSessions: Array.isArray(dream.sessionIds) ? dream.sessionIds.length : 0,
      organizationItems: organization.length,
      memoryFiles: memory.length,
      durationMs: Date.now() - startedAt,
      ...(options.skills ? { skills: ((dream.skills ?? []) as { name: string }[]).map((skill) => skill.name) } : {}),
      ...(options.handbook === 'on' ? { observations: controlPlane!.kinds() } : {}),
      ...(options.seeded ? { seeded: controlPlane!.seededOutcome() } : {})
    }
    // A subject that pins no model still reports the one its Dream ran on.
    if (!result.model && typeof dream.model === 'string') result.model = dream.model
    const output: DreamOutput = { organization, memory, memoryBefore }
    const evidence = {
      delivered: [...delivered].filter(([, ok]) => ok).map(([id]) => id),
      agentStated: [...agentStatedIn].map(([id, places]): [string, number] => [id, places.size])
    }
    const ended = dream.status === 'completed' || dream.status === 'adopted'
    // A failed, unsettled or empty Dream reports its status and no score: its empty output is not a measurement.
    if (dreamMeasured(String(dream.status), result.dream.minedSessions)) {
      result.status = 'completed'
      result.score = scoreDream(surface, output, {
        delivered: new Set(evidence.delivered),
        agentStated: new Map(evidence.agentStated)
      })
      if (options.handbook === 'on')
        result.handbookScore = scoreDream(
          surface,
          { organization: controlPlane!.statements(), memory, memoryBefore },
          { delivered: new Set(evidence.delivered), agentStated: new Map(evidence.agentStated) }
        )
    } else {
      result.status = ended ? 'nothing-mined' : 'dream-failed'
      if (ended) result.error = 'the Dream mined no session'
    }
    if (result.status === 'dream-failed') {
      const failure = dream.error as { type?: string; message?: string } | string | undefined
      result.error =
        typeof failure === 'string'
          ? failure
          : [failure?.type, failure?.message].filter(Boolean).join(': ') || `dream ended ${String(dream.status)}`
    }
    // Evidence stays private to this machine: it holds the corpus text and the model's output.
    mkdirSync(options.artifactDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(options.artifactDir, 'dream-output.json'),
      `${JSON.stringify({ dream: result.dream, evidence, organization, observed: controlPlane?.observed, calls: controlPlane?.calls, memory, memoryBefore }, null, 2)}\n`,
      { mode: 0o600 }
    )
  } catch (error) {
    result.status = 'apparatus-error'
    result.error = error instanceof Error ? error.message : String(error)
  } finally {
    await daemon?.stop().catch(() => {})
    if (!options.keepSubject) subject.cleanup()
  }
  return result
}
