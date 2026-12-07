import { Prisma, type WebchatMcpOperation } from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { enqueueConfirmPushTriggers, PUSH_TRIGGERS_OFF, type PushTriggerPolicy } from '../push-trigger.js'
import {
  WEBCHAT_MCP_OPERATION_MAX_RESPONSE_BYTES,
  type CompleteWebchatMcpOperationInput,
  type CreateWebchatMcpOperationInput,
  type CreateWebchatMcpOperationResult,
  type ReapWebchatMcpOperationsResult,
  type WebchatMcpOperationRecord,
  type WebchatMcpOperationRepo
} from '../ports.js'

const TERMINAL = ['completed', 'failed', 'ambiguous', 'stale'] as const
const RESPONSE_RETENTION_MS = 24 * 60 * 60_000

const toRecord = (row: WebchatMcpOperation): WebchatMcpOperationRecord => ({
  ...row,
  canonicalArguments: row.canonicalArguments
})

export class PgWebchatMcpOperationRepo implements WebchatMcpOperationRepo {
  constructor(
    private readonly db: PrismaLike,
    private readonly pushTriggers: PushTriggerPolicy = PUSH_TRIGGERS_OFF,
    /** Told when a post-commit push trigger could not be written; the write itself stands. */
    private readonly onPushTriggerError: (err: unknown) => void = () => {}
  ) {}

  /** A settled confirmation clears its push at once, in the settling transaction when push is on (mobile-push.md §3.2). */
  private async settling<T>(
    write: (tx: PrismaLike) => Promise<T>,
    conversationsOf: (result: T) => string[]
  ): Promise<T> {
    if (!this.pushTriggers.enabled) return write(this.db)
    return withAmbientTx(this.db, async (tx) => {
      const result = await write(tx)
      await enqueueConfirmPushTriggers(tx, this.pushTriggers, conversationsOf(result), 0)
      return result
    })
  }

  /** After a serializable write commits: a trigger row other writers update would abort it with 40001; push is best effort. */
  private async afterCommit(conversationId: string, delayMs?: number): Promise<void> {
    await enqueueConfirmPushTriggers(this.db, this.pushTriggers, [conversationId], delayMs).catch(
      this.onPushTriggerError
    )
  }

  async createOrReplay(input: CreateWebchatMcpOperationInput): Promise<CreateWebchatMcpOperationResult> {
    const result = await this.createOrReplayTx(input)
    // A new confirmation waits on its owner: push after the grace period (mobile-push.md §2.1).
    if (result.kind === 'created') await this.afterCommit(input.conversationId)
    return result
  }

