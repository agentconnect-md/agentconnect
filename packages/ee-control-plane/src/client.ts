import { randomUUID } from 'node:crypto'
import type { ControlPlaneExtensionContext, OrgCapabilityState } from '@agentconnect.md/control-plane/extension-api'
import { z } from 'zod'
import { dayMs, fingerprint, Grant, Refusal, Reply, type Authority, type Identity } from './license.js'

type Context = Pick<ControlPlaneExtensionContext, 'prisma' | 'clock'>
type Db = Context['prisma']
type Row = NonNullable<Awaited<ReturnType<Db['deploymentLicense']['findFirst']>>>
type Tx = Pick<Db, '$queryRaw'>
const slot = { id: 1 }
const minute = 60_000
const hour = 60 * minute
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const midnight = (iso: string) => new Date(iso.slice(0, 10))
const release = { leaseId: null, leaseUntil: null }
const terminal = ['closed', 'revoked']
const sample = z.object({ day: z.iso.date(), used: z.int32().nonnegative() })
const closingReport = z.object({
  sourceId: z.uuid(),
  generation: z.int32(),
  days: z.array(sample),
  completeThrough: z.iso.date().optional(),
  requestId: z.uuid()
})

// Include explicit zero days and revisit earlier dates if a transaction committed after the previous snapshot.
async function snapshot(db: Tx, row: Row, now: number) {
  if (!row.firstDay || !row.endsAt || !row.sourceId) throw new Error('Not activated')
  const last = date(Math.min(now, +row.endsAt - 1))
  const days = await db.$queryRaw<z.infer<typeof sample>[]>`
    SELECT to_char(t.day, 'YYYY-MM-DD') AS day, COALESCE(u.used, 0) AS used
    FROM generate_series(${date(+row.firstDay)}::timestamp, ${last}::timestamp, interval '1 day') t(day)
    LEFT JOIN deployment_usage_day u ON u."sourceId" = ${row.sourceId}::uuid
      AND u.generation = ${row.generation} AND u.day = t.day::date
    WHERE t.day::date > COALESCE(${row.sentThrough && date(+row.sentThrough)}::date, '-infinity'::date)
       OR (u.used > u.acknowledged AND NOT u.rejected) OR t.day::date = ${last}::date
    ORDER BY t.day LIMIT 400`
  const through = date(Math.min(now - dayMs, Date.parse(days.at(-1)?.day ?? last)))
  return {
    sourceId: row.sourceId,
    generation: row.generation,
    days,
    ...(through >= date(+row.firstDay) ? { completeThrough: through } : {})
  }
}

export class LicenseClient {
  constructor(
    private readonly ctx: Context,
    private readonly identity: Identity,
    private readonly server: Authority,
    private readonly activationKey?: () => string
  ) {}

  private async claims(row: Row) {
    if (!row.certificate || !row.sourceId || !row.contractId || row.deploymentId !== this.identity.deploymentId) return
    const claims = await this.server.verify(row.certificate, { ...row, sourceId: row.sourceId }, this.ctx.clock.now())
    if (claims.revision === row.revision && claims.iat * 1000 === row.issuedAt?.getTime()) return claims
  }

  async capabilities(): Promise<Record<string, OrgCapabilityState>> {
    const row = await this.ctx.prisma.deploymentLicense.findUnique({ where: slot })
    if (!row || row.generation !== this.identity.generation || row.state === 'closed') return {}
    const claims = await this.claims(row).catch(() => undefined)
    if (!claims) return {}
    const state = row.state === 'active' && !claims.expired ? 'active' : 'read_only'
    return Object.fromEntries(claims.features.map((name) => [name, state]))
  }

  async status() {
    const row = await this.ctx.prisma.deploymentLicense.findUnique({ where: slot })
    if (!row) return { state: 'unconfigured', deploymentId: this.identity.deploymentId }
    const claims = await this.claims(row).catch(() => undefined)
    const rejected = row.sourceId
      ? await this.ctx.prisma.deploymentUsageDay.findMany({
          where: { sourceId: row.sourceId, generation: row.generation, rejected: true },
          select: { day: true, used: true }
        })
      : []
    return {
      deploymentId: row.deploymentId,
      sourceId: row.sourceId,
      contractId: row.contractId,
      generation: row.generation,
      state: row.state !== 'active' ? row.state : !claims ? 'invalid' : claims.expired ? 'expired' : 'active',
      issuedAt: claims && new Date(claims.iat * 1000),
      contractEndsAt: claims?.contractEndsAt,
      expiresAt: claims && new Date(claims.exp * 1000),
      nextSync: row.nextSync,
      nextRenew: row.nextRenew,
      completeThrough: row.completeThrough,
      lastError: row.lastError,
      rejected,
      capabilities: await this.capabilities()
    }
  }

