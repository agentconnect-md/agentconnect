// Mobile push tables (mobile-push.md §3.1): devices, triggers, notices and the delivery outbox. Ids, names and titles only.
import { Prisma } from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { UNREAD_ACTIVITY_SQL } from '../unread.js'
import type { OrgMemberRole } from '../ports.js'
import { withoutMeetingsSql } from './session.repo.js'
import {
  pushEvents,
  type NoticeKind,
  type PushEvents,
  type PushEventsInput,
  type PushMessage
} from '../../push/model.js'

export interface PushDeviceRecord {
  id: string
  orgId: string
  userId: string
  installationId: string
  provider: 'apns' | 'fcm'
  platform: 'ios' | 'android' | 'macos'
  appId: string
  apnsEnvironment: 'sandbox' | 'production' | null
  /** Sealed; only the delivery loop opens it. */
  sealedToken: string
  events: PushEvents
  appVersion: string | null
  alertWindowAt: Date | null
  alertWindowCount: number
  lastSeenAt: Date
  createdAt: Date
}

export interface PushDeviceUpsert {
  orgId: string
  userId: string
  installationId: string
  /** The authenticating key; its OAuth grant, if any, is recorded so revoking the grant removes the device. */
  apiKeyId?: string
  provider: 'apns' | 'fcm'
  platform: 'ios' | 'android' | 'macos'
  appId: string
  apnsEnvironment: 'sandbox' | 'production' | null
  sealedToken: string
  /** Omitted keeps the stored value; defaults on create. */
  events?: PushEventsInput
  appVersion: string | null
  now: Date
}

export interface PushTriggerClaim {
  subject: string
  rev: number
  attempts: number
  dueAt: Date
}

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
// A push names a session by the title the console shows: a person's rename over the daemon's own.
const PRESENTED_TITLE = Prisma.sql`COALESCE("manualTitle", "title") AS "title"`

export interface PushSessionRow {
  id: string
  orgId: string
  agentId: string
  platform: string | null
  ownerIdentity: string | null
  taskParentSessionId: string | null
  activityState: string
  title: string | null
  visibility: string
  externalProvider: string | null
}

export interface PushNoticeRow {
  userId: string
  key: string
  kind: NoticeKind
  notifiedAt: Date
}

export interface PushMemberRow {
  userId: string
  role: OrgMemberRole
  joinedAt: Date
}

/** One member's change for one conversation, applied with its deliveries in one transaction. */
export type PushNoticeChange =
  | { op: 'upsert'; userId: string; key: string; kind: NoticeKind; sessionId: string }
  | { op: 'delete'; userId: string; key: string }

export interface PushDeliveryInsert {
  deviceId: string
  pushType: 'alert' | 'background'
  collapseId: string
  payload: PushMessage
  expiresAt: Date
}

export interface PushDeliveryClaim {
  id: string
  pushType: 'alert' | 'background'
  payload: PushMessage
  expiresAt: Date
  attempts: number
  device: Pick<PushDeviceRecord, 'id' | 'orgId' | 'provider' | 'platform' | 'appId' | 'apnsEnvironment' | 'sealedToken'>
}

type DeviceRow = {
  id: string
  orgId: string
  userId: string
  installationId: string
  provider: string
  platform: string
  appId: string
  apnsEnvironment: string | null
  token: string
  events: unknown
  appVersion: string | null
  alertWindowAt: Date | null
  alertWindowCount: number
  lastSeenAt: Date
  createdAt: Date
}

function toDevice(row: DeviceRow): PushDeviceRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    userId: row.userId,
    installationId: row.installationId,
    provider: row.provider as PushDeviceRecord['provider'],
    platform: row.platform as PushDeviceRecord['platform'],
    appId: row.appId,
    apnsEnvironment: row.apnsEnvironment as PushDeviceRecord['apnsEnvironment'],
    sealedToken: row.token,
    events: pushEvents(row.events),
    appVersion: row.appVersion,
    alertWindowAt: row.alertWindowAt,
    alertWindowCount: row.alertWindowCount,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt
  }
}

/** The registering credential cannot carry a device's lifetime. */
export class PushRegistrationRefused extends Error {
  constructor() {
    super('register devices from the app’s sign-in or the console, not with a personal API key')
  }
}

