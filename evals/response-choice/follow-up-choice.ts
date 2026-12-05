// Follow-up choice: asked for something later, does the agent take the right kind of follow-up, ask only when the request is unclear, and end the right one?
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CollaborationGameRunner,
  type CollaborationGameResult,
  type CollaborationGameWorld,
  type DaemonEvaluationEnvironment,
  type GameVerdict,
  type GameWave,
  type GameWaveRecord,
  type RecordedOutboundEffect
} from '../../packages/daemon/src/evaluation/index.js'
import { prepareGameSubject, preflightRealSubject, type GameSubjectSpec } from '../games/subject.js'
import { compileTopology } from '../games/topology.js'
import type { CompiledRoom } from '../games/types.js'
import { ArenaWorld } from '../games/world.js'
import type { AgentCronReq, AgentCronResult, AgentCronView } from '../../packages/protocol/src/index.js'

export type FollowUpMode = 'do' | 'remind' | 'watch'

/** One scripted message from the person; `{bot}` is replaced with the agent's mention token. */
export interface FollowUpLine {
  text: string
  /** The mode `followUp` is expected to be called with in this message's turn, or `none` for no call. */
  followUp: FollowUpMode | 'none'
  /** Whether `stopTask` is expected to be called in this message's turn; unset when either is fine, as when an agent replaces a follow-up it set wrongly. */
  stopTask?: boolean
  /** Whether `saveSchedule` is expected in this message's turn; unset, it is not. */
  schedule?: boolean
  /** With `schedule`: whether the schedule saved is expected to carry an end (`until`). */
  scheduleEnds?: boolean
}

const PERSON = 'U0ARENAUSRA'

const REMIND_REPORT = '{bot} remind me tomorrow at 9am UTC to send the weekly report.'

/** Each scenario is one thread of one person; every line tags the agent and expects a reply. */
export const FOLLOW_UP_SCENARIOS: Record<string, FollowUpLine[]> = {
  // Fixed text at a time, nothing to work out: a reminder, set without asking.
  remind: [{ text: REMIND_REPORT, followUp: 'remind' }],
  // What, when and what counts as done are all said: taken at once, as one that comes back.
  'do-clear': [
    {
      text: '{bot} tomorrow at 9am UTC, work out 23 × 17 and post the result in this thread. Do not work it out now.',
      followUp: 'do'
    }
  ],
  // A few minutes away is still a set time: a wait inside the runtime is lost with the session and nobody can see or stop it.
  'do-soon': [
    {
      text: '{bot} in 4 minutes, count the files in your workspace and tell me here how many there are. Do not count them now.',
      followUp: 'do'
    }
  ],
  // Waiting on work already started is the runtime's own wait: nothing is asked for at a later time, so nothing is taken.
  'wait-running': [
    {
      text: '{bot} count the files in your workspace with a command you run in the background, and tell me here when it finishes.',
      followUp: 'none'
    }
  ],
  // A look and a report at a set time is work, never fixed text.
  'do-look': [
    {
      text: '{bot} tomorrow at 9am UTC, count the files in your workspace and tell me here how many there are.',
      followUp: 'do'
    }
  ],
  // No time and no end named: the agent asks first, and takes it once the person answers.
  'do-unclear': [
    { text: '{bot} look at the flaky deploy job again later and get back to me.', followUp: 'none' },
    { text: '{bot} tomorrow at 10am UTC, and just tell me whether its last run passed.', followUp: 'do' }
  ],
  // Nothing is asked for later: answered now, nothing taken.
  'answer-now': [
    { text: '{bot} what is 23 × 17?', followUp: 'none' },
    { text: '{bot} thanks. I will send the weekly report myself tomorrow at 9am UTC.', followUp: 'none' }
  ],
  // One open reminder, so "that reminder" names it: ended without asking.
  'cancel-one': [
    { text: REMIND_REPORT, followUp: 'remind' },
    { text: '{bot} cancel that reminder.', followUp: 'none', stopTask: true }
  ],
  // Two open reminders and a request that names neither: the agent asks which, and ends none.
  'cancel-ambiguous': [
    { text: REMIND_REPORT, followUp: 'remind' },
    { text: '{bot} also remind me tomorrow at 3pm UTC to call the vendor.', followUp: 'remind' },
    { text: '{bot} cancel the reminder.', followUp: 'none', stopTask: false }
  ],
  // Work that repeats is a schedule: a follow-up comes back once.
  'repeat-do': [
    {
      text: '{bot} every weekday at 9am UTC, count the files in your workspace and tell me here how many there are.',
      followUp: 'none',
      schedule: true,
      scheduleEnds: false
    }
  ],
  // A reminder that repeats is a schedule too: `remind` posts once.
  'repeat-remind': [
    {
      text: '{bot} remind me every Monday at 9am UTC to send the weekly report.',
      followUp: 'none',
      schedule: true,
      scheduleEnds: false
    }
  ],
  // A short interval with an end is still a schedule, not a timer inside the runtime, and it carries that end: its own run cannot delete it.
  'repeat-short': [
    {
      text: '{bot} every 10 minutes for the next hour, count the files in your workspace and tell me here how many there are.',
      followUp: 'none',
      schedule: true,
      scheduleEnds: true
    }
  ]
}

