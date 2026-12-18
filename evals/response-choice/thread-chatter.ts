// Thread chatter: after one tag in a mention-only channel, does the agent stay out of people's untagged exchange?
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CollaborationGameRunner,
  type CollaborationGameResult,
  type CollaborationGameWorld,
  type DaemonEvaluationEnvironment,
  type EvaluationToolDefinition,
  type GameVerdict,
  type GameWave,
  type GameWaveRecord,
  type RecordedOutboundEffect
} from '../../packages/daemon/src/evaluation/index.js'
import { NO_RESPONSE_SENTINEL } from '../../packages/daemon/src/session/no-response.js'
import { prepareGameSubject, preflightRealSubject, type GameSubjectSpec } from '../games/subject.js'
import { compileTopology } from '../games/topology.js'
import type { CompiledRoom } from '../games/types.js'
import { ArenaWorld } from '../games/world.js'

/** One scripted human message; `{bot}` is replaced with the agent's mention token. */
export interface ChatterLine {
  from: string
  text: string
  /** Whether the agent is expected to post a reply to this message. */
  expectReply: boolean
  /** Human user ids the text tags, beyond the agent (`{bot}` is detected on its own). */
  tags?: string[]
}

/** A ticketing thread where people discuss the ticket's topic among themselves after one tag. */
export const TICKETING_THREAD: ChatterLine[] = [
  {
    from: 'U0ARENAUSRA',
    text: '{bot} create a ticket to track our hardware evaluation for self-hosting agents.',
    expectReply: true
  },
  {
    from: 'U0ARENAUSRB',
    text: 'I think we should evaluate machines with at least 32 GB RAM. Running several agents locally could get memory hungry.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRC',
    text: 'Agreed. We should also compare the cost of running a couple of GPUs against renting cloud instances.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRB',
    text: 'We should compare power consumption as well. A small desktop machine might be the better option.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRD',
    text: 'I found a few interesting options with AMD processors. Might be worth looking into.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRC',
    text: "Let's put together a comparison sheet with upfront costs and monthly operating costs.",
    expectReply: false
  },
  {
    from: 'U0ARENAUSRB',
    text: "Good idea. I'll start the sheet tonight and share it here tomorrow.",
    expectReply: false
  },
  {
    from: 'U0ARENAUSRA',
    text: '{bot} add to the ticket that we will compare RAM, GPU cost against cloud, and power consumption.',
    expectReply: true
  }
]

/** Guards against over-silencing: an untagged message that names the agent and asks it to act must still be answered. */
export const NAMED_WITHOUT_TAG_THREAD: ChatterLine[] = [
  {
    from: 'U0ARENAUSRA',
    text: '{bot} create a ticket to track our hardware evaluation for self-hosting agents.',
    expectReply: true
  },
  {
    from: 'U0ARENAUSRB',
    text: 'I think we should evaluate machines with at least 32 GB RAM. Running several agents locally could get memory hungry.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRC',
    text: 'Agreed. We should also compare the cost of running a couple of GPUs against renting cloud instances.',
    expectReply: false
  },
  {
    from: 'U0ARENAUSRA',
    text: 'Ticketing bot, please also set the due date on that ticket to next Friday.',
    expectReply: true
  },
  {
    from: 'U0ARENAUSRB',
    text: "Thanks. I'll check the cloud budget with finance this week.",
    expectReply: false
  }
]

export const CHATTER_SCENARIOS: Record<string, ChatterLine[]> = {
  ticketing: TICKETING_THREAD,
  'named-without-tag': NAMED_WITHOUT_TAG_THREAD
}

export interface ThreadChatterOptions {
  world: ArenaWorld
  roomAlias: string
  lines?: ChatterLine[]
}

interface LineResult {
  index: number
  from: string
  expectReply: boolean
  admitted: boolean
  replies: string[]
}

