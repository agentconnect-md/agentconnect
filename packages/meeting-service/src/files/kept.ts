// Recordings and transcripts of meetings with notes (google-meeting-service.md §7.3, §8.4): kept past retention while the notes exist.
import { readFileSync } from 'node:fs'
import {
  MEETING_NOTES_CHECK_MAX,
  MEETING_SERVICE_NOTES_PATH,
  MeetingNotesCheckResult,
  type MeetingNotesCheckBody
} from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { errorName } from '../errors.js'
import type { PrismaClient } from '../persistence/prisma.js'
import {
  deleteAll,
  isKept,
  isReadyAudio,
  PURGE_DELETE_CONCURRENCY,
  PURGE_TX_TIMEOUT_MS,
  retagKept
} from '../scheduler/retention.js'
import type { ObjectStore } from './object-store.js'

/** A hold this young is left alone: its notes may still be publishing. */
export const KEEP_GRACE_MS = 60 * 60_000
const CHECK_TIMEOUT_MS = 30_000

export class KeepUnavailableError extends Error {
  override name = 'KeepUnavailableError'
}

export interface KeptRecordingsDeps {
  prisma: PrismaClient
  store: ObjectStore
  clock: Clock
  /** MEETING_S3_KEPT_TAGGING; without it nothing is kept. */
  keptTagging?: string
  /** CP_INTERNAL_URL and MEETING_CP_TOKEN_FILE, for the daily check; without them no hold is released. */
  controlPlaneUrl?: string
  tokenFile?: string
  fetch?: typeof fetch
  readFile?: (path: string) => string
  log?: (event: string, fields?: Record<string, unknown>) => void
}

export class KeptRecordings {
  constructor(private readonly deps: KeptRecordingsDeps) {}

  /** Marks the meeting, from its admission on, and tags its audio, shared screens and transcript as kept; a file written later is tagged as it is written (§8.4). Returns how many audio files it keeps now. */
  async keep(meetingId: string): Promise<number> {
    const { prisma, store, clock, keptTagging } = this.deps
    if (!keptTagging) throw new KeepUnavailableError('no kept tag is configured')
    // Each save renews the hold, so the daily check never releases one whose notes are still publishing. It comes first: a file finished from here on tags itself.
    await prisma.meeting.update({ where: { id: meetingId }, data: { recordingKeptAt: clock.now() } })
    const files = (await prisma.recordingFile.findMany({ where: { meetingId } })).filter(isKept)
    for (const file of files)
      if (file.kind === 'transcript') await retagKept(store, file.objectKey, keptTagging)
      else await store.retag(file.objectKey, keptTagging)
    this.log('recording-kept', { meeting: meetingId, files: files.length })
    return files.filter(isReadyAudio).length
  }

  /** Asks the Control Plane which kept meetings still have notes and releases the rest; returns how many it released. */
  async reconcile(): Promise<number> {
    const { prisma, clock } = this.deps
    if (!this.deps.controlPlaneUrl || !this.deps.tokenFile) return 0
    const before = new Date(clock.now().getTime() - KEEP_GRACE_MS)
    let after: string | undefined
    let released = 0
    for (;;) {
      const page = await prisma.meeting.findMany({
        where: { recordingKeptAt: { lt: before }, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        select: { id: true, orgId: true, agentId: true, recordingKeptAt: true, purgedAt: true },
        take: MEETING_NOTES_CHECK_MAX
      })
      if (page.length === 0) break
      after = page[page.length - 1]!.id
      const present = await this.present({
        meetings: page.map((m) => ({ orgId: m.orgId, agentId: m.agentId, meetingId: m.id }))
      })
      for (const meeting of page) {
        try {
          if (present.has(meeting.id)) {
            if (!meeting.purgedAt) await this.tagTranscript(meeting.id)
            continue
          }
          if (await this.release(meeting.id, meeting.recordingKeptAt!)) released++
        } catch (error) {
          this.log('recording-check-failed', { meeting: meeting.id, error: errorName(error) })
        }
      }
    }
    if (released > 0) this.log('recordings-released', { count: released })
    return released
  }

  /** A hold made when only audio was kept left the transcript for the bucket's rule to take, so it is tagged until the purge has passed. */
  private async tagTranscript(meetingId: string): Promise<void> {
    const { prisma, store, keptTagging } = this.deps
    if (!keptTagging) return
    const file = await prisma.recordingFile.findFirst({ where: { meetingId, kind: 'transcript', state: 'ready' } })
    if (file) await retagKept(store, file.objectKey, keptTagging)
  }

  /** Clears the hold; a purged meeting's files go with it, another's wait for retention. */
  private async release(meetingId: string, keptAt: Date): Promise<boolean> {
    const { prisma, store } = this.deps
    return prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
        const meeting = await tx.meeting.findUniqueOrThrow({
          where: { id: meetingId },
          select: { purgedAt: true, recordingKeptAt: true }
        })
        // A save since the check renewed the hold.
        if (meeting.recordingKeptAt?.getTime() !== keptAt.getTime()) return false
        if (meeting.purgedAt) {
          const files = (await tx.recordingFile.findMany({ where: { meetingId } })).filter(isKept)
          await deleteAll(
            store,
            files.map((file) => file.objectKey),
            PURGE_DELETE_CONCURRENCY
          )
          await tx.recordingFile.updateMany({
            where: { id: { in: files.map((file) => file.id) } },
            data: { state: 'deleted', uploadId: null, parts: [], presenter: null }
          })
        }
        await tx.meeting.update({ where: { id: meetingId }, data: { recordingKeptAt: null } })
        return true
      },
      { timeout: PURGE_TX_TIMEOUT_MS }
    )
  }

  private async present(body: MeetingNotesCheckBody): Promise<Set<string>> {
    const token = (this.deps.readFile ?? ((p: string) => readFileSync(p, 'utf8')))(this.deps.tokenFile!).trim()
    const res = await (this.deps.fetch ?? fetch)(`${this.deps.controlPlaneUrl}${MEETING_SERVICE_NOTES_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`control plane answered HTTP ${res.status}`)
    }
    const parsed = MeetingNotesCheckResult.safeParse(await res.json().catch(() => undefined))
    if (!parsed.success) throw new Error('control plane answered in an unknown shape')
    return new Set(parsed.data.present)
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log?.(event, fields)
  }
}
