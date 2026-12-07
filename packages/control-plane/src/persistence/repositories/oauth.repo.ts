/**
 * PgOAuthRepo — `OAuthRepo` over Prisma (agent-assistant.md §7).
 *
 * The embedded OAuth AS's protocol state: dynamically-registered clients, single-use
 * authorization codes (hash-only, consumed atomically), and refresh-token grants
 * (rotated via compare-and-swap on the current hash). Access tokens live in `api_key`
 * (principalType='oauth'), NOT here.
 */
import type { AppDevice, DeviceLink, OAuthClient, OAuthCode, OAuthGrant } from '../../generated/prisma/client.js'
import { Prisma, withAmbientTx, type PrismaLike } from '../prisma.js'
import { queueFarewellsTx } from './push.repo.js'
import type {
  OAuthRepo,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  CreateOAuthClientInput,
  CreateOAuthCodeInput,
  CreateOAuthGrantInput,
  CreateDeviceGrantInput,
  AppDeviceRecord,
  AppDeviceListing,
  DeviceGrantMethod,
  DevicePlatform,
  DeviceInfoInput,
  DeviceLinkGuard,
  DeviceLinkPatch,
  DeviceLinkRecord,
  DeviceLinkStatus
} from '../ports.js'

function toClient(c: OAuthClient): OAuthClientRecord {
  return {
    clientId: c.clientId,
    clientName: c.clientName,
    redirectUris: c.redirectUris,
    grantTypes: c.grantTypes,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt
  }
}

function toCode(c: OAuthCode): OAuthCodeRecord {
  return {
    codeHash: c.codeHash,
    clientId: c.clientId,
    redirectUri: c.redirectUri,
    userId: c.userId,
    orgId: c.orgId,
    scopes: c.scopes,
    codeChallenge: c.codeChallenge,
    codeChallengeMethod: c.codeChallengeMethod,
    resource: c.resource,
    expiresAt: c.expiresAt,
    consumedAt: c.consumedAt,
    device: c.device,
    signInSubject: c.signInSubject,
    signInSsoConnector: c.signInSsoConnector
  }
}

function toGrant(g: OAuthGrant): OAuthGrantRecord {
  return {
    id: g.id,
    userId: g.userId,
    orgId: g.orgId,
    clientId: g.clientId,
    scopes: g.scopes,
    resource: g.resource,
    rtHash: g.rtHash,
    prevRtHash: g.prevRtHash,
    rtExpiresAt: g.rtExpiresAt,
    createdAt: g.createdAt,
    lastUsedAt: g.lastUsedAt,
    revokedAt: g.revokedAt,
    deviceId: g.deviceId,
    method: g.method as DeviceGrantMethod | null,
    canSwitch: g.canSwitch,
    signInSubject: g.signInSubject,
    signInSsoConnector: g.signInSsoConnector
  }
}

function toDevice(d: AppDevice): AppDeviceRecord {
  return {
    id: d.id,
    userId: d.userId,
    installationId: d.installationId,
    name: d.name,
    platform: d.platform as DevicePlatform,
    model: d.model,
    osVersion: d.osVersion,
    appId: d.appId,
    appVersion: d.appVersion,
    clientId: d.clientId,
    signInMethod: d.signInMethod as 'qr' | 'browser',
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt
  }
}

function toLink(l: DeviceLink): DeviceLinkRecord {
  return {
    id: l.id,
    codeHash: l.codeHash,
    userId: l.userId,
    orgId: l.orgId,
    scopes: l.scopes,
    status: l.status as DeviceLinkStatus,
    createdAt: l.createdAt,
    expiresAt: l.expiresAt,
    heartbeatAt: l.heartbeatAt,
    sameDevice: l.sameDevice,
    lastPolledAt: l.lastPolledAt,
    pollInterval: l.pollInterval,
    signInSubject: l.signInSubject,
    signInSsoConnector: l.signInSsoConnector,
    clientId: l.clientId,
    codeChallenge: l.codeChallenge,
    device: (l.device as DeviceInfoInput | null) ?? null,
    deviceId: l.deviceId,
    matchNumber: l.matchNumber,
    matchChoices: l.matchChoices
  }
}