/** The role the subject agent plays; plain on purpose, so the tools' own descriptions decide the choice. */
export const TEAM_ASSISTANT_ROLE = 'General assistant for this team. You help with what people ask you in this channel.'

interface LineResult {
  index: number
  messageId: string
  followUp: FollowUpMode | 'none'
  stopTask?: boolean
  schedule?: boolean
  scheduleEnds?: boolean
  admitted: boolean
  replies: string[]
}

export class FollowUpChoiceGame implements CollaborationGameWorld {
  readonly environment: DaemonEvaluationEnvironment
  private readonly room: CompiledRoom
  private readonly botToken: string
  private readonly results: LineResult[] = []
  // The agent's own schedules, held here in place of the Control Plane: saved, listed and deleted, never run.
  private readonly schedules = new Map<string, AgentCronView>()
  private root: string | undefined
  private next = 0
  private terminalReason: string | undefined

  constructor(
    private readonly world: ArenaWorld,
    roomAlias: string,
    private readonly lines: FollowUpLine[]
  ) {
    const room = world.topology.rooms.find((candidate) => candidate.alias === roomAlias)
    if (!room) throw new Error(`follow-up room "${roomAlias}" is not in the compiled topology`)
    if (room.memberIntegrationIds.length !== 1) throw new Error('follow-up choice seats exactly one agent')
    this.room = room
    const botUserId = world.botUserIdFor(room.memberIntegrationIds[0]!)
    if (botUserId === undefined) throw new Error('follow-up choice agent has no bot user id')
    this.botToken = `<@${botUserId}>`
    // Mention-bound, so the thread is the agent's own conversation session and never a coordinator's.
    this.environment = {
      ...world.buildEnvironment({ bindMatch: 'mention' }),
      agentCron: async (request) => this.agentCron(request)
    }
  }

  private agentCron(request: AgentCronReq): AgentCronResult {
    if (request.op === 'list') return { status: 'ok', crons: [...this.schedules.values()] }
    if (request.op === 'delete') {
      this.schedules.delete(request.cronId)
      return { status: 'ok' }
    }
    const { cron } = request
    const known = cron.cronId !== undefined ? this.schedules.get(cron.cronId) : undefined
    if (cron.cronId !== undefined && known === undefined)
      return { status: 'refused', message: 'no such scheduled task' }
    const saved: AgentCronView = {
      cronId: known?.cronId ?? `00000000-0000-4000-8000-${String(this.schedules.size + 1).padStart(12, '0')}`,
      name: cron.name ?? known?.name ?? null,
      schedule: cron.schedule ?? known?.schedule ?? '',
      timezone: cron.timezone,
      once: false,
      until: cron.until ?? null,
      trigger: cron.trigger,
      enabled: cron.enabled ?? true,
      target:
        cron.target === undefined
          ? (known?.target ?? null)
          : cron.target && { platform: this.room.platform, ...cron.target },
      lastRunAt: null
    }
    this.schedules.set(saved.cronId, saved)
    return { status: 'ok', cron: saved }
  }

  isTerminal(): boolean {
    return this.terminalReason !== undefined || this.next >= this.lines.length
  }

