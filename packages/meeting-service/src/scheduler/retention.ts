// Retention and cleanup (google-meeting-service.md §10.4): content past its expiry, old tickets, audit, history and usage.
import { evaluatePrefixExpiration, type ObjectTag } from '@agentconnect.md/object-store'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import { ObjectStoreError, type ObjectStore } from '../files/object-store.js'
import { Recordings } from '../files/recordings.js'
import type { PrismaClient } from '../persistence/prisma.js'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** How often each job runs (§10.4). */
export const RETENTION_EVERY_MS = HOUR_MS
export const TICKETS_EVERY_MS = 10 * 60_000
export const DAILY_EVERY_MS = DAY_MS
/** A ticket is deleted an hour after it expired. */
export const TICKET_KEEP_MS = HOUR_MS
/** A purged meeting's row and history stay this long (§3.3). */
export const PURGED_ROW_KEEP_DAYS = 90
/** A usage row stays a year (§10.4). */
export const USAGE_KEEP_DAYS = 365
/** Meetings purged per run at most, so one run cannot hold the leader for long. */
export const PURGE_MAX_PER_RUN = 200
/** One meeting's purge holds its lock across the object deletes, bounded by this. */
export const PURGE_TX_TIMEOUT_MS = 120_000
/** Object deletes in flight at once, so a long recording's hundreds of parts fit the transaction. */
export const PURGE_DELETE_CONCURRENCY = 16
/** An expired meeting still holding content this long past its expiry is the "retention not finishing" alert (§16). */
export const RETENTION_BEHIND_MS = DAY_MS

export interface RetentionOptions {
  retentionDays: number
  auditRetentionDays: number
  /** MEETING_S3_PREFIX, for the bucket lifecycle check. */
  prefix: string
  /** The tags MEETING_S3_TAGGING puts on every object, which a tag-filtered rule may match. */
  tags?: readonly ObjectTag[]
  /** The tags MEETING_S3_KEPT_TAGGING gives a kept recording, which no rule may expire (§7.3). */
  keptTags?: readonly ObjectTag[]
  /** MEETING_S3_KEPT_TAGGING itself, given to a kept transcript that does not carry it yet. */
  keptTagging?: string
}

/** The cut-off times of each job at `now`: rows older than a cut-off go. */
export function cutoffs(now: Date, options: Pick<RetentionOptions, 'auditRetentionDays'>) {
  const t = now.getTime()
  return {
    tickets: new Date(t - TICKET_KEEP_MS),
    audit: new Date(t - options.auditRetentionDays * DAY_MS),
    purgedRows: new Date(t - PURGED_ROW_KEEP_DAYS * DAY_MS),
    usage: new Date(t - USAGE_KEEP_DAYS * DAY_MS),
    behind: new Date(t - RETENTION_BEHIND_MS)
  }
}

/** Whether a job last run at `last` is due at `now`; one never run is due at once. */
export const due = (last: number | undefined, every: number, now: Date): boolean =>
  last === undefined || now.getTime() - last >= every

export type LifecycleVerdict =
  | { ok: true; days: number }
  | {
      ok: false
      level: 'error' | 'warn'
      problem: 'unreadable' | 'missing' | 'too_short' | 'too_long' | 'kept_expires'
      days?: number
      want: number
    }

/** The backstop the bucket's rules must give: retention plus one day, or retention alone for tagged objects, a test-only trade (§10.4). */
export function backstopDays(retentionDays: number, tags: readonly ObjectTag[] = []): number {
  return tags.length > 0 ? retentionDays : retentionDays + 1
}

/** Judges the bucket's rules for objects carrying `tags` against the backstop (§10.4); `xml` null means the bucket has none. */
export function judgeLifecycle(
  xml: string | null,
  prefix: string,
  retentionDays: number,
  tags: readonly ObjectTag[] = []
): LifecycleVerdict {
  const want = backstopDays(retentionDays, tags)
  const { days, shortestDays } =
    xml === null ? { days: undefined, shortestDays: undefined } : evaluatePrefixExpiration(xml, prefix, tags)
  // A rule shorter than the backstop deletes content agents may still read.
  if (shortestDays !== undefined && shortestDays < want)
    return { ok: false, level: 'error', problem: 'too_short', days: shortestDays, want }
  if (days === undefined) return { ok: false, level: 'error', problem: 'missing', want }
  if (days > want) return { ok: false, level: 'warn', problem: 'too_long', days, want }
  return { ok: true, days }
}