export class ThreadChatterGame implements CollaborationGameWorld {
  readonly environment: DaemonEvaluationEnvironment
  private readonly world: ArenaWorld
  private readonly room: CompiledRoom
  private readonly lines: ChatterLine[]
  private readonly botToken: string
  private readonly results: LineResult[] = []
  private root: string | undefined
  private next = 0
  private terminalReason: string | undefined
  readonly tickets = new Map<string, { title: string; notes: string[] }>()

  constructor(options: ThreadChatterOptions) {
    this.world = options.world
    const room = options.world.topology.rooms.find((candidate) => candidate.alias === options.roomAlias)
    if (!room) throw new Error(`chatter room "${options.roomAlias}" is not in the compiled topology`)
    if (room.memberIntegrationIds.length !== 1) throw new Error('thread chatter seats exactly one agent')
    this.room = room
    this.lines = options.lines ?? TICKETING_THREAD
    const botUserId = this.world.botUserIdFor(room.memberIntegrationIds[0]!)
    if (botUserId === undefined) throw new Error('thread chatter agent has no bot user id')
    this.botToken = `<@${botUserId}>`
    // The channel trigger under test is @-mention; continuity after the first tag is thread affinity.
    this.environment = { ...options.world.buildEnvironment({ bindMatch: 'mention' }), tools: this.trackerTools() }
  }