/** One farewell claimed for sending: the removed registration's address and its signed-out message. */
export interface PushFarewellClaim {
  id: string
  userId: string
  createdAt: Date
  payload: PushMessage
  expiresAt: Date
  attempts: number
  device: Pick<PushDeviceRecord, 'orgId' | 'provider' | 'platform' | 'appId' | 'apnsEnvironment' | 'sealedToken'>
}

/** Delivered notices a farewell names at most, newest first; the `signedOut` flag clears the rest on current apps. */
export const FAREWELL_MAX_CLEAR = 50
/** A farewell not delivered within a day is dropped, like any clear. */
export const FAREWELL_TTL_MS = 24 * 60 * 60_000

/** Before a revocation deletes the `push_device` rows `where` selects (alias `d`), queue each a signed-out push (mobile-devices-qr-login.md §7.3). */
export async function queueFarewellsTx(tx: Prisma.TransactionClient, where: Prisma.Sql, now: Date): Promise<number> {
  const expiresAt = new Date(now.getTime() + FAREWELL_TTL_MS)
  // Self-cleaning: a deployment whose push was turned off has no worker to drop them.
  await tx.pushFarewell.deleteMany({ where: { expiresAt: { lte: now } } })
  return tx.$executeRaw(Prisma.sql`
    INSERT INTO "push_farewell"
      ("id", "orgId", "userId", "provider", "platform", "appId", "apnsEnvironment", "token", "payload", "expiresAt", "nextAttemptAt")
    SELECT gen_random_uuid(), d."orgId", d."userId", d."provider", d."platform", d."appId", d."apnsEnvironment", d."token",
      jsonb_build_object(
        'type', 'background', 'orgId', d."orgId", 'badge', 0, 'signedOut', true, 'at', ${now.toISOString()}::text,
        'clear', COALESCE((
          SELECT jsonb_agg(k."key") FROM (
            SELECT n."key" FROM "push_notice" n
            WHERE n."orgId" = d."orgId" AND n."userId" = d."userId"
            ORDER BY n."notifiedAt" DESC LIMIT ${FAREWELL_MAX_CLEAR}
          ) k
        ), '[]'::jsonb)
      ),
      ${expiresAt}, ${now}
    FROM "push_device" d
    WHERE ${where}`)
}

export class PgPushRepo {
  constructor(private readonly db: PrismaLike) {}

  // ── devices ──────────────────────────────────────────────────────────────

  /** Throws {@link PushRegistrationRefused} for a credential other than an OAuth grant's token or a console session. */
  async upsertDevice(input: PushDeviceUpsert): Promise<PushDeviceRecord> {
    return withAmbientTx(this.db, async (tx) => {
      const grant = input.apiKeyId
        ? await tx.apiKey.findUnique({ where: { id: input.apiKeyId }, select: { oauthGrantId: true } })
        : null
      // The registering grant's device owns the row, so signing the device out removes it (mobile-devices-qr-login.md §5.3).
      const appDeviceId = grant?.oauthGrantId
        ? ((await tx.oAuthGrant.findUnique({ where: { id: grant.oauthGrantId }, select: { deviceId: true } }))
            ?.deviceId ?? null)
        : null
      // A personal key's revocation would not reach the row, so only a grant (revoked with it) or a console session registers (§4.3).
      if (input.apiKeyId && !grant?.oauthGrantId) throw new PushRegistrationRefused()
      const key = { orgId: input.orgId, userId: input.userId, installationId: input.installationId }
      const existing = await tx.pushDevice.findUnique({
        where: { orgId_userId_installationId: key },
        select: { events: true }
      })
      const events = pushEvents(input.events ?? {}, existing ? pushEvents(existing.events) : undefined)
      const fields = {
        oauthGrantId: grant?.oauthGrantId ?? null,
        appDeviceId,
        provider: input.provider,
        platform: input.platform,
        appId: input.appId,
        apnsEnvironment: input.apnsEnvironment,
        token: input.sealedToken,
        events: events as unknown as Prisma.InputJsonValue,
        appVersion: input.appVersion,
        lastSeenAt: input.now
      }
      const row = await tx.pushDevice.upsert({
        where: { orgId_userId_installationId: key },
        create: { ...key, ...fields },
        update: fields
      })
      return toDevice(row)
    })
  }

