// Push triggers written on the hot path, inside the caller's transaction (mobile-push.md §3.2).
import { Prisma } from '../generated/prisma/client.js'
import type { PrismaLike } from './prisma.js'

/** Whether triggers are written, and when they fall due; off writes nothing. */
export interface PushTriggerPolicy {
  readonly enabled: boolean
  readonly graceMs: number
  now(): number
}

export const PUSH_TRIGGERS_OFF: PushTriggerPolicy = { enabled: false, graceMs: 0, now: () => Date.now() }

export const pushSubject = (rootSessionId: string): string => `session:${rootSessionId}`

/** A repeat never postpones a waiting trigger; one already claimed is re-armed with the newer due time and a new revision. */
const UPSERT_TAIL = Prisma.sql`
  ON CONFLICT ("subject") DO UPDATE SET
    "dueAt" = CASE
      WHEN "push_trigger"."claimOwner" IS NOT NULL THEN EXCLUDED."dueAt"
      ELSE LEAST("push_trigger"."dueAt", EXCLUDED."dueAt")
    END,
    "rev" = "push_trigger"."rev" + 1`

/** Conversations of an organization whose state moved; nothing is written while the organization has no device. */
export async function enqueueOrgPushTriggers(
  tx: PrismaLike,
  policy: PushTriggerPolicy,
  orgId: string,
  rootSessionIds: readonly string[],
  delayMs: number = policy.graceMs
): Promise<void> {
  if (!policy.enabled || rootSessionIds.length === 0) return
  const due = new Date(policy.now() + delayMs)
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "push_trigger" ("subject", "dueAt")
    SELECT 'session:' || id, ${due} FROM unnest(${[...new Set(rootSessionIds)]}::text[]) AS id
    WHERE EXISTS (SELECT 1 FROM "push_device" d WHERE d."orgId" = ${orgId})
    ${UPSERT_TAIL}`)
}

/** Conversations a member read: only those with a notice for them, evaluated at once (§3.2). */
export async function enqueueReadPushTriggers(
  tx: PrismaLike,
  policy: PushTriggerPolicy,
  userId: string,
  sessionIds: readonly string[]
): Promise<void> {
  if (!policy.enabled || sessionIds.length === 0) return
  const due = new Date(policy.now())
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "push_trigger" ("subject", "dueAt")
    SELECT DISTINCT 'session:' || n."sessionId", ${due}::timestamptz
    FROM "push_notice" n
    WHERE n."userId" = ${userId} AND n."sessionId" = ANY(${[...new Set(sessionIds)]}::text[])
    ${UPSERT_TAIL}`)
}

/** Webchat conversations whose MCP write confirmations moved: their current conversation, and any older one still showing a `confirm` (§3.2). */
export async function enqueueConfirmPushTriggers(
  tx: PrismaLike,
  policy: PushTriggerPolicy,
  conversationIds: readonly string[],
  delayMs: number = policy.graceMs
): Promise<void> {
  if (!policy.enabled || conversationIds.length === 0) return
  const due = new Date(policy.now() + delayMs)
  const ids = [...new Set(conversationIds)]
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "push_trigger" ("subject", "dueAt")
    SELECT DISTINCT subject, ${due}::timestamptz FROM (
      SELECT 'session:' || COALESCE(s."taskParentSessionId", s."id") AS subject
      FROM "webchat_conversation" c
      JOIN "session_meta" s ON s."id" = c."currentSessionId"
      WHERE c."id" = ANY(${ids}::uuid[])
        AND EXISTS (SELECT 1 FROM "push_device" d WHERE d."orgId" = c."orgId")
      UNION
      SELECT 'session:' || n."sessionId" AS subject
      FROM "push_notice" n
      JOIN "session_meta" s ON s."id" = n."sessionId"
      WHERE n."kind" = 'confirm' AND s."platform" = 'webchat' AND s."channel" = ANY(${ids}::text[])
    ) AS due_subjects
    ${UPSERT_TAIL}`)
}

export const requestPushSubject = (requestId: string): string => `request:${requestId}`

/** Capability requests whose audience or state moved; nothing is written while the organization has no device. */
export async function enqueueRequestPushTriggers(
  tx: PrismaLike,
  policy: PushTriggerPolicy,
  requestIds: readonly string[],
  delayMs: number = policy.graceMs
): Promise<void> {
  if (!policy.enabled || requestIds.length === 0) return
  const due = new Date(policy.now() + delayMs)
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "push_trigger" ("subject", "dueAt")
    SELECT 'request:' || r."id"::text, ${due}::timestamptz
    FROM "capability_request" r
    WHERE r."id" = ANY(${[...new Set(requestIds)]}::uuid[])
      AND EXISTS (SELECT 1 FROM "push_device" d WHERE d."orgId" = r."orgId")
    ${UPSERT_TAIL}`)
}
