/** PgEmailSignInThrottleRepo — fixed-window counters for sign-in links (email-link-sign-in.md §5). */
import { Prisma } from '../../generated/prisma/client.js'
import type { PrismaLike } from '../prisma.js'
import type { EmailSignInHit, EmailSignInThrottleRepo } from '../../email-sign-in/service.js'

export class PgEmailSignInThrottleRepo implements EmailSignInThrottleRepo {
  constructor(private readonly db: PrismaLike) {}

  // One statement, so two replicas counting the same key never lose a hit; a window past its length restarts at 1.
  async hit(key: string, windowMs: number, now: Date): Promise<{ count: number; windowAt: Date }> {
    const expired = new Date(now.getTime() - windowMs)
    const rows = await this.db.$queryRaw<{ count: number; windowAt: Date }[]>(Prisma.sql`
      INSERT INTO "email_sign_in_throttle" ("key", "windowAt", "count") VALUES (${key}, ${now}, 1)
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "email_sign_in_throttle"."windowAt" <= ${expired} THEN 1 ELSE "email_sign_in_throttle"."count" + 1 END,
        "windowAt" = CASE WHEN "email_sign_in_throttle"."windowAt" <= ${expired} THEN ${now} ELSE "email_sign_in_throttle"."windowAt" END
      RETURNING "count", "windowAt"`)
    return rows[0]!
  }

  // Matched on the window too: a hit counted in a window that has since restarted is not taken from the new one.
  async release(hits: readonly EmailSignInHit[]): Promise<void> {
    if (hits.length === 0) return
    await this.db.emailSignInThrottle.updateMany({
      where: { OR: hits.map(({ key, windowAt }) => ({ key, windowAt })), count: { gt: 0 } },
      data: { count: { decrement: 1 } }
    })
  }

  async purge(before: Date): Promise<void> {
    await this.db.emailSignInThrottle.deleteMany({ where: { windowAt: { lt: before } } })
  }
}
