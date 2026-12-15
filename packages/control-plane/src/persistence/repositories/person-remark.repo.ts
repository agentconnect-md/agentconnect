/** PgPersonRemarkRepo — names organization owners set for chat participants, per platform and person id. */
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js'
import type { PrismaLike } from '../prisma.js'
import type { OrgId } from '../../domain/ids.js'
import type { PersonRemarkRecord, PersonRemarkRepo } from '../ports.js'

export class PgPersonRemarkRepo implements PersonRemarkRepo {
  constructor(private readonly db: PrismaLike) {}

  private inTransaction<T>(run: (tx: PrismaLike) => Promise<T>): Promise<T> {
    return '$transaction' in this.db ? (this.db as PrismaClient).$transaction((tx) => run(tx)) : run(this.db)
  }

  listForPlatform(orgId: OrgId, platform: string): Promise<PersonRemarkRecord[]> {
    return this.db.personRemark.findMany({
      where: { orgId, platform },
      select: { personId: true, name: true },
      orderBy: { personId: 'asc' }
    })
  }

  set(
    input: { orgId: OrgId; platform: string; personId: string; name: string; updatedBy: string },
    max: number
  ): Promise<'saved' | 'full'> {
    const { orgId, platform, personId, name, updatedBy } = input
    return this.inTransaction(async (tx) => {
      // One save per organization and platform at a time, so two new remarks cannot both pass the count.
      const scope = JSON.stringify(['person-remark', orgId, platform])
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0)) IS NULL AS "locked"`)
      const key = { orgId_platform_personId: { orgId, platform, personId } }
      const held = await tx.personRemark.findUnique({ where: key, select: { name: true } })
      if (!held && (await tx.personRemark.count({ where: { orgId, platform } })) >= max) return 'full'
      await tx.personRemark.upsert({
        where: key,
        create: { orgId, platform, personId, name, updatedBy },
        update: { name, updatedBy }
      })
      return 'saved'
    })
  }

  async remove(orgId: OrgId, platform: string, personId: string): Promise<boolean> {
    const { count } = await this.db.personRemark.deleteMany({ where: { orgId, platform, personId } })
    return count > 0
  }
}
