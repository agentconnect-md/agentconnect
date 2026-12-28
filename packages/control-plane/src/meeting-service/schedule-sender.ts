// Sends the notetaker to scheduled joins (google-meeting-service.md §14.1): every replica looks, a transaction opens each occurrence once, and a repeated try is the same join.
import { meetUrl } from '@agentconnect.md/protocol/meetings'
import { canView } from '../authorization/policy.js'
import type { Clock, TimerHandle } from '../domain/clock.js'
import { AgentId, OrgId, SessionId } from '../domain/ids.js'
import type {
  AgentRepo,
  MeetingScheduleRepo,
  MeetingScheduleRunRecord,
  UserRepo,
  WebchatConversationRepo
} from '../persistence/ports.js'
import type { MeetingGrants } from './grants.js'
import { outOfCreditsRefusal, type MeetingJoiner, type MeetingJoinRefusalBody } from './join.js'

/** How long before its start a scheduled meeting is joined, as with an invite (§13). */
export const SCHEDULE_LEAD_MS = 60_000
/** A join without an answer is tried until this long after the start, then missed. */
export const SCHEDULE_RETRY_MS = 5 * 60_000
/** The wait before the next try. */
export const SCHEDULE_RETRY_EVERY_MS = 15_000
/** The longest a replica sleeps, so what another one scheduled or left behind is found in time. */
export const SCHEDULE_SWEEP_MAX_MS = 15_000
/** How long one try holds its run: longer than the join, its repeat and its checks take. */
export const SCHEDULE_CLAIM_MS = 60_000
/** An occurrence that was not sent is shown this long. */
export const SCHEDULE_RUN_RETENTION_MS = 30 * 24 * 60 * 60_000
const PRUNE_EVERY_MS = 60 * 60_000
const OPEN_BATCH = 50
// Meetings start on the hour, so several are sent at once.
const SENDERS = 8

/** Why an occurrence was refused beside the codes of the Join button. */
export const SCHEDULE_REFUSALS = {
  noAccess: 'AGENT_NOT_ACCESSIBLE',
  outOfCredits: 'OUT_OF_CREDITS',
  unknown: 'UNKNOWN'
} as const

export interface MeetingScheduleSenderDeps {
  schedules: MeetingScheduleRepo
  joiner: Pick<MeetingJoiner, 'send'>
  grants: Pick<MeetingGrants, 'sessionStatus'>
  conversations: Pick<WebchatConversationRepo, 'discardReservation'>
  agents: Pick<AgentRepo, 'get'>
  users: Pick<UserRepo, 'activeMember'>
  clock: Clock
  log: { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void }
}

const reasonOf = (body: MeetingJoinRefusalBody): string =>
  outOfCreditsRefusal(body) ? SCHEDULE_REFUSALS.outOfCredits : (body.code ?? SCHEDULE_REFUSALS.unknown)

export class MeetingScheduleSender {
  private timer: TimerHandle | undefined
  private stopped = true
  private prunedAt = 0

  constructor(private readonly deps: MeetingScheduleSenderDeps) {}

