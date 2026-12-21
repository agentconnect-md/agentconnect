// The scheduler leader's sweep (§5.3): assigned timeouts, lost pods and slots, drain, the pool's size, the fence, and uploads left open.
import { randomUUID } from 'node:crypto'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import type { MeetingServiceConfig } from '../config/env.js'
import type { EventSender } from '../events/outbox.js'
import type { KeptRecordings } from '../files/kept.js'
import type { Recordings } from '../files/recordings.js'
import type { Meetings } from '../meetings/meetings.js'
import type { PrismaClient } from '../persistence/prisma.js'
import { ASSIGNED_TIMEOUT_MS } from '../runner/hub.js'
import type { Pod, PodSlot } from '../generated/prisma/client.js'
import type { Finalizer } from '../transcription/final.js'
import { claimName, type ClusterPod, type PoolCluster } from './cluster.js'
import { DAILY_EVERY_MS, due, RETENTION_EVERY_MS, TICKETS_EVERY_MS, type Retention } from './retention.js'

/** How often the leader sweeps. */
export const SWEEP_INTERVAL_MS = 10_000
/** How often the leader sends due events, and looks for meetings to finalize. */
export const EVENTS_INTERVAL_MS = 2_000
export const FINALIZE_INTERVAL_MS = 15_000
/** How often the leader looks for a retention job that is due (§10.4). */
export const HOUSEKEEPING_INTERVAL_MS = 60_000
/** Outbox lag above this is logged for the alert (§16). */
export const OUTBOX_LAG_ALERT_SEC = 300
/** An upload whose attempt ended this long ago, on a pod still known, is finished with what arrived. */
export const UPLOAD_GRACE_MS = 30 * 60_000

const CLAIMED = ['starting', 'ready', 'draining'] as const

export interface SchedulerDeps {
  prisma: PrismaClient
  clock: Clock
  config: MeetingServiceConfig
  meetings: Meetings
  cluster: PoolCluster
  /** Finishes uploads left open; absent where no object store is configured. */
  recordings?: Recordings
  /** The final transcript and `ready` (§12.6); absent where no object store is configured. */
  finalizer?: Finalizer
  /** The outbox's sender to the Control Plane (§9.3). */
  events?: EventSender
  /** The retention jobs (§10.4); absent where no object store is configured. */
  retention?: Retention
  /** The daily check of recordings the meetings' notes keep (§10.4). */
  kept?: KeptRecordings
  log?: (event: string, fields?: Record<string, unknown>) => void
}

type PodRow = Pod & { slotRows: PodSlot[]; live: number }

export class Scheduler {
  /** When this replica took the Lease; silence before it, an api outage included, does not count toward the fence. */
  private leaderSince: number | undefined
  /** Container restart counts seen, by pod uid and slot, to notice a restart between two sweeps. */
  private readonly restarts = new Map<string, number>()
  /** Pods whose claim this replica deleted for silence, waiting for the cluster to report them gone. */
  private readonly fencedPods = new Set<string>()
  /** When outbox lag was last logged, at most once a minute. */
  private lagLoggedAt = 0
  /** When each retention job last ran on this replica; a new leader runs each at once. */
  private readonly ranAt = new Map<string, number>()

  constructor(private readonly deps: SchedulerDeps) {}

  startedLeading(): void {
    this.leaderSince = this.deps.clock.now().getTime()
    this.restarts.clear()
  }

  stoppedLeading(): void {
    this.leaderSince = undefined
  }

  get leading(): boolean {
    return this.leaderSince !== undefined
  }

  async sweep(): Promise<void> {
    if (!this.leading) return
    const now = this.deps.clock.now()
    const expired = await this.deps.meetings.expireAssigned(new Date(now.getTime() - ASSIGNED_TIMEOUT_MS))
    if (expired > 0) this.log('assigned-expired', { count: expired })
    const [pods, claims] = await Promise.all([this.deps.cluster.listPods(), this.deps.cluster.listClaims()])
    await this.observe(pods)
    await this.drain()
    await this.release(now)
    await this.scale()
    await this.sweepClaims(claims)
    await this.finishUploads(now)
  }

  /** Final transcripts of meetings that ended; a loop of its own, since one can take minutes. */
  async finalize(): Promise<number> {
    if (!this.leading || !this.deps.finalizer) return 0
    return this.deps.finalizer.run()
  }

