// A meeting's requests for approval (google-meeting-service.md §8.5): asked with one line in the chat, decided by a member, then done by the daemon itself.
import { randomUUID } from 'node:crypto'
import type {
  AgentPermissionOption,
  MeetingApproval,
  MeetingApprovalDecision,
  MeetingApprovalDecisionResult,
  MeetingApprovalsRequest,
  MeetingApprovalsResult,
  MeetingApprovalState
} from '@agentconnect.md/protocol'
import type {
  ApprovalContent,
  HeldTool,
  MeetingApprovalRow,
  MeetingApprovalStore,
  MeetingOf
} from '../store/meeting-approvals.js'
import type { MeetingSession } from '../store/meeting-service.js'

/** How long a request waits for a member. */
export const APPROVAL_WAITS_MS = 10 * 60_000
/** How long a settled one stays in the box. */
export const APPROVAL_SHOWN_MS = 60_000
/** An approved one this process does not work on, and nobody finished for so long, was cut off by a restart. */
export const APPROVAL_CUT_OFF_MS = 6 * 60_000
/** How long a round, and so a request of the runtime, waits at most. */
const RUNTIME_WAITS_MS = 5 * 60_000
const LISTED_MAX = 200
const RESULT_MAX = 20_000

export const OUTCOME_UNKNOWN = 'The daemon stopped while it was being done, so it is not known whether it was.'

/** How long a line of the daemon's, or an approved answer, waits before it tries the chat again: the chat's own interval. */
export const CALL_LINE_RETRY_MS = 10_000
/** Tries of one such post; the chat may refuse it because others post, or for good. */
const CALL_LINE_TRIES = 12

/** What the current round is asked, and when it is cut. */
export interface MeetingAsk {
  askedBy: string[]
  question: string
  endsAt?: number
}

/** One request the runtime holds, or held until a moment ago. */
export interface RuntimeApproval {
  id: string
  command: string
  state: Extract<MeetingApprovalState, 'pending' | 'approved' | 'declined' | 'expired'>
  createdAt: number
  decidedByUserId?: string
  decidedAt?: number
  options?: AgentPermissionOption[]
}

export interface MeetingApprovalsPort {
  store(): MeetingApprovalStore
  now(): number
  /** The meeting's own session here; undefined when there is none. */
  session(at: MeetingOf): Promise<MeetingSession | undefined>
  /** What the session's round is asked now; undefined outside one. */
  asked(session: MeetingSession): MeetingAsk | undefined
  /** The notes page, where a request is answered; undefined while there is none. */
  link(session: MeetingSession): string | undefined
  sleep(ms: number): Promise<void>
  /** Post one message in the meeting's chat; rejects when it was not posted, with the service's code. */
  post(session: MeetingSession, text: string): Promise<void>
  /** Run an approved tool, with exactly these arguments. */
  run(session: MeetingSession, held: HeldTool): Promise<unknown>
  /** What the agent's runtime asks in this session, and what was settled since `since`. */
  runtime(session: MeetingSession, since: number): Promise<RuntimeApproval[]>
  decideRuntime(
    session: MeetingSession,
    decision: MeetingApprovalDecision
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  /** A tool was done or could not be: the agent is told in a round that starts now. */
  settled(session: MeetingSession): void
  /** The agent's secrets taken out of what the console is shown. */
  mask<T>(agentId: string, value: T): T
  log: { info(message: string): void; warn(message: string): void }
}

/** The line that announces what waits, always in English. */
export function approvalLine(kinds: ReadonlyArray<'answer' | 'action'>, link: string): string {
  const from = 'approval from a member of the organization. Please review'
  if (kinds.length > 1) return `${kinds.length} requests need ${from} them here: ${link}`
  return `${kinds[0] === 'answer' ? 'My answer' : 'An action'} needs ${from} it here: ${link}`
}

/** How approved actions ended, by number; `unknown` when the daemon stopped while one ran. */
interface Ended {
  done: number
  failed: number
  unknown: number
}

const ONE_ENDED: Record<keyof Ended, string> = {
  done: 'The approved action is done.',
  failed: 'The approved action failed.',
  unknown: 'It is not known whether the approved action was done.'
}

const STATES = ['done', 'failed', 'unknown'] as const
const total = (ended: Ended): number => ended.done + ended.failed + ended.unknown

/** The line that tells the call how approved actions ended, always in English; it names nothing of them, so it needs no approval. */
export function outcomeLine(ended: Ended): string {
  const states = STATES.filter((state) => ended[state] > 0)
  if (states.length === 1 && ended[states[0]!] === 1) return ONE_ENDED[states[0]!]
  return `Approved actions: ${states.map((state) => `${ended[state]} ${state === 'unknown' ? 'not known' : state}`).join(', ')}.`
}

/** What a session's call has not been told of yet. */
interface Untold {
  ended: Ended
  /** The requests that were not announced, by id. */
  requests: Map<string, 'answer' | 'action'>
  tries: number
}

export class MeetingApprovals {
  /** The approved ones this process works on. */
  private readonly working = new Set<string>()
  /** By session; an entry means that somebody is posting it. */
  private readonly untold = new Map<string, Untold>()