  start(): void {
    this.stopped = false
    this.arm(0)
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.deps.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  private arm(ms: number): void {
    if (this.stopped) return
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = undefined
      void this.tick()
        .catch((err: unknown) => this.deps.log.warn({ err }, 'scheduled meetings: sweep failed'))
        .then(() => this.wait())
        .then((next) => this.arm(next))
    }, ms)
  }

  private async wait(): Promise<number> {
    const next = await this.deps.schedules.nextWork(SCHEDULE_LEAD_MS).catch(() => null)
    const ms = next ? next.getTime() - this.deps.clock.now() : SCHEDULE_SWEEP_MAX_MS
    return Math.max(1_000, Math.min(ms, SCHEDULE_SWEEP_MAX_MS))
  }

  /** Opens every occurrence that is due and sends what is open; exposed for tests. */
  async tick(): Promise<void> {
    const { schedules, clock } = this.deps
    for (let taken = OPEN_BATCH; taken > 0;) {
      const now = clock.now()
      taken = await schedules.openDue(new Date(now + SCHEDULE_LEAD_MS), new Date(now), OPEN_BATCH)
    }
    await Promise.all(Array.from({ length: SENDERS }, () => this.drain()))
    if (clock.now() - this.prunedAt < PRUNE_EVERY_MS) return
    this.prunedAt = clock.now()
    await schedules.pruneRuns(new Date(clock.now() - SCHEDULE_RUN_RETENTION_MS))
  }

  private async drain(): Promise<void> {
    const { schedules, clock } = this.deps
    for (;;) {
      const now = clock.now()
      const run = await schedules.claimRun(new Date(now), new Date(now + SCHEDULE_CLAIM_MS))
      if (!run) return
      await this.send(run).catch(async (err: unknown) => {
        this.deps.log.warn({ err, runId: run.id, agentId: run.agentId }, 'scheduled meeting: not sent yet')
        await this.retry(run)
      })
    }
  }

  private retry(run: MeetingScheduleRunRecord): Promise<void> {
    return this.deps.schedules.releaseRun(run, new Date(this.deps.clock.now() + SCHEDULE_RETRY_EVERY_MS))
  }

  private async send(run: MeetingScheduleRunRecord): Promise<void> {
    const { schedules, agents, users, joiner, clock, log } = this.deps
    const about = { runId: run.id, agentId: run.agentId, sessionId: run.sessionId, tries: run.tries }
    if (clock.now() > run.startsAt.getTime() + SCHEDULE_RETRY_MS) return await this.settle(run, 'missed', null)
    const orgId = OrgId(run.orgId)
    const member = await users.activeMember(orgId, run.userId)
    // Suspended since it was opened; one who left has no run any more.
    if (!member) return await schedules.finishRun(run)
    const agent = await agents.get(orgId, AgentId(run.agentId))
    if (!agent || !canView(agent, { userId: member.userId, role: member.role }))
      return await this.settle(run, 'refused', SCHEDULE_REFUSALS.noAccess)
    const sent = await joiner.send(
      orgId,
      agent,
      run.userId,
      {
        url: meetUrl(run.meetingCode),
        record: run.record,
        joinMode: run.joinMode,
        ...(run.hosted ? { hosted: run.hosted } : {}),
        ...(run.allowLookups ? { allowLookups: true } : {})
      },
      { conversationId: run.id, sessionId: SessionId(run.sessionId), repeatable: true }
    )
    if (sent.kind === 'joined') {
      await schedules.finishRun(run)
      log.info({ ...about, meetingId: sent.meetingId }, 'scheduled meeting: joined')
    } else if (sent.kind === 'unanswered' || sent.passing) {
      const why = sent.kind === 'unanswered' ? { err: sent.err } : { refused: sent.body.code }
      log.warn({ ...about, ...why }, 'scheduled meeting: tried again later')
      await this.retry(run)
    } else await this.settle(run, 'refused', reasonOf(sent.body))
  }

  /** Gives an occurrence up, unless an earlier try did send the bot after all. */
  private async settle(
    run: MeetingScheduleRunRecord,
    state: 'refused' | 'missed',
    reason: string | null
  ): Promise<void> {
    const { schedules, conversations, log } = this.deps
    const about = { runId: run.id, agentId: run.agentId, sessionId: run.sessionId, tries: run.tries }
    const there = run.tries > 1 ? await this.wasSent(run) : false
    if (there) {
      await schedules.finishRun(run)
      log.info(about, 'scheduled meeting: an earlier try had joined')
      return
    }
    await schedules.settleRun(run, state, reason)
    // While the service cannot say, the conversation stays for the bot that may be on its way.
    if (there === false) await conversations.discardReservation(run.id)
    log.info({ ...about, reason }, `scheduled meeting: ${state}`)
  }

  private async wasSent(run: MeetingScheduleRunRecord): Promise<boolean | undefined> {
    try {
      const { meeting } = await this.deps.grants.sessionStatus(OrgId(run.orgId), run.agentId, null, run.sessionId)
      return meeting !== null
    } catch {
      return undefined
    }
  }
}