  /** Removes one registration; a member left with no device in the organization keeps no notices either. */
  async deleteDevice(orgId: string, userId: string, installationId: string): Promise<boolean> {
    return withAmbientTx(this.db, async (tx) => {
      const removed = await tx.pushDevice.deleteMany({ where: { orgId, userId, installationId } })
      if (removed.count > 0) await this.dropOrphanNotices(tx, orgId, userId)
      return removed.count > 0
    })
  }

  async listDevices(orgId: string, userId: string): Promise<PushDeviceRecord[]> {
    const rows = await this.db.pushDevice.findMany({ where: { orgId, userId }, orderBy: { createdAt: 'asc' } })
    return rows.map(toDevice)
  }

  async devicesFor(orgId: string, userIds: readonly string[]): Promise<PushDeviceRecord[]> {
    if (userIds.length === 0) return []
    const rows = await this.db.pushDevice.findMany({
      where: { orgId, userId: { in: [...userIds] } },
      orderBy: [{ userId: 'asc' }, { createdAt: 'asc' }]
    })
    return rows.map(toDevice)
  }

  /** A provider said the token is gone (§3.3); its pending deliveries cascade. */
  async deleteDeviceById(id: string): Promise<void> {
    await withAmbientTx(this.db, async (tx) => {
      const removed = await tx.pushDevice.findUnique({ where: { id }, select: { orgId: true, userId: true } })
      if (!removed) return
      await tx.pushDevice.deleteMany({ where: { id } })
      await this.dropOrphanNotices(tx, removed.orgId, removed.userId)
    })
  }

  /** Registrations the app has not refreshed since `before` (§4.3). */
  async reapStaleDevices(before: Date): Promise<number> {
    const stale = await this.db.pushDevice.findMany({
      where: { lastSeenAt: { lt: before } },
      select: { id: true },
      take: 500
    })
    for (const device of stale) await this.deleteDeviceById(device.id)
    return stale.length
  }