/** A grant that can still act: not revoked and its refresh not expired (§5.4). */
const liveGrant = (at: Date): Prisma.OAuthGrantWhereInput => ({
  revokedAt: null,
  OR: [{ rtExpiresAt: null }, { rtExpiresAt: { gt: at } }]
})

/** Revoke one grant inside `tx`: the row, its push devices and orphaned notices, and its device once nothing else is live. */
async function revokeGrantTx(
  tx: Prisma.TransactionClient,
  id: string,
  at: Date,
  farewell: boolean
): Promise<OAuthGrant | null> {
  const res = await tx.oAuthGrant.updateMany({ where: { id }, data: { revokedAt: at } })
  if (res.count !== 1) return null
  // A revocation the app did not ask for tells its registrations to clear what they show (mobile-devices-qr-login.md §7.3).
  if (farewell) await queueFarewellsTx(tx, Prisma.sql`d."oauthGrantId" = ${id}`, at)
  // Devices that registered through this grant go with it (mobile-push.md §4.3); a member left with none keeps no notices.
  await tx.$executeRaw`
    WITH gone AS (DELETE FROM "push_device" WHERE "oauthGrantId" = ${id} RETURNING "orgId", "userId")
    DELETE FROM "push_notice" n USING (SELECT DISTINCT "orgId", "userId" FROM gone) g
    WHERE n."orgId" = g."orgId" AND n."userId" = g."userId"
      AND NOT EXISTS (
        SELECT 1 FROM "push_device" d
        WHERE d."orgId" = g."orgId" AND d."userId" = g."userId" AND d."oauthGrantId" IS DISTINCT FROM ${id}
      )`
  const row = await tx.oAuthGrant.findUnique({ where: { id } })
  // The device row goes with its last live grant, on every revocation path (mobile-devices-qr-login.md §5.4).
  if (row?.deviceId) {
    const live = await tx.oAuthGrant.count({ where: { deviceId: row.deviceId, ...liveGrant(at) } })
    if (live === 0) await tx.appDevice.deleteMany({ where: { id: row.deviceId } })
  }
  return row
}

export class PgOAuthRepo implements OAuthRepo {
  constructor(private readonly db: PrismaLike) {}

  async createClient(input: CreateOAuthClientInput): Promise<OAuthClientRecord> {
    const row = await this.db.oAuthClient.create({
      data: {
        clientId: input.clientId,
        clientName: input.clientName ?? null,
        redirectUris: input.redirectUris,
        grantTypes: input.grantTypes,
        expiresAt: input.expiresAt
      }
    })
    return toClient(row)
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    const row = await this.db.oAuthClient.findUnique({ where: { clientId } })
    return row ? toClient(row) : null
  }

  async createCode(input: CreateOAuthCodeInput): Promise<void> {
    await this.db.oAuthCode.create({
      data: {
        codeHash: input.codeHash,
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        userId: input.userId,
        orgId: input.orgId,
        scopes: input.scopes,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: input.codeChallengeMethod,
        resource: input.resource ?? null,
        expiresAt: input.expiresAt,
        device: input.device ?? false,
        signInSubject: input.signInSubject ?? null,
        signInSsoConnector: input.signInSsoConnector ?? null
      }
    })
  }

  async getCode(codeHash: string): Promise<OAuthCodeRecord | null> {
    const row = await this.db.oAuthCode.findUnique({ where: { codeHash } })
    return row ? toCode(row) : null
  }

  async consumeCode(codeHash: string, now: Date): Promise<OAuthCodeRecord | null> {
    // Single-use, atomic: only the caller whose UPDATE flips consumedAt (guarded on
    // still-null + unexpired) wins; a replay/concurrent exchange updates 0 rows.
    const res = await this.db.oAuthCode.updateMany({
      where: { codeHash, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now }
    })
    if (res.count !== 1) return null
    const row = await this.db.oAuthCode.findUnique({ where: { codeHash } })
    return row ? toCode(row) : null
  }