  /** One batch of due events to the Control Plane. */
  async sendEvents(): Promise<number> {
    if (!this.leading || !this.deps.events) return 0
    const delivered = await this.deps.events.send()
    const lag = await this.deps.events.lagSeconds()
    const now = this.deps.clock.now().getTime()
    if (lag > OUTBOX_LAG_ALERT_SEC && now - this.lagLoggedAt >= 60_000) {
      this.lagLoggedAt = now
      this.log('outbox-lag', { seconds: Math.round(lag) })
    }
    return delivered
  }

  /** Runs each retention job that is due; one failing does not hold back the others, and waits for its next turn. */
  async housekeep(): Promise<void> {
    const retention = this.deps.retention
    if (!this.leading || !retention) return
    const kept = this.deps.kept
    const jobs: [string, number, () => Promise<unknown>][] = [
      ['retention', RETENTION_EVERY_MS, () => retention.purge()],
      ['tickets', TICKETS_EVERY_MS, () => retention.pruneTickets()],
      ['audit', DAILY_EVERY_MS, () => retention.pruneAudit()],
      ['history', DAILY_EVERY_MS, () => retention.pruneHistory()]
    ]
    if (kept) jobs.push(['kept', DAILY_EVERY_MS, () => kept.reconcile()])
    for (const [name, every, run] of jobs) {
      const now = this.deps.clock.now()
      if (!due(this.ranAt.get(name), every, now)) continue
      this.ranAt.set(name, now.getTime())
      try {
        await run()
      } catch (error) {
        this.log(`${name}-failed`, { error: errorName(error) })
      }
    }
  }

  private async rows(): Promise<PodRow[]> {
    const pods = await this.deps.prisma.pod.findMany({
      where: { state: { in: [...CLAIMED] } },
      include: { slotRows: true }
    })
    const live = await this.deps.prisma.meetingAttempt.groupBy({
      by: ['podId'],
      where: { podId: { in: pods.map((pod) => pod.id) }, state: { notIn: ['ended', 'failed'] } },
      _count: { _all: true }
    })
    const count = new Map(live.map((row) => [row.podId, row._count._all]))
    return pods.map((pod) => ({ ...pod, live: count.get(pod.id) ?? 0 }))
  }

  /** Records what the cluster says of each claimed pod, and acts on a pod or a browser container it reports gone. */
  private async observe(cluster: ClusterPod[]): Promise<void> {
    const byRow = new Map(cluster.map((pod) => [pod.podRowId, pod]))
    for (const row of await this.rows()) {
      const pod = byRow.get(row.id)
      const replaced = pod && row.podUid && pod.uid !== row.podUid
      if (!pod || pod.finished || replaced) {
        // Only a pod that existed can be lost; one never seen is the ready timeout's.
        if (row.podName) await this.lose(row, pod ? (replaced ? 'replaced' : 'finished') : 'gone')
        continue
      }
      const slots = pod.browsers.length
      if (
        row.podName !== pod.name ||
        row.podUid !== pod.uid ||
        (slots > 0 && row.slots !== slots) ||
        (!row.nodeName && pod.node) ||
        (!row.podIp && pod.ip) ||
        (pod.image && row.image !== pod.image)
      )
        await this.deps.prisma.pod.update({
          where: { id: row.id },
          data: {
            podName: pod.name,
            podUid: pod.uid,
            ...(slots > 0 ? { slots } : {}),
            ...(pod.node ? { nodeName: pod.node } : {}),
            ...(pod.ip && !row.podIp ? { podIp: pod.ip } : {}),
            ...(pod.image ? { image: pod.image } : {})
          }
        })
      for (const browser of pod.browsers) {
        const key = `${pod.uid}/${browser.slot}`
        const seen = this.restarts.get(key)
        this.restarts.set(key, browser.restarts)
        if (browser.terminated || (seen !== undefined && browser.restarts > seen)) {
          this.log('slot-lost', { pod: row.id, slot: browser.slot })
          // Only what was placed before the container's current run is lost; a new runner may already hold a restart.
          await this.deps.meetings.slotLost(row.id, browser.slot, browser.terminated ? undefined : browser.startedAt)
        }
      }
    }
    await this.finishLost()
  }