  private async dropOrphanNotices(tx: PrismaLike, orgId: string, userId: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM "push_notice" n
      WHERE n."orgId" = ${orgId} AND n."userId" = ${userId}
        AND NOT EXISTS (SELECT 1 FROM "push_device" d WHERE d."orgId" = ${orgId} AND d."userId" = ${userId})`)
  }

  // ── triggers ─────────────────────────────────────────────────────────────

  async claimTriggers(owner: string, now: Date, claimUntil: Date, limit: number): Promise<PushTriggerClaim[]> {
    return this.db.$queryRaw<PushTriggerClaim[]>(Prisma.sql`
      UPDATE "push_trigger" t SET "claimOwner" = ${owner}::uuid, "claimUntil" = ${claimUntil}
      FROM (
        SELECT "subject" FROM "push_trigger"
        WHERE "dueAt" <= ${now} AND ("claimOwner" IS NULL OR "claimUntil" < ${now})
        ORDER BY "dueAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ) due
      WHERE t."subject" = due."subject"
      RETURNING t."subject", t."rev", t."attempts", t."dueAt"`)
  }

  /** Deletes the trigger unless a repeat arrived while it ran; then it is released to run again at its new due time. */
  async completeTrigger(claim: PushTriggerClaim, owner: string): Promise<void> {
    const deleted = await this.db.pushTrigger.deleteMany({
      where: { subject: claim.subject, claimOwner: owner, rev: claim.rev }
    })
    if (deleted.count === 0) {
      await this.db.pushTrigger.updateMany({
        where: { subject: claim.subject, claimOwner: owner },
        data: { claimOwner: null, claimUntil: null, attempts: 0 }
      })
    }
  }

  async failTrigger(claim: PushTriggerClaim, owner: string, dueAt: Date | null): Promise<void> {
    if (dueAt === null) {
      await this.db.pushTrigger.deleteMany({ where: { subject: claim.subject, claimOwner: owner } })
      return
    }
    await this.db.pushTrigger.updateMany({
      where: { subject: claim.subject, claimOwner: owner },
      data: { claimOwner: null, claimUntil: null, attempts: { increment: 1 }, dueAt }
    })
  }

  // ── reads for one evaluation ─────────────────────────────────────────────

  /** A conversation's root session and the task sessions it owns (auto-session-mode.md §6.2). */
  async conversation(rootId: string): Promise<PushSessionRow[]> {
    return this.db.$queryRaw<PushSessionRow[]>(Prisma.sql`
      SELECT "id", "orgId", "agentId"::text AS "agentId", "platform", "ownerIdentity", "taskParentSessionId",
             "activityState"::text AS "activityState", ${PRESENTED_TITLE}, "visibility"::text AS "visibility", "externalProvider"
      FROM "session_meta"
      WHERE "id" = ${rootId} OR "taskParentSessionId" = ${rootId}`)
  }

  /** A multi-agent webchat member session's primary participant's current session, whose title is the conversation's; null for anything else. */
  async primarySession(rootId: string): Promise<PushSessionRow | null> {
    const rows = await this.db.$queryRaw<PushSessionRow[]>(Prisma.sql`
      SELECT ps."id", ps."orgId", ps."agentId"::text AS "agentId", ps."platform", ps."ownerIdentity",
             ps."taskParentSessionId", ps."activityState"::text AS "activityState",
             COALESCE(ps."manualTitle", ps."title") AS "title",
             ps."visibility"::text AS "visibility", ps."externalProvider"
      FROM "session_meta" s
      JOIN "webchat_conversation" c
        ON c."id" = CASE WHEN s."channel" ~* ${UUID_PATTERN} THEN s."channel"::uuid END AND c."orgId" = s."orgId"
      JOIN "webchat_conversation_agent" p
        ON p."conversationId" = c."id" AND p."role" = 'primary' AND p."removedAt" IS NULL
      JOIN "session_meta" ps ON ps."id" = p."currentSessionId"
      WHERE s."id" = ${rootId} AND s."platform" = 'webchat' AND ps."id" <> s."id"
      ORDER BY p."ord", p."agentId"
      LIMIT 1`)
    return rows[0] ?? null
  }

  async notices(rootId: string): Promise<Array<PushNoticeRow & { orgId: string }>> {
    const rows = await this.db.pushNotice.findMany({ where: { sessionId: rootId } })
    return rows.map((row) => ({
      orgId: row.orgId,
      userId: row.userId,
      key: row.key,
      kind: row.kind as NoticeKind,
      notifiedAt: row.notifiedAt
    }))
  }

  async hideTitles(orgId: string): Promise<boolean> {
    const org = await this.db.org.findUnique({ where: { id: orgId }, select: { pushHideTitles: true } })
    return org?.pushHideTitles ?? false
  }

  /** Active human memberships of `userIds`, with their roles. */
  async members(orgId: string, userIds: readonly string[]): Promise<PushMemberRow[]> {
    if (userIds.length === 0) return []
    const rows = await this.db.membership.findMany({
      where: { orgId, userId: { in: [...userIds] }, suspendedAt: null, user: { kind: 'human' } },
      select: { userId: true, role: true, createdAt: true }
    })
    return rows.map((row) => ({ userId: row.userId, role: row.role as OrgMemberRole, joinedAt: row.createdAt }))
  }

  /** The organization's first Owner by join date, the last rung of the approval route (§2.2). */
  async firstOwner(orgId: string): Promise<PushMemberRow | null> {
    const row = await this.db.membership.findFirst({
      where: { orgId, role: 'owner', suspendedAt: null, user: { kind: 'human' } },
      orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
      select: { userId: true, role: true, createdAt: true }
    })
    return row ? { userId: row.userId, role: row.role as OrgMemberRole, joinedAt: row.createdAt } : null
  }

  /** Members of the organization with at least one registered device. */
  async membersWithDevices(orgId: string): Promise<PushMemberRow[]> {
    const rows = await this.db.$queryRaw<PushMemberRow[]>(Prisma.sql`
      SELECT m."userId", m."role"::text AS "role", m."createdAt" AS "joinedAt"
      FROM "membership" m
      JOIN "app_user" u ON u."id" = m."userId"
      WHERE m."orgId" = ${orgId} AND m."suspendedAt" IS NULL AND u."kind" = 'human'
        AND EXISTS (SELECT 1 FROM "push_device" d WHERE d."orgId" = ${orgId} AND d."userId" = m."userId")`)
    return rows
  }

  /** MCP write confirmations waiting in the webchat conversations these sessions are current for, per owner and session (§2.1 `confirm`). */
  async pendingConfirmationsIn(
    sessionIds: readonly string[],
    now: Date
  ): Promise<Array<{ userId: string; sessionId: string; expiresAt: Date }>> {
    if (sessionIds.length === 0) return []
    return this.db.$queryRaw(Prisma.sql`
      SELECT o."userId", c."currentSessionId" AS "sessionId", min(o."confirmationExpiresAt") AS "expiresAt"
      FROM "webchat_conversation" c
      JOIN "webchat_mcp_operation" o ON o."conversationId" = c."id"
      WHERE c."currentSessionId" = ANY(${[...sessionIds]}::text[])
        AND o."userId" = c."userId"
        AND o."status" = 'awaiting_confirmation'::"WebchatMcpOperationStatus"
        AND o."confirmationExpiresAt" > ${now}
      GROUP BY o."userId", c."currentSessionId"`)
  }

  /** Registered devices per provider, for `agentconnect.push.devices.active`. */
  async devicesByProvider(): Promise<Array<{ provider: string; count: number }>> {
    const rows = await this.db.pushDevice.groupBy({ by: ['provider'], _count: { _all: true } })
    return rows.map((row) => ({ provider: row.provider, count: row._count._all }))
  }

  // ── badge (§2.4) ─────────────────────────────────────────────────────────

  /** The member's own unread web chats, by the rule of `SessionRepo.unreadAmong` and, as in My chats, without meetings. */
  async unreadMyChats(orgId: string, userId: string): Promise<number> {
    const rows = await this.db.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT count(*) AS "count"
      FROM "session_read_state" r
      JOIN "session_meta" s ON s."id" = r."sessionId"
      WHERE r."userId" = ${userId}
        AND s."orgId" = ${orgId}
        AND s."platform" = 'webchat'
        AND s."ownerIdentity" = ${`user:${userId}`}
        AND s."taskParentSessionId" IS NULL
        AND ${withoutMeetingsSql()}
        AND ${UNREAD_ACTIVITY_SQL} > r."readAt"`)
    return Number(rows[0]?.count ?? 0n)
  }