  private async createOrReplayTx(input: CreateWebchatMcpOperationInput): Promise<CreateWebchatMcpOperationResult> {
    return this.db.$transaction(
      async (tx) => {
        const [liveGrant] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT access_grant."id"
          FROM "webchat_mcp_access_grant" AS access_grant
          JOIN "webchat_mcp_delegation" AS authority
            ON authority."id" = access_grant."authorityId"
          JOIN "webchat_conversation" AS conversation
            ON conversation."id" = authority."conversationId"
           AND conversation."delegationGeneration" = authority."generation"
           AND conversation."userId" = authority."userId"
           AND conversation."orgId" = authority."orgId"
           AND conversation."agentId" = authority."agentId"
          JOIN "membership" AS member
            ON member."orgId" = authority."orgId"
           AND member."userId" = authority."userId"
           AND member."suspendedAt" IS NULL
          JOIN "agent" AS delegated_agent
            ON delegated_agent."id" = authority."agentId"
           AND delegated_agent."orgId" = authority."orgId"
           -- resource.view for the conversation owner, mirroring authorization/policy.ts:
           -- org-visible, selected, or an organization owner (the owner exception).
           AND (
             delegated_agent."visibility" = 'org'
             OR authority."userId" = ANY(delegated_agent."sharedWith")
             OR member."role" = 'owner'
           )
          -- Current-session fence: only the conversation's transactionally
          -- maintained pointer identifies the installed ACP session ('endedAt'
          -- is stamped after every turn and cannot mean "replaced"). Locking
          -- conversation + session serializes with pointer moves. Visibility is
          -- deliberately NOT a condition: the catalog follows the conversation
          -- owner, not the session's audience (webchat-preset-agentconnect-mcp.md §7).
          JOIN "session_meta" AS active_session
            ON active_session."id" = conversation."currentSessionId"
           AND active_session."agentId" = authority."agentId"
           AND active_session."platform" = 'webchat'
           AND active_session."channel" = authority."conversationId"::text
          WHERE access_grant."id" = ${input.grantId}
            AND access_grant."status" = 'active'
            AND access_grant."revokedAt" IS NULL
            AND access_grant."expiresAt" > ${input.now}
            AND authority."conversationId" = ${input.conversationId}
            AND authority."generation" = ${input.authorityGeneration}
            AND authority."userId" = ${input.userId}
            AND authority."revokedAt" IS NULL
            AND authority."expiresAt" > ${input.now}
          FOR UPDATE OF access_grant, authority, conversation, member, delegated_agent, active_session
        `)
        if (!liveGrant) return { kind: 'denied' }

        const [receipt] = await tx.$queryRaw<
          { requestHash: string; operationId: string; supersededAt: Date | null }[]
        >(Prisma.sql`
          SELECT "requestHash", "operationId", "supersededAt"
          FROM "webchat_mcp_transport_receipt"
          WHERE "grantId" = ${input.grantId}
            AND "jsonRpcRequestId" = ${input.jsonRpcRequestId}
          FOR UPDATE
        `)
        if (receipt) {
          const operation = await tx.webchatMcpOperation.findUnique({ where: { id: receipt.operationId } })
          if (!operation || operation.conversationId !== input.conversationId) return { kind: 'conflict' }
          if (receipt.requestHash === input.requestHash) return { kind: 'replayed', operation: toRecord(operation) }
          if (!TERMINAL.includes(operation.status as (typeof TERMINAL)[number]) || receipt.supersededAt) {
            return { kind: 'conflict' }
          }
        }

        const inserted = await tx.$executeRaw(Prisma.sql`
          INSERT INTO "webchat_mcp_operation" (
            "id", "conversationId", "createdAuthorityGeneration", "sourceGrantId", "userId",
            "toolName", "canonicalArguments", "intentHash", "status", "createdAt", "confirmationExpiresAt"
          ) VALUES (
            gen_random_uuid(), ${input.conversationId}::uuid, ${input.authorityGeneration}, ${input.grantId}::uuid,
            ${input.userId}, ${input.toolName}, ${JSON.stringify(input.canonicalArguments)}::jsonb, ${input.intentHash},
            'awaiting_confirmation', ${input.now}, ${input.confirmationExpiresAt}
          )
          ON CONFLICT ("conversationId", "intentHash") WHERE "status" = 'awaiting_confirmation' DO NOTHING
        `)
        const operation = await tx.webchatMcpOperation.findFirst({
          where: {
            conversationId: input.conversationId,
            intentHash: input.intentHash,
            status: 'awaiting_confirmation'
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
        })
        if (!operation) return { kind: 'conflict' }

        if (receipt) {
          await tx.webchatMcpTransportReceipt.update({
            where: { grantId_jsonRpcRequestId: { grantId: input.grantId, jsonRpcRequestId: input.jsonRpcRequestId } },
            data: {
              conversationId: input.conversationId,
              requestHash: input.requestHash,
              operationId: operation.id,
              createdAt: input.now,
              supersededAt: input.now
            }
          })
        } else {
          await tx.webchatMcpTransportReceipt.create({
            data: {
              grantId: input.grantId,
              jsonRpcRequestId: input.jsonRpcRequestId,
              conversationId: input.conversationId,
              requestHash: input.requestHash,
              operationId: operation.id,
              createdAt: input.now
            }
          })
        }
        return {
          kind: inserted === 1 ? 'created' : 'coalesced',
          operation: toRecord(operation)
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    )
  }

  async get(operationId: string): Promise<WebchatMcpOperationRecord | null> {
    const row = await this.db.webchatMcpOperation.findUnique({ where: { id: operationId } })
    return row ? toRecord(row) : null
  }

  async listPending(conversationId: string, userId: string, now: Date): Promise<WebchatMcpOperationRecord[]> {
    const rows = await this.db.webchatMcpOperation.findMany({
      where: { conversationId, userId, status: 'awaiting_confirmation', confirmationExpiresAt: { gt: now } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    })
    return rows.map(toRecord)
  }

  async claimForApproval(input: {
    operationId: string
    conversationId: string
    userId: string
    executionAttemptId: string
    claimedAt: Date
    recoveryDeadline: Date
  }): Promise<WebchatMcpOperationRecord | null> {
    const claimed = await this.claimForApprovalTx(input)
    // Approved or gone stale, it no longer waits: the push clears at once.
    await this.afterCommit(input.conversationId, 0)
    return claimed
  }

  private async claimForApprovalTx(input: {
    operationId: string
    conversationId: string
    userId: string
    executionAttemptId: string
    claimedAt: Date
    recoveryDeadline: Date
  }): Promise<WebchatMcpOperationRecord | null> {
    return this.db.$transaction(
      async (tx) => {
        // This is the approval ordering point. Authority rotation/revocation and
        // approval lock the same rows, so only one can commit as current.
        const [eligible] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT operation."id"
          FROM "webchat_mcp_operation" AS operation
          JOIN "webchat_mcp_access_grant" AS access_grant
            ON access_grant."id" = operation."sourceGrantId"
          JOIN "webchat_mcp_delegation" AS authority
            ON authority."id" = access_grant."authorityId"
          JOIN "webchat_conversation" AS conversation
            ON conversation."id" = operation."conversationId"
           AND conversation."delegationGeneration" = operation."createdAuthorityGeneration"
           AND conversation."delegationGeneration" = authority."generation"
           AND conversation."userId" = operation."userId"
           AND conversation."userId" = authority."userId"
           AND conversation."orgId" = authority."orgId"
           AND conversation."agentId" = authority."agentId"
          JOIN "membership" AS member
            ON member."orgId" = authority."orgId"
           AND member."userId" = authority."userId"
           AND member."suspendedAt" IS NULL
          JOIN "agent" AS delegated_agent
            ON delegated_agent."id" = authority."agentId"
           AND delegated_agent."orgId" = authority."orgId"
           -- resource.view for the conversation owner, mirroring authorization/policy.ts:
           -- org-visible, selected, or an organization owner (the owner exception).
           AND (
             delegated_agent."visibility" = 'org'
             OR authority."userId" = ANY(delegated_agent."sharedWith")
             OR member."role" = 'owner'
           )
          -- Same current-session fence as createOrReplay: the pointer, not
          -- endedAt ordering, names the installed session; the row locks below
          -- serialize approval against pointer moves. Visibility is not a condition.
          JOIN "session_meta" AS active_session
            ON active_session."id" = conversation."currentSessionId"
           AND active_session."agentId" = authority."agentId"
           AND active_session."platform" = 'webchat'
           AND active_session."channel" = authority."conversationId"::text
          WHERE operation."id" = ${input.operationId}::uuid
            AND operation."conversationId" = ${input.conversationId}::uuid
            AND operation."userId" = ${input.userId}
            AND operation."status" = 'awaiting_confirmation'
            AND operation."confirmationExpiresAt" > ${input.claimedAt}
            AND access_grant."status" = 'active'
            AND access_grant."revokedAt" IS NULL
            AND access_grant."expiresAt" > ${input.claimedAt}
            AND authority."revokedAt" IS NULL
            AND authority."expiresAt" > ${input.claimedAt}
          FOR UPDATE OF operation, access_grant, authority, conversation, member, delegated_agent, active_session
        `)
        if (!eligible) {
          await tx.webchatMcpOperation.updateMany({
            where: {
              id: input.operationId,
              conversationId: input.conversationId,
              userId: input.userId,
              status: 'awaiting_confirmation'
            },
            data: { status: 'stale', completedAt: input.claimedAt }
          })
          return null
        }
        const updated = await tx.webchatMcpOperation.updateMany({
          where: { id: input.operationId, status: 'awaiting_confirmation' },
          data: {
            status: 'executing',
            executionAttemptId: input.executionAttemptId,
            claimedAt: input.claimedAt,
            recoveryDeadline: input.recoveryDeadline
          }
        })
        if (updated.count !== 1) return null
        const row = await tx.webchatMcpOperation.findUnique({ where: { id: input.operationId } })
        return row ? toRecord(row) : null
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    )
  }