  constructor(private readonly port: MeetingApprovalsPort) {}

  /** Put one answer or tool before the members; undefined when there is no page to approve it on. */
  async ask(session: MeetingSession, content: ApprovalContent): Promise<string | undefined> {
    const link = this.port.link(session)
    if (link === undefined) return undefined
    const now = this.port.now()
    const { askedBy, question } = this.port.asked(session) ?? { askedBy: [], question: '' }
    const id = randomUUID()
    await this.port.store().add({
      id,
      meetingId: session.meetingId,
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      content,
      askedBy,
      question,
      state: 'pending',
      createdAt: now,
      expiresAt: now + APPROVAL_WAITS_MS,
      changedAt: now
    })
    this.announce(session, id, content.kind === 'answer' ? 'answer' : 'action')
    return id
  }

  /** Say in the chat that a request waits; one that cannot be announced still waits in the box. */
  announce(session: MeetingSession, id: string, kind: 'answer' | 'action'): void {
    void this.tellCall(session, ({ requests }) => requests.set(id, kind))
  }

  /** Whether nobody has decided a request, of ours or of the runtime, and its time has not run out. */
  private async waits(session: MeetingSession, id: string): Promise<boolean> {
    const now = this.port.now()
    const row = await this.port.store().get(session, id)
    if (row) return row.state === 'pending' && row.expiresAt > now
    return (await this.port.runtime(session, now)).some((request) => request.id === id && request.state === 'pending')
  }

  /** `meeting/approvals`: what waits, and what was settled in the last minute, the oldest first. */
  async list(req: MeetingApprovalsRequest): Promise<MeetingApprovalsResult> {
    const session = await this.port.session(req)
    if (!session) return NO_MEETING
    await this.tidy(req)
    const since = this.port.now() - APPROVAL_SHOWN_MS
    const [rows, runtime] = await Promise.all([this.port.store().shown(req, since), this.port.runtime(session, since)])
    const asked = this.port.asked(session)
    // Masked before it is cut to size, since a mask can be longer than what it hides.
    const mask = <T>(value: T): T => this.port.mask(req.agentId, value)
    const approvals = [
      ...rows.map((row) => shownRow(mask(row))),
      ...runtime.map((request) => shownRuntime(mask(request), mask(asked)))
    ]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-LISTED_MAX)
    return { ok: true, approvals }
  }

  /** `meeting/approval-decision`: settles a request once; what was approved is done after the answer. */
  async decide(req: MeetingApprovalDecision): Promise<MeetingApprovalDecisionResult> {
    const session = await this.port.session(req)
    if (!session) return NO_MEETING
    await this.tidy(req)
    const store = this.port.store()
    const row = await store.get(req, req.approvalId)
    if (!row) return await this.decideRuntime(session, req)
    const state = req.decision === 'approve' ? 'approved' : 'declined'
    const now = this.port.now()
    if (!(await store.decide(req, row.id, { state, userId: req.userId, now })))
      return settled((await store.get(req, row.id))?.state ?? row.state)
    this.port.log.info(`meetings: request ${row.id} of meeting ${req.meetingId} was ${state}`)
    if (state === 'approved') {
      this.working.add(row.id)
      void this.carryOut(session, row)
        .catch((error: unknown) =>
          this.port.log.warn(`meetings: request ${row.id} was not settled: ${messageOf(error)}`)
        )
        .finally(() => this.working.delete(row.id))
    }
    return { ok: true, state }
  }