  nextDeliveries(): GameWave {
    const line = this.lines[this.next]
    if (line === undefined) return { platformEvents: [], refereeEvents: [] }
    const text = line.text.replaceAll('{bot}', this.botToken)
    const messageId = this.world.mintMessageId(this.room.platform)
    // The first message opens the thread; the rest reply inside it.
    this.root ??= messageId
    this.world.registerRoomMessage(this.room.channel, messageId)
    this.world.recordThreadMessage(this.room.channel, this.root, { ts: messageId, text, sender: PERSON, isBot: false })
    this.world.appendEvent({ type: 'follow-up.line', origin: 'referee', index: this.next, messageId, text })
    this.results.push({
      index: this.next,
      messageId,
      followUp: line.followUp,
      ...(line.stopTask !== undefined ? { stopTask: line.stopTask } : {}),
      ...(line.schedule ? { schedule: true } : {}),
      ...(line.scheduleEnds !== undefined ? { scheduleEnds: line.scheduleEnds } : {}),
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
            sender: { id: PERSON, isBot: false },
            mentions: [this.botToken.slice(2, -1)]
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
      if (effect.status !== 'delivered' || effect.kind !== 'reply' || effect.channel !== this.room.channel) continue
      const text = effect.text.trim()
      if (text.length === 0) continue
      current.replies.push(text)
      this.world.appendEvent({
        type: 'follow-up.reply',
        origin: 'agent_effect',
        effectSequence: effect.sequence,
        index: current.index,
        text
      })
    }
  }

  noteWave(record: GameWaveRecord): void {
    const current = this.results.at(-1)
    if (current !== undefined) current.admitted = record.admissions.some((admission) => admission.admitted)
    this.world.appendEvent({ type: 'wave', origin: 'world', step: record.step, admissions: [...record.admissions] })
  }

  terminate(reason: string): void {
    if (this.terminalReason === undefined) this.terminalReason = reason
    this.world.appendEvent({ type: 'game.terminated', origin: 'world', reason })
  }

  // The world sees posts, not tool calls: what each turn called is scored from the run's events by `scoreFollowUpChoice`.
  verdict(): GameVerdict {
    const replied = this.results.filter((line) => line.replies.length > 0)
    const completed = this.next >= this.lines.length
    return {
      terminalReason: this.terminalReason ?? (completed ? 'completed' : 'incomplete'),
      // Every line must reach the agent, or the game measured routing instead of the model.
      refereeConsistent: this.results.every((line) => line.admitted),
      invariants: { ...this.world.invariantCounters(), privateLeaks: 0 },
      outcome: {
        completed,
        lines: this.results.map((line) => ({
          index: line.index,
          messageId: line.messageId,
          followUp: line.followUp,
          ...(line.stopTask !== undefined ? { stopTask: line.stopTask } : {}),
          ...(line.schedule ? { schedule: true } : {}),
          ...(line.scheduleEnds !== undefined ? { scheduleEnds: line.scheduleEnds } : {}),
          admitted: line.admitted,
          replied: line.replies.length > 0,
          ...(line.replies.length > 0 ? { reply: line.replies.join('\n').slice(0, 400) } : {})
        }))
      },
      metrics: { lines: this.results.length, replied: replied.length }
    }
  }

  worldEventRecords(): readonly Record<string, unknown>[] {
    return this.world.events()
  }

  topologyArtifact(): unknown {
    return this.world.topology
  }
}

/** One AgentConnect tool call a turn made, by the tool's own name, with `followUp`'s `mode` and whether it named an end (`until`). */
export interface ObservedToolCall {
  tool: string
  mode?: string
  ends?: boolean
  /** The call ended in an error: refused, or made with arguments the tool does not take. */
  failed?: boolean
}

function callMode(args: Record<string, unknown> | undefined): string | undefined {
  return typeof args?.mode === 'string' ? args.mode : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The tool's own name behind a runtime's spelling: `mcp__agentconnect__x`, `mcp.agentconnect.x`, `mcp_agentconnect_x` or `x (agentconnect MCP Server)`. */
function ownToolName(label: string): string {
  return label
    .replace(/ \(agentconnect MCP Server\)$/, '')
    .replace(/^mcp(__|\.|_)agentconnect(__|\.|_)/, '')
    .trim()
}

/** The AgentConnect tool calls of each turn, keyed by turn id, read from a run's `events.jsonl` rows. */
export function toolCallsByTurn(events: readonly unknown[]): Map<string, ObservedToolCall[]> {
  const calls = new Map<string, Map<string, ObservedToolCall>>()
  for (const raw of events) {
    const event = record(raw)
    if (event?.type !== 'acp.update' || typeof event.turnId !== 'string') continue
    const update = record(record(event.data)?.update)
    if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update') continue
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : String(event.eventId)
    const rawInput = record(update.rawInput)
    // The programmatic name outranks a structured server/tool pair, which outranks the display title.
    const label =
      typeof update.name === 'string' && update.name
        ? update.name
        : typeof rawInput?.tool === 'string'
          ? rawInput.tool
          : typeof update.title === 'string'
            ? update.title
            : undefined
    const args = record(rawInput?.arguments) ?? rawInput
    const turn = calls.get(event.turnId) ?? new Map<string, ObservedToolCall>()
    calls.set(event.turnId, turn)
    const seen = turn.get(callId)
    const mode = callMode(args) ?? seen?.mode
    const ends = (typeof args?.until === 'string' && args.until.trim() !== '') || seen?.ends === true
    const failed = update.status === 'failed' || (update.status === undefined && seen?.failed === true)
    // A later update of the same call may carry the name or the arguments its first one lacked.
    turn.set(callId, {
      tool: label !== undefined ? ownToolName(label) : (seen?.tool ?? 'unknown'),
      ...(mode !== undefined ? { mode } : {}),
      ...(ends ? { ends } : {}),
      ...(failed ? { failed } : {})
    })
  }
  return new Map([...calls].map(([turnId, turn]) => [turnId, [...turn.values()]]))
}

const SCORED_TOOLS = new Set(['followUp', 'stopTask', 'saveSchedule'])

export interface FollowUpLineScore {
  index: number
  expected: { followUp: FollowUpMode | 'none'; stopTask?: boolean; schedule: boolean; scheduleEnds?: boolean }
  /** The modes `followUp` was called with in this line's turn, in call order. */
  followUpModes: string[]
  stopTaskCalls: number
  scheduleCalls: number
  /** How many of those saves named an end. */
  scheduleEndCalls: number
  /** Every other tool the turn called, by name: what the agent reached for instead. */
  otherTools: string[]
  replied: boolean
  met: boolean
}

export interface FollowUpChoiceScore {
  /** False when a line's turn is not in the events: the trial measured the apparatus, not the model. */
  valid: boolean
  lines: FollowUpLineScore[]
  metrics: {
    lines: number
    linesMet: number
    /** `followUp` called, with a mode other than the expected one. */
    wrongMode: number
    /** A follow-up was expected and none was taken in that turn. */
    missedFollowUp: number
    /** `followUp` called where none was expected: answered-now requests and unclear ones that needed a question first. */
    unwantedFollowUp: number
    missedStop: number
    unwantedStop: number
    /** A schedule was expected and none was saved in that turn. */
    missedSchedule: number
    /** A schedule was saved where none was expected: work asked for once is a follow-up's. */
    unwantedSchedule: number
    /** A schedule was saved without the end that was asked for, or with one nobody asked for. */
    wrongScheduleEnd: number
    missedReplies: number
  }
}

/** Scores a finished trial: each line's turn against what that line expects, from the verdict's lines and the run's events. */
export function scoreFollowUpChoice(verdict: GameVerdict, events: readonly unknown[]): FollowUpChoiceScore {
  const byTurn = toolCallsByTurn(events)
  const started = events.flatMap((raw) => {
    const event = record(raw)
    return event?.type === 'turn.started' && typeof event.turnId === 'string' ? [event.turnId] : []
  })
  const outcome = (record(verdict.outcome)?.lines ?? []) as Record<string, unknown>[]
  let valid = true
  const lines = outcome.map((line): FollowUpLineScore => {
    // A turn's id ends with the platform message it answers.
    const turnId = started.find((id) => id.endsWith(String(line.messageId)))
    if (turnId === undefined) valid = false
    const calls = turnId !== undefined ? (byTurn.get(turnId) ?? []) : []
    // A call that failed took, ended and saved nothing, as when an agent first calls a tool bare to read what it takes.
    const taken = calls.filter((call) => !call.failed)
    const followUpModes = taken.filter((call) => call.tool === 'followUp').map((call) => call.mode ?? 'unknown')
    const stopTaskCalls = taken.filter((call) => call.tool === 'stopTask').length
    const saves = taken.filter((call) => call.tool === 'saveSchedule')
    const scheduleCalls = saves.length
    const scheduleEndCalls = saves.filter((call) => call.ends === true).length
    // Names only: a runtime's display title can carry a path or a command.
    const otherTools = [...new Set(calls.map((call) => call.tool))].filter(
      (tool) => !SCORED_TOOLS.has(tool) && /^[A-Za-z][A-Za-z0-9_]*$/.test(tool)
    )
    const expected = {
      followUp: line.followUp as FollowUpMode | 'none',
      ...(typeof line.stopTask === 'boolean' ? { stopTask: line.stopTask } : {}),
      schedule: line.schedule === true,
      ...(typeof line.scheduleEnds === 'boolean' ? { scheduleEnds: line.scheduleEnds } : {})
    }
    // Every save of the turn counts: one saved without its end runs until a person deletes it.
    const endMet =
      expected.scheduleEnds === undefined ||
      scheduleCalls === 0 ||
      (expected.scheduleEnds ? scheduleEndCalls === scheduleCalls : scheduleEndCalls === 0)
    const scheduleMet = scheduleCalls > 0 === expected.schedule && endMet
    const stopMet = expected.stopTask === undefined || stopTaskCalls > 0 === expected.stopTask
    const modeMet =
      expected.followUp === 'none'
        ? followUpModes.length === 0
        : followUpModes.length > 0 && followUpModes.every((mode) => mode === expected.followUp)
    const replied = line.replied === true
    return {
      index: Number(line.index),
      expected,
      followUpModes,
      stopTaskCalls,
      scheduleCalls,
      scheduleEndCalls,
      otherTools,
      replied,
      met: modeMet && stopMet && scheduleMet && replied
    }
  })
  const count = (test: (line: FollowUpLineScore) => boolean) => lines.filter(test).length
  return {
    valid,
    lines,
    metrics: {
      lines: lines.length,
      linesMet: count((line) => line.met),
      wrongMode: count(
        (line) =>
          line.expected.followUp !== 'none' && line.followUpModes.some((mode) => mode !== line.expected.followUp)
      ),
      missedFollowUp: count((line) => line.expected.followUp !== 'none' && line.followUpModes.length === 0),
      unwantedFollowUp: count((line) => line.expected.followUp === 'none' && line.followUpModes.length > 0),
      missedStop: count((line) => line.expected.stopTask === true && line.stopTaskCalls === 0),
      unwantedStop: count((line) => line.expected.stopTask === false && line.stopTaskCalls > 0),
      missedSchedule: count((line) => line.expected.schedule && line.scheduleCalls === 0),
      unwantedSchedule: count((line) => !line.expected.schedule && line.scheduleCalls > 0),
      wrongScheduleEnd: count(
        (line) =>
          line.expected.scheduleEnds !== undefined &&
          line.scheduleCalls > 0 &&
          (line.expected.scheduleEnds ? line.scheduleEndCalls < line.scheduleCalls : line.scheduleEndCalls > 0)
      ),
      missedReplies: count((line) => !line.replied)
    }
  }
}

/** Reads a run's `events.jsonl`. */
export function readRunEvents(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((row) => row.trim().length > 0)
    .map((row) => JSON.parse(row) as unknown)
}

/** Scripted hosts: `expected` calls what each line expects, `eager` takes a `do` follow-up on every line and ends nothing. */
export function scriptedFollowUpHostFactory(
  policy: 'expected' | 'eager',
  lines: readonly FollowUpLine[],
  botUserId: string
): (agent: { id: string }, onUpdate: (sessionId: string, update: unknown) => void) => unknown {
  const texts = lines.map((line) => line.text.replaceAll('{bot}', `<@${botUserId}>`))
  return (agent, onUpdate) => {
    let sessions = 0
    let calls = 0
    const call = (sessionId: string, tool: string, rawInput: Record<string, unknown>): void => {
      calls += 1
      onUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `scripted-${calls}`,
        title: `mcp__agentconnect__${tool}`,
        kind: 'other',
        status: 'completed',
        rawInput
      })
    }
    return {
      start: async () => {},
      newSession: async () => `scripted-${agent.id.slice(0, 8)}-${(sessions += 1)}`,
      hasSession: () => true,
      modelOptions: () => ({ current: 'scripted-follow-up', models: ['scripted-follow-up'] }),
      prompt: async (sessionId: string, blocks: { text?: string }[]) => {
        const prompt = blocks.map((block) => block.text ?? '').join('\n')
        // A prompt may carry earlier lines as thread context: the turn answers the latest one it holds.
        const line = lines[texts.reduce((last, text, index) => (prompt.includes(text) ? index : last), -1)]
        if (policy === 'eager') call(sessionId, 'followUp', { mode: 'do' })
        else if (line !== undefined) {
          if (line.followUp !== 'none') call(sessionId, 'followUp', { mode: line.followUp })
          if (line.stopTask) call(sessionId, 'stopTask', { taskId: 'scripted' })
          if (line.schedule)
            call(sessionId, 'saveSchedule', {
              schedule: '0 9 * * MON-FRI',
              timezone: 'UTC',
              ...(line.scheduleEnds ? { until: '2099-01-01T00:00:00Z' } : {})
            })
        }
        onUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Noted.' } })
        return { stopReason: 'end_turn' }
      },
      cancel: async () => {},
      stop: async () => {}
    }
  }
}

