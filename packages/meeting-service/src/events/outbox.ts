// The event outbox's sender (google-meeting-service.md §9.3): batches to the Control Plane, at least once, in order per meeting.
import { readFileSync } from 'node:fs'
import {
  MEETING_SERVICE_EVENTS_PATH,
  MeetingServiceEventsResult,
  type MeetingServiceEventsBody
} from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import type { PrismaClient } from '../persistence/prisma.js'

export const EVENTS_PATH = MEETING_SERVICE_EVENTS_PATH
/** The most events in one request. */
export const BATCH_MAX = 100
/** The Control Plane waits up to 10 s per event for its daemon, so a batch gets longer. */
export const SEND_TIMEOUT_MS = 30_000
/** Delivered rows are deleted after a day (§10.4). */
export const DELIVERED_KEEP_MS = 86_400_000
/** `speech` older than this is given up: its moment has passed (§9.3). */
export const SPEECH_KEEP_MS = 2 * 60_000
const PRUNE_EVERY_MS = 3_600_000

/** The wait before the next try after `attempts` tries: 5 s doubling, at most 5 minutes. */
export function outboxBackoffMs(attempts: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 5 * 60_000)
}

export class OutboxError extends Error {
  override name = 'OutboxError'
}

export interface EventSenderDeps {
  prisma: PrismaClient
  clock: Clock
  /** CP_INTERNAL_URL. */
  controlPlaneUrl: string
  /** MEETING_CP_TOKEN_FILE, read for every request so a rotated token is used. */
  tokenFile: string
  maxAgeSec: number
  fetch?: typeof fetch
  readFile?: (path: string) => string
  log?: (event: string, fields?: Record<string, unknown>) => void
}

interface Due {
  id: string
  meeting_id: string
  seq: number
  kind: string
  created_at: Date
  attempts: number
  route_ticket: string
}

export class EventSender {
  private prunedAt = 0

  constructor(private readonly deps: EventSenderDeps) {}

  /** Sends what is due: `speech` in a request of its own, so what refuses it refuses nothing else; returns how many were delivered. */
  async send(): Promise<number> {
    const { prisma, clock } = this.deps
    const now = clock.now()
    await this.expire(now)
    await this.prune(now)
    // A meeting's event waits while an earlier one of it is still undelivered, so the daemon sees them in order; nothing waits for `speech`.
    const due = await prisma.$queryRaw<Due[]>`
      SELECT o.id, o.meeting_id, o.seq, o.kind::text AS kind, o.created_at, o.attempts, m.route_ticket
      FROM event_outbox o JOIN meeting m ON m.id = o.meeting_id
      WHERE o.delivered_at IS NULL AND o.dropped_reason IS NULL AND o.next_attempt_at <= ${now} AND m.route_ticket <> ''
        AND NOT EXISTS (
          SELECT 1 FROM event_outbox e
          WHERE e.meeting_id = o.meeting_id AND e.seq < o.seq AND e.kind <> 'speech' AND e.delivered_at IS NULL AND e.dropped_reason IS NULL)
      ORDER BY o.created_at, o.seq
      LIMIT ${BATCH_MAX}`
    const speech = due.filter((row) => row.kind === 'speech')
    const others = due.filter((row) => row.kind !== 'speech')
    const delivered = await Promise.all([speech, others].map((batch) => this.sendBatch(batch)))
    return delivered.reduce((sum, count) => sum + count, 0)
  }