  private async decideRuntime(
    session: MeetingSession,
    req: MeetingApprovalDecision
  ): Promise<MeetingApprovalDecisionResult> {
    const since = this.port.now() - APPROVAL_SHOWN_MS
    const of = async () => (await this.port.runtime(session, since)).find((request) => request.id === req.approvalId)
    const request = await of()
    if (!request) return { ok: false, code: 'not_found', message: 'There is no such request in this meeting.' }
    if (!req.agentRule)
      return { ok: false, code: 'not_allowed', message: 'Only somebody this agent lets approve can answer this.' }
    if (request.state !== 'pending') return settled(request.state)
    const answered = await this.port.decideRuntime(session, req)
    if (answered.ok) return { ok: true, state: req.decision === 'approve' ? 'approved' : 'declined' }
    // Somebody else answered in between, or the answer itself was refused.
    const now = await of()
    return now && now.state !== 'pending'
      ? settled(now.state)
      : { ok: false, code: 'unavailable', message: answered.reason.slice(0, 1000) }
  }

  private async carryOut(session: MeetingSession, { id, content }: MeetingApprovalRow): Promise<void> {
    let state: 'done' | 'failed' = 'done'
    let result: string | undefined
    try {
      if (content.kind === 'answer') await this.postWhenFree(session, content.text)
      else result = resultText(await this.port.run(session, content))
    } catch (error) {
      state = 'failed'
      result = messageOf(error)
    }
    await this.port.store().finish(id, state, result, this.port.now())
    if (content.kind === 'tool') void this.tellCall(session, ({ ended }) => ended[state]++)
    // An answer that was posted is in the chat; anything else the agent has to hear of.
    if (content.kind === 'tool' || state === 'failed') this.port.settled(session)
  }

  /** Post an approved answer once the chat's interval lets it through; it fails when the call ends before, or the chat never takes it. */
  private async postWhenFree(session: MeetingSession, text: string): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.port.post(session, text)
      } catch (error) {
        if (codeOf(error) !== 'rate_limited' || tries >= CALL_LINE_TRIES) throw error
      }
      await this.port.sleep(CALL_LINE_RETRY_MS)
    }
  }

  /** Tell the call how approved actions ended and what waits; what comes while the chat refuses a line shares the next one. */
  private async tellCall(session: MeetingSession, add: (untold: Untold) => void): Promise<void> {
    const key = session.sessionKey
    const posting = this.untold.get(key)
    const untold = posting ?? { ended: { done: 0, failed: 0, unknown: 0 }, requests: new Map(), tries: 0 }
    add(untold)
    untold.tries = 0
    if (posting) return
    this.untold.set(key, untold)
    const { ended, requests } = untold
    while (total(ended) > 0 || requests.size > 0) {
      const told = { ...ended }
      const asked = [...requests]
      try {
        const line = await this.callLine(session, told, asked)
        if (line) await this.port.post(session, line)
      } catch (error) {
        if (codeOf(error) === 'rate_limited' && ++untold.tries < CALL_LINE_TRIES) {
          await this.port.sleep(CALL_LINE_RETRY_MS)
          continue
        }
        this.port.log.warn(
          `meetings: the call of meeting ${session.meetingId} was not told what waits or how an action ended: ${messageOf(error)}`
        )
      }
      for (const state of STATES) ended[state] -= told[state]
      for (const [id] of asked) requests.delete(id)
    }
    this.untold.delete(key)
  }

  /** One line for all of it; a request that was decided meanwhile is left out, and '' means that nothing is left to say. */
  private async callLine(session: MeetingSession, ended: Ended, asked: Array<[string, 'answer' | 'action']>) {
    const waiting: Array<'answer' | 'action'> = []
    for (const [id, kind] of asked) if (await this.waits(session, id)) waiting.push(kind)
    const link = this.port.link(session)
    return [
      ...(total(ended) > 0 ? [outcomeLine(ended)] : []),
      ...(waiting.length > 0 && link !== undefined ? [approvalLine(waiting, link)] : [])
    ].join(' ')
  }

  /** The call is over: what waits is dropped. */
  async drop(at: MeetingOf): Promise<void> {
    await this.port.store().drop(at, this.port.now())
  }

  /** What became of the requests the agent was not told of yet; `told` marks them once its round has them. */
  async outcomes(at: MeetingOf): Promise<{ rows: MeetingApprovalRow[]; told(): Promise<void> }> {
    await this.tidy(at)
    const rows = await this.port.store().untold(at)
    return { rows, told: () => this.port.store().tell(rows.map((row) => row.id)) }
  }

  /** Settle what ran out, and what a restart cut off: that is never done again. */
  private async tidy(at: MeetingOf): Promise<void> {
    const store = this.port.store()
    const now = this.port.now()
    await store.expire(at, now)
    for (const id of await store.stuck(at, now - APPROVAL_CUT_OFF_MS))
      if (!this.working.has(id) && (await store.finish(id, 'failed', OUTCOME_UNKNOWN, now))) {
        const [row, session] = await Promise.all([store.get(at, id), this.port.session(at)])
        if (session && row?.content.kind === 'tool') void this.tellCall(session, ({ ended }) => ended.unknown++)
      }
  }
}

