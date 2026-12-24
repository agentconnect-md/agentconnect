import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  directoryCommands,
  type ControlPlaneExtensionContext,
  type ExtensionPrisma,
  type OrgCapabilityState
} from '@agentconnect.md/control-plane/extension-api'
import { z } from 'zod'
import { dayMs, directoryKey, type Identity } from './license.js'

export type Tx = ExtensionPrisma.TransactionClient
export class DirectoryError extends Error {
  override name = 'DirectoryError'
  constructor(
    readonly status: number,
    detail: string,
    readonly scimType?: string
  ) {
    super(detail)
  }
}
export const conflict = () => new DirectoryError(409, 'This identity is already in use.', 'uniqueness')
export const missing = () => new DirectoryError(404, 'Resource not found.')
const denied = () => new DirectoryError(403, 'Directory provisioning is unavailable.')
const unauthorized = () => new DirectoryError(401, 'A valid directory token is required.')
export function failure(error: unknown) {
  if (error instanceof DirectoryError) return error
  if (error instanceof z.ZodError) return new DirectoryError(400, 'Invalid request.', 'invalidValue')
  if ((error as { code?: string })?.code === 'P2002') return conflict()
  return new DirectoryError(500, 'Unable to process the directory request.')
}

export type DirectoryContext = Pick<ControlPlaneExtensionContext, 'prisma' | 'clock' | 'directoryTokenDigest'> & {
  source: 'deployment' | 'organization'
  capabilities: (orgId: string) => Promise<Record<string, OrgCapabilityState>>
}
export function deploymentDirectory(
  identity: Identity,
  ctx: Pick<DirectoryContext, 'prisma' | 'clock' | 'capabilities'>
): DirectoryContext {
  const key = directoryKey(identity)
  return {
    ...ctx,
    source: 'deployment',
    directoryTokenDigest: (token) => createHmac('sha256', key).update(token).digest('hex')
  }
}
const deployment = z.object({
  auth: z.object({ mode: z.literal('oidc'), sso: z.object({ connectorId: z.string().min(1) }) }),
  logto: z.object({ ssoConnector: z.object({ connectorId: z.string(), domains: z.array(z.string()) }) })
})

async function connector(db: Tx, source: DirectoryContext['source'], orgId: string) {
  if (source === 'deployment') {
    const config = await db.deploymentConfig.findFirst({ select: { values: true } })
    const parsed = deployment.safeParse(config?.values)
    if (!parsed.success) return
    const sso = parsed.data.logto.ssoConnector
    if (sso.connectorId === parsed.data.auth.sso.connectorId && sso.domains.length) return sso
    return
  }
  const sso = await db.orgSsoConnection.findUnique({ where: { orgId } })
  if (!sso?.activatedAt) return
  const domains = await db.orgDomain.findMany({ where: { orgId, verifiedAt: { not: null } }, select: { domain: true } })
  if (domains.length) return { connectorId: sso.logtoConnectorId, domains: domains.map((row) => row.domain) }
}

export type Scope = { tx: Tx; orgId: string; connectionId: string; domains: string[] }
export const email = z.email().max(254).toLowerCase()
export const external = z.string().trim().min(1).max(255)
export async function provision(
  { tx, orgId, connectionId, domains }: Scope,
  userName: string,
  externalId?: string,
  displayName?: string,
  adopt = false
) {
  if (!domains.includes(userName.split('@')[1]!))
    throw new DirectoryError(400, 'Use an email address on a configured SSO domain.', 'invalidValue')
  const repo = await directoryCommands(tx)
  const result = await repo.provision(orgId, connectionId, {
    externalId: externalId ?? randomUUID(),
    email: userName,
    displayName,
    role: 'collaborator',
    adopt
  })
  if (result.outcome !== 'changed') throw conflict()
  const member = await tx.membership.findUniqueOrThrow({
    where: { orgId_userId: { orgId, userId: result.member.userId } }
  })
  return tx.directoryProfile.create({
    data: { membershipId: member.id, connectionId, userName, externalId, displayName }
  })
}