  private async sendBatch(due: Due[]): Promise<number> {
    const { prisma, clock } = this.deps
    if (due.length === 0) return 0
    const body: MeetingServiceEventsBody = {
      events: due.map((row) => ({
        id: row.id,
        route: row.route_ticket,
        meetingId: row.meeting_id,
        seq: row.seq,
        kind: row.kind as MeetingServiceEventsBody['events'][number]['kind'],
        at: row.created_at.toISOString()
      }))
    }
    // Counted before the request, so what is said while it is under way makes an event of its own (§8.5).
    await prisma.eventOutbox.updateMany({
      where: { id: { in: due.map((row) => row.id) } },
      data: { attempts: { increment: 1 } }
    })
    let results: Map<string, { status: string; code?: string }>
    try {
      results = await this.post(body)
    } catch (error) {
      this.log('events-send-failed', { count: due.length, error: errorName(error) })
      results = new Map()
    }
    let delivered = 0
    const answeredAt = clock.now()
    // Only a row still pending is changed: another leader may have settled it meanwhile, and delivery is at least once.
    for (const row of due) {
      const result = results.get(row.id)
      const pending = { id: row.id, deliveredAt: null, droppedReason: null }
      if (result?.status === 'delivered') {
        delivered++
        // One transaction, so a delivered `ready` always leaves the stamp the console's "Meeting notes" reads after the row is pruned (§14).
        await prisma.$transaction([
          prisma.eventOutbox.updateMany({
            where: pending,
            data: { deliveredAt: answeredAt }
          }),
          ...(row.kind === 'ready'
            ? [
                prisma.meeting.updateMany({
                  where: { id: row.meeting_id, readyDeliveredAt: null },
                  data: { readyDeliveredAt: answeredAt }
                })
              ]
            : [])
        ])
      } else if (result?.status === 'rejected') {
        this.log('event-rejected', { meeting: row.meeting_id, seq: row.seq, code: result.code ?? 'rejected' })
        await prisma.eventOutbox.updateMany({
          where: pending,
          data: { droppedReason: result.code ?? 'rejected' }
        })
      } else {
        await prisma.eventOutbox.updateMany({
          where: pending,
          data: {
            nextAttemptAt: new Date(answeredAt.getTime() + outboxBackoffMs(row.attempts + 1))
          }
        })
      }
    }
    if (delivered > 0) this.log('events-delivered', { count: delivered })
    return delivered
  }

  /** The age of the oldest undelivered event, in seconds; for the lag alert (§16). */
  async lagSeconds(): Promise<number> {
    const oldest = await this.deps.prisma.eventOutbox.findFirst({
      where: { deliveredAt: null, droppedReason: null },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true }
    })
    return oldest ? Math.max(0, (this.deps.clock.now().getTime() - oldest.createdAt.getTime()) / 1000) : 0
  }

  private async post(body: MeetingServiceEventsBody): Promise<Map<string, { status: string; code?: string }>> {
    const token = (this.deps.readFile ?? ((p: string) => readFileSync(p, 'utf8')))(this.deps.tokenFile).trim()
    let res: Response
    try {
      res = await (this.deps.fetch ?? fetch)(`${this.deps.controlPlaneUrl}${EVENTS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      })
    } catch (error) {
      throw new OutboxError(`control plane unreachable: ${error instanceof Error ? error.name : 'error'}`)
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new OutboxError(`control plane answered HTTP ${res.status}`)
    }
    const parsed = MeetingServiceEventsResult.safeParse(await res.json().catch(() => undefined))
    if (!parsed.success) throw new OutboxError('control plane answered in an unknown shape')
    return new Map(parsed.data.results.map((r) => [r.id, { status: r.status, ...(r.code ? { code: r.code } : {}) }]))
  }

  /** Undelivered events older than MEETING_OUTBOX_MAX_AGE_SEC, or with no route, are dropped; `speech` much sooner. */
  private async expire(now: Date): Promise<void> {
    const dropped = await this.deps.prisma.eventOutbox.updateMany({
      where: {
        deliveredAt: null,
        droppedReason: null,
        OR: [
          { createdAt: { lt: new Date(now.getTime() - this.deps.maxAgeSec * 1000) } },
          { kind: 'speech', createdAt: { lt: new Date(now.getTime() - SPEECH_KEEP_MS) } }
        ]
      },
      data: { droppedReason: 'expired' }
    })
    if (dropped.count > 0) this.log('events-expired', { count: dropped.count })
    // An operator's test join has no session to wake.
    await this.deps.prisma.eventOutbox.updateMany({
      where: { deliveredAt: null, droppedReason: null, meeting: { routeTicket: '' } },
      data: { droppedReason: 'no_route' }
    })
  }

  private async prune(now: Date): Promise<void> {
    if (now.getTime() - this.prunedAt < PRUNE_EVERY_MS) return
    this.prunedAt = now.getTime()
    await this.deps.prisma.eventOutbox.deleteMany({
      where: { deliveredAt: { lt: new Date(now.getTime() - DELIVERED_KEEP_MS) } }
    })
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}