const NO_MEETING = {
  ok: false as const,
  code: 'not_found' as const,
  message: 'This agent has no session in that meeting.'
}

const settled = (state: MeetingApprovalState): MeetingApprovalDecisionResult => ({
  ok: false,
  code: 'settled',
  message: 'This request was settled before.',
  state
})

const iso = (at: number): string => new Date(at).toISOString()

function shownRow(row: MeetingApprovalRow): MeetingApproval {
  const base = {
    id: row.id,
    state: row.state,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    ...shownAsk(row),
    ...(row.decidedByUserId ? { decidedByUserId: row.decidedByUserId } : {}),
    ...(row.decidedAt !== undefined ? { decidedAt: iso(row.decidedAt) } : {}),
    ...(row.state === 'failed' && row.result ? { error: row.result.slice(0, 1000) } : {})
  }
  return row.content.kind === 'answer'
    ? { ...base, kind: 'answer', answer: row.content.text.slice(0, 2000) }
    : { ...base, kind: 'tool', tool: row.content.tool }
}

function shownRuntime(request: RuntimeApproval, asked: MeetingAsk | undefined): MeetingApproval {
  // Only a request that still waits belongs to the round that is asked now.
  const ask = request.state === 'pending' ? asked : undefined
  return {
    id: request.id,
    kind: 'runtime',
    state: request.state,
    createdAt: iso(request.createdAt),
    expiresAt: iso(ask?.endsAt ?? request.createdAt + RUNTIME_WAITS_MS),
    ...shownAsk(ask ?? { askedBy: [], question: '' }),
    ...(request.decidedByUserId ? { decidedByUserId: request.decidedByUserId } : {}),
    ...(request.decidedAt !== undefined ? { decidedAt: iso(request.decidedAt) } : {}),
    runtime: { command: request.command.slice(0, 240), ...(request.options ? { options: request.options } : {}) }
  }
}

const shownAsk = ({ askedBy, question }: Pick<MeetingAsk, 'askedBy' | 'question'>) => ({
  askedBy: askedBy.slice(0, 50).map((name) => name.slice(0, 256)),
  question: question.slice(0, 4000)
})

const resultText = (result: unknown): string =>
  (typeof result === 'string' ? result : (JSON.stringify(result) ?? '')).slice(0, RESULT_MAX)

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | undefined)?.code

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
