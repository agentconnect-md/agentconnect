// What makes a webchat session unread (mobile-push.md §2.1): its agent's newest reply, or its activity from a daemon that does not report replies.
import { Prisma } from '../generated/prisma/client.js'

const replyOrActivity = (alias: string) => Prisma.raw(`COALESCE(${alias}."lastReplyAt", ${alias}."lastActivityAt")`)

/** The moment `s` last had something to read, its coordinator tasks included (auto-session-mode.md §6.2); compare it with `readAt`. */
export const UNREAD_ACTIVITY_SQL = Prisma.sql`GREATEST(
  ${replyOrActivity('s')},
  COALESCE(
    (SELECT max(${replyOrActivity('t')}) FROM "session_meta" t WHERE t."taskParentSessionId" = s."id"),
    ${replyOrActivity('s')}
  )
)`