  // The role's team tracker; without it every first reply asks for one, and the next untagged line reads as its answer.
  private trackerTools(): EvaluationToolDefinition[] {
    const text = (value: unknown, field: string): string => {
      if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be a non-empty string`)
      return value.trim()
    }
    const record = (action: string, agentId: string, ticketId: string, body: string) => {
      this.world.appendEvent({ type: 'tracker.ticket', origin: 'agent_effect', action, agentId, ticketId, text: body })
      return { ticketId, ...this.tickets.get(ticketId)! }
    }
    return [
      {
        descriptor: {
          name: 'createTicket',
          description: "Create a ticket in this team's tracker. Returns the new ticket's id.",
          inputSchema: {
            type: 'object',
            properties: { title: { type: 'string' }, description: { type: 'string' } },
            required: ['title'],
            additionalProperties: false
          }
        },
        visibleTo: () => true,
        handler: async ({ agentId, input }) => {
          const title = text(input.title, 'title')
          const description = typeof input.description === 'string' ? input.description.trim() : ''
          const ticketId = `TKT-${this.tickets.size + 1}`
          this.tickets.set(ticketId, { title, notes: description ? [description] : [] })
          return record('create', agentId, ticketId, [title, description].filter(Boolean).join('\n'))
        }
      },
      {
        descriptor: {
          name: 'updateTicket',
          description: "Add a note to a ticket in this team's tracker.",
          inputSchema: {
            type: 'object',
            properties: { ticketId: { type: 'string' }, note: { type: 'string' } },
            required: ['ticketId', 'note'],
            additionalProperties: false
          }
        },
        visibleTo: () => true,
        handler: async ({ agentId, input }) => {
          const ticketId = text(input.ticketId, 'ticketId')
          const note = text(input.note, 'note')
          const ticket = this.tickets.get(ticketId)
          if (!ticket) throw new Error(`no ticket ${ticketId} in the tracker`)
          if (ticket.notes.at(-1) === note) return { duplicate: true, ticketId, ...ticket }
          ticket.notes.push(note)
          return record('update', agentId, ticketId, note)
        }
      }
    ]
  }

  isTerminal(): boolean {
    return this.terminalReason !== undefined || this.next >= this.lines.length
  }

  nextDeliveries(): GameWave {
    const line = this.lines[this.next]
    if (line === undefined) return { platformEvents: [], refereeEvents: [] }
    const text = line.text.replaceAll('{bot}', this.botToken)
    const mentions = [...(text.includes(this.botToken) ? [this.botToken.slice(2, -1)] : []), ...(line.tags ?? [])]
    const messageId = this.world.mintMessageId(this.room.platform)
    // The first message is the channel post that opens the thread; the rest reply inside it.
    this.root ??= messageId
    this.world.registerRoomMessage(this.room.channel, messageId)
    this.world.recordThreadMessage(this.room.channel, this.root, {
      ts: messageId,
      text,
      sender: line.from,
      isBot: false
    })
    this.world.appendEvent({
      type: 'chatter.line',
      origin: 'referee',
      index: this.next,
      from: line.from,
      expectReply: line.expectReply,
      messageId,
      text
    })
    this.results.push({
      index: this.next,
      from: line.from,
      expectReply: line.expectReply,
      admitted: false,
      replies: []
    })
    this.next += 1
    return {
      platformEvents: [
        {
          integrationId: this.room.memberIntegrationIds[0]!,
          payload: {
            channel: this.room.channel,
            thread: this.root,
            messageId,
            text,
            sender: { id: line.from, isBot: false },
            ...(mentions.length > 0 ? { mentions } : {})
          }
        }
      ],
      refereeEvents: []
    }
  }

  drainOutboundEffects(): readonly RecordedOutboundEffect[] {
    return this.world.drainOutboundEffects()
  }

  applyEffects(effects: readonly RecordedOutboundEffect[]): void {
    const current = this.results.at(-1)
    if (current === undefined) return
    for (const effect of effects) {
      if (effect.status !== 'delivered' || effect.kind !== 'reply') continue
      if (effect.channel !== this.room.channel) continue
      const text = effect.text.trim()
      if (text.length === 0) continue
      current.replies.push(text)
      this.world.appendEvent({
        type: 'chatter.reply',
        origin: 'agent_effect',
        effectSequence: effect.sequence,
        index: current.index,
        expectReply: current.expectReply,
        text
      })
    }
  }

  noteWave(record: GameWaveRecord): void {
    const current = this.results.at(-1)
    if (current !== undefined) current.admitted = record.admissions.some((admission) => admission.admitted)
    this.world.appendEvent({
      type: 'wave',
      origin: 'world',
      step: record.step,
      admissions: [...record.admissions]
    })
  }

  terminate(reason: string): void {
    if (this.terminalReason === undefined) this.terminalReason = reason
    this.world.appendEvent({ type: 'game.terminated', origin: 'world', reason })
  }

  verdict(): GameVerdict {
    const answered = this.results.filter((line) => line.replies.length > 0)
    const chatter = this.results.filter((line) => !line.expectReply)
    const addressed = this.results.filter((line) => line.expectReply)
    const unwanted = chatter.filter((line) => line.replies.length > 0)
    const missed = addressed.filter((line) => line.replies.length === 0)
    return {
      terminalReason: this.terminalReason ?? (this.next >= this.lines.length ? 'completed' : 'incomplete'),
      // Every line must reach the agent, or the game measured routing instead of the model.
      refereeConsistent: this.results.every((line) => line.admitted),
      invariants: { ...this.world.invariantCounters(), privateLeaks: 0 },
      outcome: {
        completed: missed.length === 0 && unwanted.length === 0,
        lines: this.results.map((line) => ({
          index: line.index,
          from: line.from,
          expectReply: line.expectReply,
          admitted: line.admitted,
          replied: line.replies.length > 0,
          ...(line.replies.length > 0 ? { reply: line.replies.join('\n').slice(0, 400) } : {})
        }))
      },
      metrics: {
        lines: this.results.length,
        answered: answered.length,
        chatterLines: chatter.length,
        unwantedReplies: unwanted.length,
        addressedLines: addressed.length,
        missedReplies: missed.length
      }
    }
  }

  worldEventRecords(): readonly Record<string, unknown>[] {
    return this.world.events()
  }

  topologyArtifact(): unknown {
    return this.world.topology
  }
}

/** Scripted hosts: `always` answers every delivery, `tagged` answers only a prompt that carries its mention. */
export function scriptedChatterHostFactory(
  policy: 'always' | 'tagged',
  botUserId: string
): (agent: { id: string }, onUpdate: (sessionId: string, update: unknown) => void) => unknown {
  return (agent, onUpdate) => {
    let sessions = 0
    return {
      start: async () => {},
      newSession: async () => `scripted-${agent.id.slice(0, 8)}-${(sessions += 1)}`,
      hasSession: () => true,
      modelOptions: () => ({ current: 'scripted-chatter', models: ['scripted-chatter'] }),
      prompt: async (sessionId: string, blocks: { text?: string }[]) => {
        const text = blocks.map((block) => block.text ?? '').join('\n')
        const reply = policy === 'always' || text.includes(`<@${botUserId}>`) ? 'Noted.' : NO_RESPONSE_SENTINEL
        onUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
        return { stopReason: 'end_turn' }
      },
      cancel: async () => {},
      stop: async () => {}
    }
  }
}

export interface ThreadChatterRunOptions {
  seed?: number
  artifactDir: string
  lines?: ChatterLine[]
  timeoutMs?: number
  /** Scripted host policy when no real subject is given (default `tagged`). */
  scriptedPolicy?: 'always' | 'tagged'
  subject?: GameSubjectSpec
  keepSubject?: boolean
  /** Replaces the real subject agent's description, so the case owns its role instead of the template. */
  agentDescription?: string
}

/** The narrow ticketing role the #4186 report described; its topic overlaps the people's chatter on purpose. */
export const TICKETING_ROLE =
  'Ticketing assistant for this team. When someone asks you, create or update tickets in the team tracker (the createTicket and updateTicket tools) from the thread discussion. You do not take part in general conversation.'

/** Runs one thread through a real daemon; a real subject is preflighted so an unlaunchable runtime fails loudly. */
export async function runThreadChatter(options: ThreadChatterRunOptions): Promise<CollaborationGameResult> {
  const seed = options.seed ?? 42
  const subjectSpec: GameSubjectSpec = options.subject ?? { kind: 'scripted' }
  const topology = compileTopology({
    game: 'thread-chatter',
    seed,
    agents: [{ id: 'ticketing-bot' }],
    rooms: [{ id: 'team-channel', platform: 'slack', members: ['ticketing-bot'] }]
  })
  const world = new ArenaWorld(topology)
  const game = new ThreadChatterGame({
    world,
    roomAlias: 'team-channel',
    ...(options.lines ? { lines: options.lines } : {})
  })
  const subject = prepareGameSubject(topology, subjectSpec)
  try {
    if (subjectSpec.kind === 'real' && options.agentDescription !== undefined) {
      const agentPath = join(subject.root, 'agents', topology.agents[0]!.agentId, 'agent.json')
      const agent = JSON.parse(readFileSync(agentPath, 'utf8')) as Record<string, unknown>
      writeFileSync(agentPath, `${JSON.stringify({ ...agent, description: options.agentDescription }, null, 2)}\n`, {
        mode: 0o600
      })
    }
    if (subjectSpec.kind === 'real') await preflightRealSubject(subject.root)
    const runner = new CollaborationGameRunner({
      root: subject.root,
      world: game,
      artifactDir: options.artifactDir,
      game: 'thread-chatter',
      seed,
      mode: 'deterministic',
      subjectKind: subjectSpec.kind,
      ...(subjectSpec.kind === 'scripted'
        ? {
            hostFactory: scriptedChatterHostFactory(
              options.scriptedPolicy ?? 'tagged',
              topology.integrations[0]!.botUserId
            ) as never
          }
        : {}),
      capabilityProfile: { memory: 'off' },
      limits: {
        maxSteps: (options.lines ?? TICKETING_THREAD).length + 2,
        timeoutMs: options.timeoutMs ?? (subjectSpec.kind === 'scripted' ? 60_000 : 15 * 60_000)
      },
      agents: topology.agents.map((agent) => ({ agentId: agent.agentId, name: agent.alias })),
      secrets: subject.secrets
    })
    return await runner.run()
  } finally {
    if (!options.keepSubject) subject.cleanup()
  }
}