  /** Ends what is still live on lost pods, so a sweep cut short by a crash or an error is finished by the next. */
  private async finishLost(): Promise<void> {
    const left = await this.deps.prisma.meetingAttempt.findMany({
      where: { state: { notIn: ['ended', 'failed'] }, pod: { state: 'lost' } },
      distinct: ['podId'],
      select: { podId: true }
    })
    for (const { podId } of left) await this.deps.meetings.slotLost(podId)
  }

  private async lose(row: PodRow, why: string): Promise<void> {
    this.log('pod-lost', { pod: row.id, why })
    await this.deps.prisma.pod.update({
      where: { id: row.id },
      data: { state: 'lost', deletedAt: this.deps.clock.now() }
    })
    await this.deps.cluster.deleteClaim(row.claimName)
  }

  /** Too many crashes in a row, the recycle count reached, or another runner image: no new meeting, released when its meetings end. */
  private async drain(): Promise<void> {
    const { MEETING_POOL_CRASH_DRAIN: crashes, MEETING_POOL_RECYCLE_AFTER: recycle } = this.deps.config
    const image = this.deps.config.MEETING_RUNNER_IMAGE
    if (image) {
      const outdated = await this.deps.prisma.pod.updateMany({
        where: { state: { in: ['starting', 'ready'] }, image: { not: null }, NOT: { image } },
        data: { state: 'draining' }
      })
      if (outdated.count > 0) this.log('pods-draining', { count: outdated.count, why: 'outdated_image' })
    }
    const drained = await this.deps.prisma.pod.updateMany({
      where: {
        state: { in: ['starting', 'ready'] },
        OR: [{ consecutiveCrashes: { gte: crashes } }, ...(recycle > 0 ? [{ meetingsServed: { gte: recycle } }] : [])]
      },
      data: { state: 'draining' }
    })
    if (drained.count > 0) this.log('pods-draining', { count: drained.count })
  }

  /** Releases pods that never became ready, drained pods with nothing live, idle pods beyond the target, and fenced pods. */
  private async release(now: Date): Promise<void> {
    const config = this.deps.config
    const rows = await this.rows()
    for (const row of rows) {
      if (
        row.state === 'starting' &&
        now.getTime() - row.createdAt.getTime() > config.MEETING_POD_READY_TIMEOUT_SEC * 1000 &&
        row.live === 0
      )
        await this.delete(row, 'ready_timeout')
      else if (row.state === 'draining' && row.live === 0) await this.delete(row, 'drained')
      else if (row.state !== 'starting' && !this.fencedPods.has(row.id) && this.fenced(row, now)) await this.fence(row)
    }
    const after = await this.rows()
    const remaining = this.available(after, now)
    let excess = this.held(remaining, after) - this.target(after)
    if (excess <= 0) return
    const idle = await this.idleSince(remaining.filter((row) => row.state === 'ready' && row.live === 0))
    for (const { row, since } of idle) {
      if (excess <= 0) break
      if (now.getTime() - since < config.MEETING_POOL_IDLE_DELETE_SEC * 1000) continue
      if (await this.delete(row, 'idle')) excess--
    }
  }

  private available(rows: PodRow[], now: Date): PodRow[] {
    return rows.filter((row) => row.state === 'ready' || (row.state === 'starting' && !this.expired(row, now)))
  }

  private expired(row: PodRow, now: Date): boolean {
    return now.getTime() - row.createdAt.getTime() > this.deps.config.MEETING_POD_READY_TIMEOUT_SEC * 1000
  }

  /** Pods with a live attempt plus the warm count, within the minimum and maximum. */
  private target(rows: PodRow[]): number {
    const { MEETING_POOL_MIN_PODS: min, MEETING_POOL_WARM_PODS: warm, MEETING_POOL_MAX_PODS: max } = this.deps.config
    const busy = rows.filter((row) => row.live > 0).length
    return Math.min(max, Math.max(min, busy + warm))
  }

  /** What counts toward the target: pods that can take a meeting, and draining pods still holding one. */
  private held(available: PodRow[], rows: PodRow[]): number {
    return available.length + rows.filter((row) => row.state === 'draining' && row.live > 0).length
  }