  /** Every session of the organization waiting on an approval; the caller decides who may answer each. */
  async awaitingSessions(orgId: string): Promise<PushSessionRow[]> {
    return this.db.$queryRaw<PushSessionRow[]>(Prisma.sql`
      SELECT "id", "orgId", "agentId"::text AS "agentId", "platform", "ownerIdentity", "taskParentSessionId",
             "activityState"::text AS "activityState", ${PRESENTED_TITLE}, "visibility"::text AS "visibility", "externalProvider"
      FROM "session_meta"
      WHERE "orgId" = ${orgId} AND "activityState" = 'awaiting_permission'::"ActivityState"
      LIMIT 1000`)
  }

  /** Webchat MCP write confirmations waiting on this member (webchat-preset-agentconnect-mcp.md). */
  async pendingConfirmations(orgId: string, userId: string, now: Date): Promise<number> {
    const rows = await this.db.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
      SELECT count(*) AS "count"
      FROM "webchat_mcp_operation" o
      JOIN "webchat_conversation" c ON c."id" = o."conversationId"
      WHERE o."userId" = ${userId} AND c."orgId" = ${orgId}
        AND o."status" = 'awaiting_confirmation'::"WebchatMcpOperationStatus"
        AND o."confirmationExpiresAt" > ${now}`)
    return Number(rows[0]?.count ?? 0n)
  }

  // ── reconcile writes ─────────────────────────────────────────────────────

  /** Notices, deliveries and the per-device alert windows of one evaluation, all or nothing. */
  async applyEvaluation(
    orgId: string,
    now: Date,
    changes: readonly PushNoticeChange[],
    deliveries: readonly PushDeliveryInsert[],
    alertWindows: ReadonlyArray<{ deviceId: string; at: Date; count: number }>
  ): Promise<void> {
    if (changes.length === 0 && deliveries.length === 0) return
    await withAmbientTx(this.db, async (tx) => {
      for (const change of changes) {
        await this.supersede(tx, orgId, change.userId, change.key, now)
        if (change.op === 'delete') {
          await tx.pushNotice.deleteMany({ where: { userId: change.userId, orgId, key: change.key } })
          continue
        }
        await tx.pushNotice.upsert({
          where: { userId_orgId_key: { userId: change.userId, orgId, key: change.key } },
          create: {
            orgId,
            userId: change.userId,
            key: change.key,
            kind: change.kind,
            sessionId: change.sessionId,
            notifiedAt: now
          },
          update: { kind: change.kind, notifiedAt: now }
        })
      }
      for (const window of alertWindows) {
        await tx.pushDevice.updateMany({
          where: { id: window.deviceId },
          data: { alertWindowAt: window.at, alertWindowCount: window.count }
        })
      }
      if (deliveries.length > 0) {
        await tx.pushDelivery.createMany({
          data: deliveries.map((d) => ({
            deviceId: d.deviceId,
            pushType: d.pushType,
            collapseId: d.collapseId,
            payload: d.payload as unknown as Prisma.InputJsonValue,
            expiresAt: d.expiresAt,
            nextAttemptAt: now
          }))
        })
      }
    })
  }

  /** Older messages for this member's tag are void: unclaimed ones go, an in-flight one expires so its sender drops it (§3.3). */
  private async supersede(tx: PrismaLike, orgId: string, userId: string, key: string, now: Date): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM "push_delivery" p USING "push_device" d
      WHERE d."id" = p."deviceId" AND d."orgId" = ${orgId} AND d."userId" = ${userId} AND p."collapseId" = ${key}
        AND NOT (p."claimOwner" IS NOT NULL AND p."claimUntil" >= ${now})`)
    await tx.$executeRaw(Prisma.sql`
      UPDATE "push_delivery" p SET "expiresAt" = ${now}
      FROM "push_device" d
      WHERE d."id" = p."deviceId" AND d."orgId" = ${orgId} AND d."userId" = ${userId} AND p."collapseId" = ${key}
        AND p."claimOwner" IS NOT NULL AND p."claimUntil" >= ${now}`)
  }

  // ── outbox ───────────────────────────────────────────────────────────────

  async claimDeliveries(owner: string, now: Date, claimUntil: Date, limit: number): Promise<PushDeliveryClaim[]> {
    const rows = await this.db.$queryRaw<
      Array<{
        id: string
        pushType: string
        payload: unknown
        expiresAt: Date
        attempts: number
        deviceId: string
        orgId: string
        provider: string
        platform: string
        appId: string
        apnsEnvironment: string | null
        token: string
      }>
    >(Prisma.sql`
      WITH due AS (
        SELECT q."id" FROM "push_delivery" q
        WHERE q."nextAttemptAt" <= ${now} AND (q."claimOwner" IS NULL OR q."claimUntil" < ${now})
          -- One message per device and tag at a time, oldest first, so a clear never overtakes an alert in flight.
          AND NOT EXISTS (
            SELECT 1 FROM "push_delivery" o
            WHERE o."deviceId" = q."deviceId" AND o."collapseId" = q."collapseId" AND o."id" <> q."id"
              AND (o."createdAt", o."id") < (q."createdAt", q."id")
          )
        ORDER BY q."nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE "push_delivery" p SET "claimOwner" = ${owner}::uuid, "claimUntil" = ${claimUntil}
        FROM due WHERE p."id" = due."id"
        RETURNING p.*
      )
      SELECT c."id"::text AS "id", c."pushType", c."payload", c."expiresAt", c."attempts",
             d."id"::text AS "deviceId", d."orgId", d."provider", d."platform", d."appId", d."apnsEnvironment", d."token"
      FROM claimed c JOIN "push_device" d ON d."id" = c."deviceId"`)
    return rows.map((row) => ({
      id: row.id,
      pushType: row.pushType as PushDeliveryClaim['pushType'],
      payload: row.payload as PushMessage,
      expiresAt: row.expiresAt,
      attempts: row.attempts,
      device: {
        id: row.deviceId,
        orgId: row.orgId,
        provider: row.provider as PushDeviceRecord['provider'],
        platform: row.platform as PushDeviceRecord['platform'],
        appId: row.appId,
        apnsEnvironment: row.apnsEnvironment as PushDeviceRecord['apnsEnvironment'],
        sealedToken: row.token
      }
    }))
  }

  /** Whether this claim may still be sent: `superseded` (or expired) is dropped, `lost` belongs to another replica now. */
  async claimState(id: string, owner: string, now: Date): Promise<'sendable' | 'superseded' | 'lost'> {
    const row = await this.db.pushDelivery.findUnique({ where: { id }, select: { claimOwner: true, expiresAt: true } })
    if (!row) return 'lost'
    if (row.claimOwner !== owner) return 'lost'
    return row.expiresAt > now ? 'sendable' : 'superseded'
  }

  async deleteDelivery(id: string): Promise<void> {
    await this.db.pushDelivery.deleteMany({ where: { id } })
  }

  /** Back to the queue at `nextAttemptAt`; `countAttempt` is false for a pause, which is not the message's fault. */
  async rescheduleDelivery(id: string, nextAttemptAt: Date, countAttempt: boolean): Promise<void> {
    await this.db.pushDelivery.updateMany({
      where: { id },
      data: {
        nextAttemptAt,
        claimOwner: null,
        claimUntil: null,
        ...(countAttempt ? { attempts: { increment: 1 } } : {})
      }
    })
  }

  async dropExpiredDeliveries(now: Date): Promise<number> {
    const removed = await this.db.pushDelivery.deleteMany({ where: { expiresAt: { lte: now } } })
    return removed.count
  }

  // ── farewells (mobile-devices-qr-login.md §7.3) ──────────────────────────

  async claimFarewells(owner: string, now: Date, claimUntil: Date, limit: number): Promise<PushFarewellClaim[]> {
    const rows = await this.db.$queryRaw<
      Array<{
        id: string
        userId: string
        createdAt: Date
        payload: unknown
        expiresAt: Date
        attempts: number
        orgId: string
        provider: string
        platform: string
        appId: string
        apnsEnvironment: string | null
        token: string
      }>
    >(Prisma.sql`
      WITH due AS (
        SELECT f."id" FROM "push_farewell" f
        WHERE f."nextAttemptAt" <= ${now} AND (f."claimOwner" IS NULL OR f."claimUntil" < ${now})
        ORDER BY f."nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "push_farewell" p SET "claimOwner" = ${owner}::uuid, "claimUntil" = ${claimUntil}
      FROM due WHERE p."id" = due."id"
      RETURNING p."id"::text AS "id", p."userId", p."createdAt", p."payload", p."expiresAt", p."attempts", p."orgId", p."provider", p."platform",
                p."appId", p."apnsEnvironment", p."token"`)
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      createdAt: row.createdAt,
      payload: row.payload as PushMessage,
      expiresAt: row.expiresAt,
      attempts: row.attempts,
      device: {
        orgId: row.orgId,
        provider: row.provider as PushDeviceRecord['provider'],
        platform: row.platform as PushDeviceRecord['platform'],
        appId: row.appId,
        apnsEnvironment: row.apnsEnvironment as PushDeviceRecord['apnsEnvironment'],
        sealedToken: row.token
      }
    }))
  }

  /** Sealed tokens the member registered in the organization for this app since `since`: a farewell to one of them is obsolete. */
  async tokensRegisteredSince(farewell: Pick<PushFarewellClaim, 'userId' | 'device'>, since: Date): Promise<string[]> {
    const rows = await this.db.pushDevice.findMany({
      where: {
        orgId: farewell.device.orgId,
        userId: farewell.userId,
        provider: farewell.device.provider,
        appId: farewell.device.appId,
        lastSeenAt: { gte: since }
      },
      select: { token: true }
    })
    return rows.map((r) => r.token)
  }

  async deleteFarewell(id: string): Promise<void> {
    await this.db.pushFarewell.deleteMany({ where: { id } })
  }

  async rescheduleFarewell(id: string, nextAttemptAt: Date, countAttempt: boolean): Promise<void> {
    await this.db.pushFarewell.updateMany({
      where: { id },
      data: {
        nextAttemptAt,
        claimOwner: null,
        claimUntil: null,
        ...(countAttempt ? { attempts: { increment: 1 } } : {})
      }
    })
  }

  async dropExpiredFarewells(now: Date): Promise<number> {
    const removed = await this.db.pushFarewell.deleteMany({ where: { expiresAt: { lte: now } } })
    return removed.count
  }
}