  // Only an explicit operator action may replace a database's deployment identity.
  async bind(previousDeploymentId: string) {
    const { prisma, clock } = this.ctx
    const { deploymentId, generation } = this.identity
    if (previousDeploymentId === deploymentId || generation !== 1) throw new Error('Use a fresh identity')
    const current = await prisma.deploymentLicense.findUnique({ where: slot })
    if (!current || current.deploymentId !== previousDeploymentId) throw new Refusal('identity_mismatch')
    const grant = await this.activate()
    const now = new Date(clock.now())
    await prisma.$transaction(async (tx) => {
      await tx.deploymentLicense.delete({ where: { ...slot, deploymentId: previousDeploymentId } })
      await tx.deploymentLicense.create({
        data: { ...slot, deploymentId, ...grant, state: 'active', nextSync: now, nextRenew: now }
      })
    })
  }

  private async activate() {
    const key = z
      .string()
      .regex(/^aclk_[\w-]{43}$/)
      .parse(this.activationKey?.())
    const { deploymentId, requestId } = this.identity
    const response = await this.server.post('activate', key, {
      deploymentId,
      requestId,
      credentialDigest: fingerprint(this.identity)
    })
    return this.validateGrant(null, response)
  }

  async sync(operation: 'tick' | 'sync' | 'activate' | 'renew' | 'deactivate') {
    const { clock, prisma } = this.ctx
    const { deploymentId, generation } = this.identity
    const now = new Date(clock.now())
    const current = await prisma.deploymentLicense.findUnique({ where: slot })
    // Interactive activation supplies a key for a single request. Do not compete with it on every tick.
    if (operation === 'tick' && !this.activationKey && !current?.sourceId) return
    if (operation === 'renew' && !current?.sourceId) throw new Refusal('not_activated')
    if (!current) {
      if (operation === 'deactivate') throw new Error('Not activated')
      await prisma.deploymentLicense.createMany({
        data: { ...slot, deploymentId, generation, state: 'pending', nextSync: now, nextRenew: now },
        skipDuplicates: true
      })
    } else if (current.deploymentId !== deploymentId || generation < current.generation) {
      throw new Refusal('identity_mismatch')
    } else if (operation === 'tick' && (terminal.includes(current.state) || current.nextSync > now)) return
    const leaseId = randomUUID()
    const [row] = await prisma.deploymentLicense.updateManyAndReturn({
      where: {
        ...slot,
        deploymentId,
        generation: { lte: generation },
        state:
          operation === 'activate'
            ? 'pending'
            : operation === 'renew'
              ? { in: ['active', 'expired'] }
              : { notIn: terminal },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        ...(operation === 'tick' ? { nextSync: { lte: now } } : {})
      },
      data: { leaseId, leaseUntil: new Date(+now + minute) }
    })
    if (!row) {
      if (operation !== 'tick') throw new Refusal('deployment_unavailable')
      return
    }

    try {
      if (row.closing || operation === 'deactivate') return await this.close(row, leaseId)
      if (!row.sourceId) {
        await this.finish(leaseId, await this.activate())
        return
      }

      const recovery = row.generation !== generation
      const renew = recovery || operation !== 'tick' || row.nextRenew <= now || row.state === 'expired'
      const batch = recovery ? { sourceId: row.sourceId, generation, days: [] } : await snapshot(prisma, row, +now)
      const response = await this.server.post(renew ? 'renew' : 'usage', this.identity.credential, batch)
      const result = Reply.parse(response)
      const grant = renew && result.status === 'active' ? await this.validateGrant(row, response) : undefined
      if (recovery && !grant) throw new Error('Recovery requires an active contract')
      const sent = new Map(batch.days.map((d) => [d.day, d.used]))
      for (const day of result.rejected) if (!sent.delete(day)) throw new Error('Unexpected rejection')
      // Preserve disputes for reconciliation without preventing certificate renewal.
      const acknowledged = result.acknowledged.filter(({ day, used }) => {
        const count = sent.get(day)
        if (!sent.delete(day)) throw new Error('Unexpected acknowledgement')
        if (count !== used) result.rejected.push(day)
        return count === used
      })
      if (sent.size) throw new Error('Incomplete acknowledgement')
      const last = batch.days.at(-1)
      const sentThrough = last && new Date(Math.max(+midnight(last.day), row.sentThrough?.getTime() ?? 0))
      await this.finish(leaseId, grant, {
        ...result,
        generation,
        sourceId: row.sourceId,
        acknowledged,
        sentThrough: sentThrough ?? null
      })
    } catch (err) {
      const code = err instanceof Refusal ? err.code : 'sync_failed'
      const revoked = code === 'deployment_revoked' || code === 'contract_terminated'
      if (code === 'invalid_final_usage' && (operation === 'deactivate' || row.closing)) {
        await prisma.$executeRaw`
          UPDATE deployment_license SET closing = NULL, state = 'active', "lastError" = ${code},
            "leaseId" = NULL, "leaseUntil" = NULL WHERE "leaseId" = ${leaseId}::uuid AND state = 'closing'`
        throw err
      }
      await prisma.deploymentLicense.updateMany({
        where: { ...slot, leaseId },
        data: {
          ...release,
          lastError: code,
          nextSync: new Date(clock.now() + 5 * minute),
          ...(revoked ? { state: 'revoked' } : {})
        }
      })
      throw new Refusal(code)
    }
  }