  /** Empty ready pods, longest idle first; idle since the later of readiness and their last attempt's end. */
  private async idleSince(rows: PodRow[]): Promise<{ row: PodRow; since: number }[]> {
    const last = await this.deps.prisma.meetingAttempt.groupBy({
      by: ['podId'],
      where: { podId: { in: rows.map((row) => row.id) } },
      _max: { endedAt: true }
    })
    const ended = new Map(last.map((row) => [row.podId, row._max.endedAt?.getTime() ?? 0]))
    return rows
      .map((row) => ({
        row,
        since: Math.max(row.readyAt?.getTime() ?? row.createdAt.getTime(), ended.get(row.id) ?? 0)
      }))
      .sort((a, b) => a.since - b.since)
  }

  /** All of a pod's runners silent for the fence time, counted only while this replica led and a meeting-api replica was up. */
  private fenced(row: PodRow, now: Date): boolean {
    if (this.leaderSince === undefined || row.slotRows.length === 0) return false
    const heard = Math.max(...row.slotRows.map((slot) => slot.lastSeenAt?.getTime() ?? 0))
    const from = Math.max(heard, this.leaderSince)
    return now.getTime() - from > this.deps.config.MEETING_RUNNER_FENCE_SEC * 1000
  }

  /** Deleting the claim is only a request: the pod's meetings stay reserved until the cluster reports it gone. */
  private async fence(row: PodRow): Promise<void> {
    await this.deps.cluster.deleteClaim(row.claimName)
    if (row.state !== 'draining')
      await this.deps.prisma.pod.update({ where: { id: row.id }, data: { state: 'draining' } })
    // Recorded only once both took, so a failure is tried again on the next sweep.
    this.fencedPods.add(row.id)
    this.log('pod-fenced', { pod: row.id })
  }

  /** Releases a pod only if, under the lock placement takes, it is still in its state and holds no live attempt. */
  private async delete(row: PodRow, why: string): Promise<boolean> {
    const released = await this.deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pod WHERE id = ${row.id}::uuid FOR UPDATE`
      const live = await tx.meetingAttempt.count({ where: { podId: row.id, state: { notIn: ['ended', 'failed'] } } })
      if (live > 0) return false
      const moved = await tx.pod.updateMany({
        where: { id: row.id, state: row.state },
        data: { state: 'deleted', deletedAt: this.deps.clock.now() }
      })
      return moved.count === 1
    })
    if (!released) return false
    this.log('pod-released', { pod: row.id, why })
    await this.deps.cluster.deleteClaim(row.claimName)
    return true
  }

  /** Claims new pods up to the target, never beyond the maximum. */
  private async scale(): Promise<void> {
    const rows = await this.rows()
    const now = this.deps.clock.now()
    const available = this.available(rows, now)
    const want = Math.min(
      this.target(rows) - this.held(available, rows),
      this.deps.config.MEETING_POOL_MAX_PODS - rows.length
    )
    for (let i = 0; i < want; i++) {
      const id = randomUUID()
      await this.deps.prisma.pod.create({
        data: { id, claimName: claimName(id), state: 'starting', createdAt: this.deps.clock.now() }
      })
      await this.deps.cluster.createClaim(id)
      this.log('pod-claimed', { pod: id })
    }
  }

  /** A meeting claim the table does not hold as claimed is deleted. */
  private async sweepClaims(claims: { name: string }[]): Promise<void> {
    if (claims.length === 0) return
    const held = await this.deps.prisma.pod.findMany({
      where: { claimName: { in: claims.map((claim) => claim.name) }, state: { in: [...CLAIMED] } },
      select: { claimName: true }
    })
    const known = new Set(held.map((row) => row.claimName))
    for (const claim of claims) {
      if (known.has(claim.name)) continue
      this.log('claim-unknown', { claim: claim.name })
      await this.deps.cluster.deleteClaim(claim.name)
    }
  }

  /** Uploads whose attempt ended and will hear no more, on a pod gone or after the grace, are joined from what arrived (§10.4). */
  private async finishUploads(now: Date): Promise<void> {
    const recordings = this.deps.recordings
    if (!recordings) return
    const open = await this.deps.prisma.recordingFile.findMany({
      where: {
        state: 'uploading',
        attempt: {
          state: { in: ['ended', 'failed'] },
          OR: [
            { endedAt: { lt: new Date(now.getTime() - UPLOAD_GRACE_MS) } },
            { pod: { state: { in: ['lost', 'deleted'] } } }
          ]
        }
      },
      select: { id: true },
      take: 20
    })
    for (const file of open) {
      try {
        await recordings.finish(file.id)
      } catch (error) {
        this.log('upload-finish-failed', {
          file: file.id,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}