const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('issue') }),
  z.strictObject({ action: z.literal('revoke'), tokenId: z.uuid() }),
  z.strictObject({ action: z.literal('adopt'), email, externalId: external.optional() })
])
export async function manage(ctx: DirectoryContext, orgId: string, body?: unknown, actorUserId?: string) {
  const cmd = body === undefined ? undefined : action.parse(body)
  const { prisma, source } = ctx
  const allowed = (await ctx.capabilities(orgId)).scim === 'active'
  return prisma.$transaction(async (tx) => {
    // Serialize the first issuance as well as rotations.
    const org = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM org WHERE id=${orgId} FOR NO KEY UPDATE`
    if (!org.length) throw missing()
    const now = new Date(ctx.clock.now())
    let row = await tx.directoryConnection.findUnique({ where: { orgId } })
    if (row && row.source !== source) throw denied()
    if (!allowed && !row) throw denied()
    const sso = await connector(tx, source, orgId)
    const ready = !!sso && (!row || row.connectorId === sso.connectorId)
    if (row && cmd) await tx.$queryRaw`SELECT id FROM directory_connection WHERE id=${row.id}::uuid FOR UPDATE`
    const active = { revokedAt: null, expiresAt: { gt: now } }
    let targetId: string | undefined
    let token: string | undefined
    if (cmd) {
      if (cmd.action === 'revoke') {
        if (!row) throw missing()
        targetId = cmd.tokenId
        const result = await tx.directoryToken.updateMany({
          where: { id: cmd.tokenId, connectionId: row.id, revokedAt: null },
          data: { revokedAt: now }
        })
        if (!result.count) throw missing()
      } else {
        if (!allowed || !ready || !sso) throw denied()
        row ??= await tx.directoryConnection.create({ data: { orgId, source, connectorId: sso.connectorId } })
        const connectionId = row.id
        if (cmd.action === 'issue') {
          if ((await tx.directoryToken.count({ where: { connectionId, ...active } })) >= 2)
            throw new DirectoryError(409, 'Revoke an existing token before issuing another.')
          token = 'acscim_' + randomBytes(32).toString('base64url')
          targetId = (
            await tx.directoryToken.create({
              data: {
                connectionId,
                digest: ctx.directoryTokenDigest(token),
                tail: token.slice(-6),
                expiresAt: new Date(now.getTime() + 365 * dayMs)
              }
            })
          ).id
        } else {
          targetId = (
            await provision(
              { tx, orgId, connectionId, domains: sso.domains },
              cmd.email,
              cmd.externalId,
              undefined,
              true
            )
          ).membershipId
        }
      }
      await tx.auditEvent.create({
        data: {
          orgId,
          kind: 'directory_change',
          actorUserId,
          details: { action: cmd.action, source, connectionId: row.id, targetId }
        }
      })
    }
    const tokens = row
      ? await tx.directoryToken.findMany({
          where: { connectionId: row.id, ...active },
          select: { id: true, tail: true, expiresAt: true },
          orderBy: { createdAt: 'asc' }
        })
      : []
    return { ready, canManage: allowed && ready, token, tokens }
  })
}

// Limit authenticated calls per token per process without retaining raw credentials.
export function authenticate(ctx: DirectoryContext) {
  let minute = 0
  const calls = new Map<string, number>()
  return async function run<T>(
    authorization: string | undefined,
    method: string,
    operation: string,
    fn: (scope: Scope) => Promise<T>
  ) {
    const token = /^Bearer (acscim_[\w-]{43})$/i.exec(authorization ?? '')?.[1]
    if (!token) throw unauthorized()
    const digest = ctx.directoryTokenDigest(token)
    const found = await ctx.prisma.directoryToken.findUnique({ where: { digest }, include: { connection: true } })
    if (
      !found ||
      found.revokedAt ||
      found.expiresAt.getTime() <= ctx.clock.now() ||
      found.connection.source !== ctx.source
    )
      throw unauthorized()
    const { orgId, id: connectionId, connectorId } = found.connection
    const current = Math.floor(ctx.clock.now() / 60000)
    if (current !== minute) {
      calls.clear()
      minute = current
    }
    const n = (calls.get(found.id) ?? 0) + 1
    calls.set(found.id, n)
    if (n > 600) throw new DirectoryError(429, 'Rate limit exceeded.')
    const audit = { orgId, kind: 'directory_change' as const, details: { operation, connectionId, tokenId: found.id } }
    try {
      const state = (await ctx.capabilities(orgId)).scim
      if (state !== 'active' && !(ctx.source === 'deployment' && state === 'read_only')) throw denied()
      return await ctx.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM directory_connection WHERE id=${connectionId}::uuid FOR UPDATE`
        const valid = await tx.directoryToken.findFirst({
          where: { digest, revokedAt: null, expiresAt: { gt: new Date(ctx.clock.now()) } }
        })
        if (!valid) throw unauthorized()
        const sso = await connector(tx, ctx.source, orgId)
        if (!sso || sso.connectorId !== connectorId) throw denied()
        const result = await fn({ tx, orgId, connectionId, domains: sso.domains })
        if (method !== 'GET') await tx.auditEvent.create({ data: audit })
        return result
      })
    } catch (error) {
      const reason = failure(error)
      await ctx.prisma.auditEvent.create({ data: { ...audit, details: { ...audit.details, status: reason.status } } })
      throw reason
    }
  }
}