  async createGrant(input: CreateOAuthGrantInput): Promise<OAuthGrantRecord> {
    const row = await this.db.oAuthGrant.create({
      data: {
        userId: input.userId,
        orgId: input.orgId,
        clientId: input.clientId,
        scopes: input.scopes,
        resource: input.resource ?? null,
        rtHash: input.rtHash,
        rtExpiresAt: input.rtExpiresAt
      }
    })
    return toGrant(row)
  }

  async findGrantByRefreshHash(rtHash: string): Promise<OAuthGrantRecord | null> {
    const row = await this.db.oAuthGrant.findFirst({
      where: { OR: [{ rtHash }, { prevRtHash: rtHash }], revokedAt: null }
    })
    return row ? toGrant(row) : null
  }

  async rotateGrant(
    id: string,
    expectedCurrentRtHash: string | null,
    next: { rtHash: string; prevRtHash: string | null; rtExpiresAt: Date; lastUsedAt: Date }
  ): Promise<OAuthGrantRecord | null> {
    const res = await this.db.oAuthGrant.updateMany({
      where: { id, rtHash: expectedCurrentRtHash, revokedAt: null },
      data: {
        rtHash: next.rtHash,
        prevRtHash: next.prevRtHash,
        rtExpiresAt: next.rtExpiresAt,
        lastUsedAt: next.lastUsedAt
      }
    })
    if (res.count !== 1) return null
    const row = await this.db.oAuthGrant.findUnique({ where: { id } })
    return row ? toGrant(row) : null
  }

  async getGrant(id: string): Promise<OAuthGrantRecord | null> {
    const row = await this.db.oAuthGrant.findUnique({ where: { id } })
    return row ? toGrant(row) : null
  }

  async listGrantsForUser(userId: string): Promise<OAuthGrantRecord[]> {
    const rows = await this.db.oAuthGrant.findMany({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' }
    })
    return rows.map(toGrant)
  }

  async revokeGrant(id: string, at: Date, opts: { farewell?: boolean } = {}): Promise<OAuthGrantRecord | null> {
    const row = await withAmbientTx(this.db, (tx) => revokeGrantTx(tx, id, at, opts.farewell ?? false))
    return row ? toGrant(row) : null
  }

  async createDeviceGrant(
    input: CreateDeviceGrantInput
  ): Promise<{ grant: OAuthGrantRecord; device: AppDeviceRecord; replacedGrantIds: string[]; created: boolean }> {
    const d = input.device
    const reported = {
      platform: d.platform,
      model: d.model ?? null,
      osVersion: d.osVersion ?? null,
      appId: d.appId ?? null,
      appVersion: d.appVersion ?? null,
      lastSeenAt: input.now
    }
    return withAmbientTx(this.db, async (tx) => {
      // A device is one client's install, so another client presenting the same installation id never joins it (§5.2).
      const key = { userId: input.userId, clientId: input.clientId, installationId: d.installationId }
      const existed = await tx.appDevice.findUnique({
        where: { userId_clientId_installationId: key },
        select: { id: true }
      })
      const device = await tx.appDevice.upsert({
        where: { userId_clientId_installationId: key },
        create: {
          userId: input.userId,
          clientId: input.clientId,
          installationId: d.installationId,
          name: d.name,
          signInMethod: input.method === 'qr' ? 'qr' : 'browser',
          ...reported
        },
        update: reported
      })
      // One grant per device per organization: a new sign-in replaces the old one (§5.3).
      const replaced = await tx.oAuthGrant.findMany({
        where: { deviceId: device.id, orgId: input.orgId, revokedAt: null },
        select: { id: true }
      })
      for (const old of replaced) {
        await tx.oAuthGrant.updateMany({ where: { id: old.id }, data: { revokedAt: input.now } })
        await tx.apiKey.updateMany({
          where: { oauthGrantId: old.id, revokedAt: null },
          data: { revokedAt: input.now, revokedReason: 'oauth grant replaced' }
        })
        await tx.pushDevice.deleteMany({ where: { oauthGrantId: old.id } })
      }
      const grant = await tx.oAuthGrant.create({
        data: {
          userId: input.userId,
          orgId: input.orgId,
          clientId: input.clientId,
          scopes: input.scopes,
          resource: input.resource ?? null,
          rtHash: input.rtHash,
          rtExpiresAt: input.rtExpiresAt,
          deviceId: device.id,
          method: input.method,
          canSwitch: input.canSwitch,
          signInSubject: input.signInSubject,
          signInSsoConnector: input.signInSsoConnector
        }
      })
      return {
        grant: toGrant(grant),
        device: toDevice(device),
        replacedGrantIds: replaced.map((g) => g.id),
        created: existed === null
      }
    })
  }