  async complete(input: CompleteWebchatMcpOperationInput): Promise<boolean> {
    if (input.boundedResponse.byteLength > WEBCHAT_MCP_OPERATION_MAX_RESPONSE_BYTES) return false
    const result = await this.db.webchatMcpOperation.updateMany({
      where: { id: input.operationId, status: 'executing', executionAttemptId: input.executionAttemptId },
      data: {
        status: input.status,
        boundedResponse: Buffer.from(input.boundedResponse),
        completedAt: input.completedAt
      }
    })
    return result.count === 1
  }

  async markAmbiguous(operationId: string, executionAttemptId: string, completedAt: Date): Promise<boolean> {
    const result = await this.db.webchatMcpOperation.updateMany({
      where: { id: operationId, status: 'executing', executionAttemptId },
      data: { status: 'ambiguous', completedAt }
    })
    return result.count === 1
  }

  async deny(operationId: string, conversationId: string, userId: string, completedAt: Date): Promise<boolean> {
    return this.settling(
      async (tx) => {
        const result = await tx.webchatMcpOperation.updateMany({
          where: { id: operationId, conversationId, userId, status: 'awaiting_confirmation' },
          data: { status: 'failed', completedAt }
        })
        return result.count === 1
      },
      (denied) => (denied ? [conversationId] : [])
    )
  }

  async reap(now: Date): Promise<ReapWebchatMcpOperationsResult> {
    const ambiguous = await this.db.webchatMcpOperation.updateMany({
      where: { status: 'executing', recoveryDeadline: { lte: now } },
      data: { status: 'ambiguous', completedAt: now }
    })
    const stale = await this.settling(
      (tx) =>
        tx.$queryRaw<{ conversationId: string }[]>(Prisma.sql`
          UPDATE "webchat_mcp_operation" SET "status" = 'stale', "completedAt" = ${now}
          WHERE "status" = 'awaiting_confirmation' AND "confirmationExpiresAt" <= ${now}
          RETURNING "conversationId"::text AS "conversationId"`),
      (rows) => rows.map((row) => row.conversationId)
    )
    const evicted = await this.db.webchatMcpOperation.updateMany({
      where: {
        status: { in: [...TERMINAL] },
        completedAt: { lt: new Date(now.getTime() - RESPONSE_RETENTION_MS) },
        boundedResponse: { not: null }
      },
      data: { boundedResponse: null }
    })
    return { markedAmbiguous: ambiguous.count, markedStale: stale.length, evictedResponses: evicted.count }
  }
}