/** Whether a rule would expire a kept recording (§7.3); undefined when none does or no kept tag is set. */
export function keptExpiryDays(xml: string | null, prefix: string, keptTags: readonly ObjectTag[]): number | undefined {
  if (xml === null || keptTags.length === 0) return undefined
  return evaluatePrefixExpiration(xml, prefix, keptTags).shortestDays
}

/** Deletes every key, `concurrency` at a time; the first failure stops new deletes and rejects. */
export async function deleteAll(store: ObjectStore, keys: readonly string[], concurrency: number): Promise<void> {
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < keys.length) {
      const key = keys[next++]!
      try {
        await store.delete(key)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker))
}

export interface RetentionDeps {
  prisma: PrismaClient
  clock: Clock
  store: ObjectStore
  options: RetentionOptions
  log?: (event: string, fields?: Record<string, unknown>) => void
}

/** An audio file that holds sound. */
export const isReadyAudio = (file: { kind: string; state: string }): boolean =>
  file.kind === 'audio' && (file.state === 'ready' || file.state === 'partial')

/** A file a kept meeting keeps: its sound, its shared screens, and the final transcript shown beside the notes. */
export const isKept = (file: { kind: string; state: string }): boolean =>
  isReadyAudio(file) || (file.kind !== 'audio' && file.state === 'ready')

/** Tags a transcript as kept; false when the bucket's own rule has already taken it. */
export async function retagKept(store: ObjectStore, key: string, tagging: string): Promise<boolean> {
  try {
    await store.retag(key, tagging)
    return true
  } catch (error) {
    if (error instanceof ObjectStoreError && error.status === 404) return false
    throw error
  }
}

export class Retention {
  constructor(private readonly deps: RetentionDeps) {}

  /** Deletes the content of meetings past `expires_at`, oldest first; returns how many were purged. */
  async purge(): Promise<number> {
    const { prisma, clock } = this.deps
    const now = clock.now()
    const failed: string[] = []
    let purged = 0
    while (purged + failed.length < PURGE_MAX_PER_RUN) {
      const batch = await prisma.meeting.findMany({
        where: { purgedAt: null, expiresAt: { lte: now }, ...(failed.length > 0 ? { id: { notIn: failed } } : {}) },
        orderBy: { expiresAt: 'asc' },
        select: { id: true, orgId: true },
        take: 20
      })
      if (batch.length === 0) break
      for (const meeting of batch) {
        try {
          await this.purgeMeeting(meeting.id, meeting.orgId)
          purged++
        } catch (error) {
          failed.push(meeting.id)
          this.log('retention-meeting-failed', { meeting: meeting.id, error: errorName(error) })
        }
      }
    }
    const behind = await prisma.meeting.count({
      where: { purgedAt: null, expiresAt: { lte: cutoffs(now, this.deps.options).behind } }
    })
    this.log(behind > 0 ? 'retention-behind' : 'retention-done', { purged, failed: failed.length, behind })
    return purged
  }