  private async validateGrant(row: Row | null, response: unknown) {
    const grant = Grant.parse(response)
    if (row && row.sourceId !== grant.sourceId) throw new Error('Wrong source')
    if (grant.generation !== this.identity.generation) throw new Error('Wrong generation')
    const claims = await this.server.verify(
      grant.certificate,
      {
        ...this.identity,
        sourceId: grant.sourceId,
        contractId: row?.contractId ?? null
      },
      this.ctx.clock.now()
    )
    if (
      claims.expired ||
      (row &&
        (claims.revision < row.revision ||
          (claims.revision === row.revision && claims.iat * 1000 < (row.issuedAt?.getTime() ?? 0))))
    )
      throw new Error('Stale license')
    return {
      sourceId: grant.sourceId,
      certificate: grant.certificate,
      generation: grant.generation,
      contractId: claims.contractId,
      revision: claims.revision,
      issuedAt: new Date(claims.iat * 1000),
      firstDay: midnight(grant.generationAt),
      endsAt: midnight(claims.contractEndsAt)
    }
  }

  // Fence all post-network writes, including acknowledgements, against a newer replica.
  private async finish(
    leaseId: string,
    grant?: Awaited<ReturnType<LicenseClient['validateGrant']>>,
    usage?: z.infer<typeof Reply> & { sourceId: string; generation: number; sentThrough: Date | null }
  ) {
    const now = this.ctx.clock.now()
    const backlog = usage && usage.acknowledged.length + usage.rejected.length === 400
    await this.ctx.prisma.$transaction(async (tx) => {
      const saved = await tx.deploymentLicense.updateMany({
        where: { ...slot, leaseId },
        data: {
          ...release,
          ...grant,
          state: usage?.status ?? 'active',
          ...(grant ? { nextRenew: new Date(now + dayMs) } : {}),
          nextSync: new Date(now + (backlog ? minute : hour)),
          sentThrough: usage?.sentThrough ?? null,
          completeThrough: usage?.completeThrough ? midnight(usage.completeThrough) : null,
          lastError: usage?.rejected.length ? 'usage_rejected' : null
        }
      })
      if (!saved.count) throw new Error('Lost lease')
      if (usage?.rejected.length) {
        await tx.deploymentUsageDay.updateMany({
          where: { sourceId: usage.sourceId, generation: usage.generation, day: { in: usage.rejected.map(midnight) } },
          data: { rejected: true }
        })
      }
      if (usage?.acknowledged.length) {
        await tx.$executeRaw`
          UPDATE deployment_usage_day AS d SET acknowledged = a.used, rejected = false
          FROM jsonb_to_recordset(${JSON.stringify(usage.acknowledged)}::jsonb) AS a(day date, used int)
          WHERE d."sourceId" = ${usage.sourceId}::uuid AND d.generation = ${usage.generation}
            AND d.day = a.day AND d.used >= a.used AND d.acknowledged < a.used`
      }
    })
  }

  private async close(row: Row, leaseId: string) {
    const { prisma, clock } = this.ctx
    // Freeze admission accounting and persist the exact final request before sending it.
    const report = row.closing
      ? closingReport.parse(row.closing)
      : await prisma.$transaction(async (tx) => {
          if (row.generation !== this.identity.generation) throw new Error('Recover first')
          await tx.deploymentLicense.update({ where: { ...slot, leaseId }, data: { state: 'closing' } })
          const batch = await snapshot(tx, row, clock.now())
          if (!batch.days.length || batch.days.length === 400) throw new Refusal('sync_before_closing')
          const final = { ...batch, requestId: randomUUID() }
          await tx.deploymentLicense.update({ where: slot, data: { closing: final } })
          return final
        })
    const response = await this.server.post('deactivate', this.identity.credential, report)
    z.object({ deactivated: z.literal(true) }).parse(response)
    await prisma.deploymentLicense.update({
      where: { ...slot, leaseId },
      data: { ...release, state: 'closed', lastError: null, certificate: null }
    })
  }
}

export function background(client: LicenseClient, clock: Context['clock']) {
  let timer: ReturnType<typeof clock.setTimeout> | undefined
  let pending: Promise<void> | undefined
  let stopped = false
  const run = () => {
    pending = client
      .sync('tick')
      .catch((err) => {
        console.warn('License synchronization failed:', err instanceof Refusal ? err.code : 'local_error')
      })
      .finally(() => {
        if (!stopped) timer = clock.setTimeout(run, minute)
      })
  }
  return {
    startBackground: run,
    async shutdown() {
      stopped = true
      if (timer !== undefined) clock.clearTimeout(timer)
      await pending
    },
    capabilities: () => client.capabilities()
  }
}