  async grantIdForAccessHash(hash: string): Promise<string | null> {
    const row = await this.db.apiKey.findUnique({
      where: { hash },
      select: { principalType: true, oauthGrantId: true }
    })
    return row?.principalType === 'oauth' ? row.oauthGrantId : null
  }

  async grantIdForApiKey(apiKeyId: string): Promise<string | null> {
    const row = await this.db.apiKey.findUnique({
      where: { id: apiKeyId },
      select: { principalType: true, oauthGrantId: true }
    })
    return row?.principalType === 'oauth' ? row.oauthGrantId : null
  }

  async getDevice(id: string): Promise<AppDeviceRecord | null> {
    const row = await this.db.appDevice.findUnique({ where: { id } })
    return row ? toDevice(row) : null
  }

  async listDevicesForUser(userId: string, now: Date): Promise<AppDeviceListing[]> {
    const devices = await this.db.appDevice.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { grants: { where: liveGrant(now), orderBy: { createdAt: 'asc' } } }
    })
    const orgIds = [...new Set(devices.flatMap((d) => d.grants.map((g) => g.orgId)))]
    if (orgIds.length === 0) return []
    // A grant in an organization the member has left reaches nothing, so it is not shown (§5.4).
    const memberships = await this.db.membership.findMany({
      where: { userId, orgId: { in: orgIds } },
      select: { orgId: true, org: { select: { name: true, slug: true } } }
    })
    const orgName = new Map(memberships.map((m) => [m.orgId, m.org.name || m.org.slug]))
    const grantIds = devices.flatMap((d) => d.grants.map((g) => g.id))
    const pushRows = await this.db.pushDevice.findMany({
      where: { userId, OR: [{ appDeviceId: { in: devices.map((d) => d.id) } }, { oauthGrantId: { in: grantIds } }] },
      select: { orgId: true, appDeviceId: true, oauthGrantId: true }
    })
    const out: AppDeviceListing[] = []
    for (const d of devices) {
      const grants = d.grants
        .filter((g) => orgName.has(g.orgId))
        .map((g) => ({
          grantId: g.id,
          orgId: g.orgId,
          orgName: orgName.get(g.orgId) ?? null,
          scopes: g.scopes,
          method: (g.method ?? 'browser') as DeviceGrantMethod,
          signedInAt: g.createdAt,
          lastUsedAt: g.lastUsedAt,
          push: pushRows.some((p) => p.orgId === g.orgId && (p.appDeviceId === d.id || p.oauthGrantId === g.id))
        }))
      if (grants.length > 0) out.push({ ...toDevice(d), grants })
    }
    return out
  }

  async liveDeviceGrants(deviceId: string, now: Date): Promise<OAuthGrantRecord[]> {
    const rows = await this.db.oAuthGrant.findMany({
      where: { deviceId, ...liveGrant(now) },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toGrant)
  }

  async updateDevice(
    id: string,
    patch: { name?: string; appVersion?: string | null; osVersion?: string | null; seenAt?: Date }
  ): Promise<AppDeviceRecord | null> {
    const data: Prisma.AppDeviceUpdateManyMutationInput = {}
    if (patch.name !== undefined) data.name = patch.name
    if (patch.appVersion !== undefined) data.appVersion = patch.appVersion
    if (patch.osVersion !== undefined) data.osVersion = patch.osVersion
    if (patch.seenAt !== undefined) data.lastSeenAt = patch.seenAt
    const res = await this.db.appDevice.updateMany({ where: { id }, data })
    if (res.count !== 1) return null
    return this.getDevice(id)
  }

  async createDeviceLink(input: {
    codeHash: string
    userId: string
    orgId: string
    scopes: string[]
    sameDevice?: boolean
    expiresAt: Date
    now: Date
  }): Promise<DeviceLinkRecord> {
    const row = await this.db.deviceLink.create({
      data: {
        codeHash: input.codeHash,
        userId: input.userId,
        orgId: input.orgId,
        scopes: input.scopes,
        status: 'waiting',
        sameDevice: input.sameDevice ?? false,
        createdAt: input.now,
        expiresAt: input.expiresAt,
        heartbeatAt: input.now
      }
    })
    return toLink(row)
  }

  async getDeviceLink(id: string): Promise<DeviceLinkRecord | null> {
    const row = await this.db.deviceLink.findUnique({ where: { id } })
    return row ? toLink(row) : null
  }

  async getDeviceLinkByCode(codeHash: string): Promise<DeviceLinkRecord | null> {
    const row = await this.db.deviceLink.findUnique({ where: { codeHash } })
    return row ? toLink(row) : null
  }

  async countDeviceLinks(userId: string, since: Date, now: Date): Promise<{ created: number; open: number }> {
    const rows = await this.db.deviceLink.findMany({
      where: { userId, createdAt: { gt: since } },
      select: { status: true, expiresAt: true, createdAt: true }
    })
    const open = rows.filter((r) => ['waiting', 'claimed', 'approved'].includes(r.status) && r.expiresAt > now)
    return { created: rows.length, open: open.length }
  }

  async transitionDeviceLink(id: string, guard: DeviceLinkGuard, patch: DeviceLinkPatch): Promise<boolean> {
    const where: Prisma.DeviceLinkWhereInput = { id, status: { in: guard.from } }
    if (guard.userId !== undefined) where.userId = guard.userId
    if (guard.alive) {
      where.expiresAt = { gt: guard.alive.now }
      where.createdAt = { gt: guard.alive.createdAfter }
      if (guard.alive.heartbeatAfter) where.heartbeatAt = { gt: guard.alive.heartbeatAfter }
    }
    const { device, ...rest } = patch
    const data: Prisma.DeviceLinkUpdateManyMutationInput = { ...rest }
    if (device !== undefined) data.device = device as unknown as Prisma.InputJsonValue
    const res = await this.db.deviceLink.updateMany({ where, data })
    return res.count === 1
  }

  async reapDeviceLinks(before: Date): Promise<number> {
    const res = await this.db.deviceLink.deleteMany({ where: { createdAt: { lt: before } } })
    return res.count
  }

  async reapExpired(before: Date): Promise<{ codes: number; clients: number; devices: number }> {
    // A code is consumed only while unexpired, so the consumed clause merely reaps it up to one code TTL sooner.
    const codes = await this.db.oAuthCode.deleteMany({
      where: { OR: [{ expiresAt: { lt: before } }, { consumedAt: { lt: before } }] }
    })
    // No foreign key reaches a client: grants and codes hold `clientId` as text, and refresh never reads the client.
    const clients = await this.db.oAuthClient.deleteMany({ where: { expiresAt: { lt: before } } })
    // Revocation already deletes a device with its last grant, so what is left here expired unused (§5.4).
    const devices = await withAmbientTx(this.db, async (tx) => {
      const dead = await tx.appDevice.findMany({
        where: { createdAt: { lt: before }, grants: { none: liveGrant(before) } },
        select: { id: true, userId: true, grants: { select: { orgId: true }, distinct: ['orgId'] } }
      })
      if (dead.length === 0) return 0
      await tx.auditEvent.createMany({
        data: dead.flatMap((d) =>
          d.grants.map((g) => ({
            kind: 'device_sign_out' as const,
            orgId: g.orgId,
            actorUserId: d.userId,
            details: { deviceId: d.id, by: 'expired' }
          }))
        )
      })
      const res = await tx.appDevice.deleteMany({ where: { id: { in: dead.map((d) => d.id) } } })
      return res.count
    })
    return { codes: codes.count, clients: clients.count, devices }
  }
}