  /** All under the meeting's lock, which the finalizer's writes take too: a failed delete rolls back and leaves the meeting to the next run; keys come from the rows, never a listing. */
  private async purgeMeeting(meetingId: string, orgId: string): Promise<void> {
    const { prisma, store, clock } = this.deps
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
        const meeting = await tx.meeting.findUniqueOrThrow({ where: { id: meetingId }, select: { purgedAt: true } })
        if (meeting.purgedAt) return
        const kept = await tx.meeting.findUniqueOrThrow({ where: { id: meetingId }, select: { recordingKeptAt: true } })
        const files = await tx.recordingFile.findMany({
          where: { meetingId },
          select: { id: true, kind: true, part: true, seq: true, objectKey: true, parts: true, state: true }
        })
        // The recording and transcript of a meeting with notes stay with their rows; everything else goes (§8.4).
        const held: typeof files = []
        const { keptTagging } = this.deps.options
        // A hold older than the transcript's own rule tagged the audio alone, so the transcript is tagged before it outlives retention.
        for (const file of kept.recordingKeptAt ? files.filter(isKept) : [])
          if (file.kind !== 'transcript' || !keptTagging || (await retagKept(store, file.objectKey, keptTagging)))
            held.push(file)
        const heldKeys = new Set(held.map((file) => file.objectKey))
        const keys = Recordings.objectKeys(orgId, meetingId, files).filter((key) => !heldKeys.has(key))
        await deleteAll(store, keys, PURGE_DELETE_CONCURRENCY)
        await tx.transcriptSegment.deleteMany({ where: { meetingId } })
        await tx.meetingParticipant.deleteMany({ where: { meetingId } })
        await tx.chatMessage.deleteMany({ where: { meetingId } })
        await tx.recordingFile.updateMany({
          where: { meetingId, id: { notIn: held.map((file) => file.id) } },
          data: { state: 'deleted', uploadId: null, parts: [], presenter: null }
        })
        await tx.meeting.update({ where: { id: meetingId }, data: { purgedAt: clock.now() } })
      },
      { timeout: PURGE_TX_TIMEOUT_MS }
    )
  }

  /** Sign-in tickets expired for an hour. */
  async pruneTickets(): Promise<number> {
    const { count } = await this.deps.prisma.signInTicket.deleteMany({
      where: { expiresAt: { lt: cutoffs(this.deps.clock.now(), this.deps.options).tickets } }
    })
    if (count > 0) this.log('tickets-pruned', { count })
    return count
  }

  /** Signature audit rows older than MEETING_AUDIT_RETENTION_DAYS. */
  async pruneAudit(): Promise<number> {
    const { count } = await this.deps.prisma.samlAudit.deleteMany({
      where: { at: { lt: cutoffs(this.deps.clock.now(), this.deps.options).audit } }
    })
    if (count > 0) this.log('audit-pruned', { count })
    return count
  }

  /** Rows of meetings purged 90 days ago, their history first, and usage rows a year old. */
  async pruneHistory(): Promise<{ meetings: number; usage: number }> {
    const { prisma, clock } = this.deps
    const cut = cutoffs(clock.now(), this.deps.options)
    // A meeting whose notes keep its recording keeps its row too (§8.4).
    const old = { purgedAt: { lt: cut.purgedRows }, recordingKeptAt: null }
    const meetings = await prisma.$transaction(async (tx) => {
      await tx.meetingStateHistory.deleteMany({ where: { meeting: old } })
      return (await tx.meeting.deleteMany({ where: old })).count
    })
    // A row that never got its end still goes a year after admission.
    const usage = (
      await prisma.meetingUsage.deleteMany({
        where: { OR: [{ endedAt: { lt: cut.usage } }, { endedAt: null, admittedAt: { lt: cut.usage } }] }
      })
    ).count
    if (meetings > 0 || usage > 0) this.log('history-pruned', { meetings, usage })
    return { meetings, usage }
  }

  /** The bucket's lifecycle backstop at scheduler start; never throws, the caller reports the verdict. */
  async checkBucketLifecycle(): Promise<LifecycleVerdict & { error?: string }> {
    const { retentionDays, prefix, tags = [], keptTags = [] } = this.deps.options
    try {
      const xml = await this.deps.store.bucketLifecycle()
      const verdict = judgeLifecycle(xml, prefix, retentionDays, tags)
      const kept = keptExpiryDays(xml, prefix, keptTags)
      if (!verdict.ok || kept === undefined) return verdict
      return { ok: false, level: 'error', problem: 'kept_expires', days: kept, want: verdict.days }
    } catch (error) {
      const want = backstopDays(retentionDays, tags)
      return { ok: false, level: 'error', problem: 'unreadable', want, error: errorName(error) }
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}