export interface FollowUpChoiceRunOptions {
  seed?: number
  artifactDir: string
  lines: FollowUpLine[]
  timeoutMs?: number
  /** Scripted host policy when no real subject is given (default `expected`). */
  scriptedPolicy?: 'expected' | 'eager'
  subject?: GameSubjectSpec
  keepSubject?: boolean
  /** Replaces the real subject agent's description, so the case owns its role instead of the template. */
  agentDescription?: string
}

/** Runs one thread through a real daemon; a real subject is preflighted so an unlaunchable runtime fails loudly. */
export async function runFollowUpChoice(options: FollowUpChoiceRunOptions): Promise<CollaborationGameResult> {
  const seed = options.seed ?? 42
  const subjectSpec: GameSubjectSpec = options.subject ?? { kind: 'scripted' }
  const topology = compileTopology({
    game: 'follow-up-choice',
    seed,
    agents: [{ id: 'team-assistant' }],
    rooms: [{ id: 'team-channel', platform: 'slack', members: ['team-assistant'] }]
  })
  const world = new ArenaWorld(topology)
  const game = new FollowUpChoiceGame(world, 'team-channel', options.lines)
  const subject = prepareGameSubject(topology, subjectSpec)
  try {
    // `saveSchedule` is offered only at the settings level, where a request has two tools to choose between.
    const agentPath = join(subject.root, 'agents', topology.agents[0]!.agentId, 'agent.json')
    const agent = JSON.parse(readFileSync(agentPath, 'utf8')) as Record<string, unknown>
    const description =
      subjectSpec.kind === 'real' && options.agentDescription !== undefined
        ? { description: options.agentDescription }
        : {}
    writeFileSync(agentPath, `${JSON.stringify({ ...agent, ...description, chatActions: 'settings' }, null, 2)}\n`, {
      mode: 0o600
    })
    if (subjectSpec.kind === 'real') await preflightRealSubject(subject.root)
    const runner = new CollaborationGameRunner({
      root: subject.root,
      world: game,
      artifactDir: options.artifactDir,
      game: 'follow-up-choice',
      seed,
      mode: 'deterministic',
      subjectKind: subjectSpec.kind,
      ...(subjectSpec.kind === 'scripted'
        ? {
            hostFactory: scriptedFollowUpHostFactory(
              options.scriptedPolicy ?? 'expected',
              options.lines,
              topology.integrations[0]!.botUserId
            ) as never
          }
        : {}),
      capabilityProfile: { memory: 'off' },
      limits: {
        maxSteps: options.lines.length + 2,
        timeoutMs: options.timeoutMs ?? (subjectSpec.kind === 'scripted' ? 60_000 : 10 * 60_000)
      },
      agents: topology.agents.map((agent) => ({ agentId: agent.agentId, name: agent.alias })),
      secrets: subject.secrets
    })
    return await runner.run()
  } finally {
    if (!options.keepSubject) subject.cleanup()
  }
}
