/**
 * PgBotRepo + PgBotSecretStore + PgIntegrationRepo (design §3.15).
 *
 * A bot is the durable identity (name + token material); an integration is the
 * install binding it to one agent. `PgBotRepo`/`PgIntegrationRepo` are
 * metadata-only — they NEVER select the token columns, so no read path above
 * them can leak a token. `PgBotSecretStore` is the ONLY path to `bot_secret`;
 * every value passes through the configured SecretCipher. `none` stores
 * plaintext; an encrypting provider stores ciphertext without changing
 * routes/protocol/daemon.
 */
import {
  ChannelDecisionBinding,
  decisionChainIds,
  decisionRoutingAgentIds,
  DecisionBundleDefinition,
  gateUsageRules,
  mergePlaceExternalReason,
  PlaceExternalReason,
  placeExternalReasonSticky,
  SharedBotDecisionRouting,
  type Platform,
  type FeishuRegion
} from '@agentconnect.md/protocol'
import {
  Prisma,
  type Bot,
  type Decision,
  type Integration,
  type IntegrationChannel,
  type User
} from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { lockDecisionChain } from '../decision-binding-fence.js'
import { recomputeCredentialMarks } from './bot-credential-mark.js'
import { BotExternalIdentityTaken, BotMissing, BotStillShared } from '../errors.js'
import type {
  BotIdentityChange,
  BotIdentitySnapshot,
  BotRepo,
  BotCredentialCheck,
  BotIdentityProjector,
  BotRecord,
  BotRevocationRecord,
  BotUpdate,
  CreateBotInput,
  BotSecretStore,
  BotSecretMaterial,
  BotAppCredential,
  BotArchiveCredential,
  IntegrationRepo,
  IntegrationRecord,
  ChannelAgentRecord,
  ChannelPlacementRecord,
  CreateIntegrationInput,
  IntegrationStatus,
  IntegrationChannelRepo,
  IntegrationChannelRecord,
  ChannelBotSenderRecord,
  IntegrationChannelNameRecord,
  ConversationCoordinate,
  ReportedChannel,
  ChannelTrigger,
  SeedTrigger,
  NewConversationMode,
  ChannelActivation,
  DecisionChannelUsage,
  ConversationKind,
  ViewCtx,
  ChannelSessionMode
} from '../ports.js'
import { visibilityWhere } from '../../authorization/policy.js'
import { toDbPlatform } from '../platform.js'
import type { SecretCipher } from '../../secrets/cipher.js'
import { orgScope } from '../../secrets/scope.js'
import { AgentId, BotId, DaemonId, IntegrationId, OrgId } from '../../domain/ids.js'
import { openConversationSessionMode, openConversationTrigger } from '../../domain/conversation-defaults.js'
import { BOT_SENDERS_PER_CHANNEL } from '../ports.js'

// The bot row plus its joined creator and current installs (for `agentIds` /
// `inUseByAgentId`). A shareable bot fans out to many active integrations, so we
// join the LIST (ordered) rather than the old 0-or-1 relation.
type BotJoined = Bot & {
  createdBy: User | null
  integrations: { agentId: string; status: string }[]
}
const botInclude = {
  createdBy: true,
  integrations: { select: { agentId: true, status: true }, orderBy: { createdAt: 'asc' } }
} as const

/** The bag is `Json`, so a hand-edited row can hold anything. Read it the way any
 *  untrusted map is read: a non-string is absent, never coerced. */
function asText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toBotRecord(b: BotJoined): BotRecord {
  const active = b.integrations.filter((i) => i.status === 'active')
  const platformConfig = (b.platformConfig as Record<string, unknown> | null) ?? null
  const cfg = platformConfig ?? {}
  return {
    id: BotId(b.id),
    orgId: OrgId(b.orgId),
    platform: b.platform as Platform,
    name: b.name,
    prebuilt: b.prebuilt,
    slackAppId: b.slackAppId,
    teamId: b.teamId,
    externalAppId: b.externalAppId,
    externalTenantId: b.externalTenantId,
    platformConfig: platformConfig,
    workspaceId: b.workspaceId,
    workspaceName: b.workspaceName,
    botUserId: b.botUserId,
    revokedAt: b.revokedAt,
    revokedReason: (b.revokedReason as BotRevocationRecord['reason'] | null) ?? null,
    revokedEvidence: (b.revokedEvidence as BotRevocationRecord['evidence'] | null) ?? null,
    revokedCode: b.revokedCode,
    credentialRejectedAt: b.credentialRejectedAt,
    credentialRejectedCode: b.credentialRejectedCode,
    credentialRevision: b.credentialRevision,
    credentialInstalledAt: b.credentialInstalledAt,
    // The column cannot be NULL (Prisma scalar list), so empty encodes "never
    // observed". The RECORD restores the tri-state the readers contract on:
    // null = unknown grant, non-empty = the observed set.
    grantedScopes: b.grantedScopes.length > 0 ? b.grantedScopes : null,
    // Projected out of the generic bag, which is where every write puts them
    // (`CpPlatformProvider.projectBotIdentity`). The named fields stay on the
    // RECORD because that is a domain type with named platform metadata, not a
    // column list — the bag is a storage decision, so it stops at this seam.
    discordAppId: asText(cfg.discordAppId),
    feishuAppId: asText(cfg.feishuAppId),
    feishuRegion: (asText(cfg.feishuRegion) as FeishuRegion | null) ?? null,
    shareable: b.shareable,
    transport: b.transport as BotRecord['transport'],
    createdBy: b.createdBy
      ? { userId: b.createdBy.id, displayName: b.createdBy.displayName, email: b.createdBy.email }
      : null,
    lastUsedAt: b.lastUsedAt,
    lastAgentName: b.lastAgentName,
    agentIds: active.map((i) => AgentId(i.agentId)),
    // A shareable bot lifts the 1-install cap, so it is never reuse-blocked; a
    // non-shareable bot (socket, or http single-agent) keeps the 1-install cap.
    inUseByAgentId: !b.shareable && active[0] ? AgentId(active[0].agentId) : null,
    createdAt: b.createdAt
  }
}

export class PgBotRepo implements BotRepo {
  /**
   * @param projectIdentity The per-platform D6 identity projection
   *   ({@link BotIdentityProjector}). The composition root wires it from the
   *   platform registry; the four-arm `switch (input.platform)` it replaced was
   *   the last piece of per-platform knowledge in this file (audit F13).
   *
   *   Defaulted so the transaction-scoped instances that only bump or revoke a
   *   credential (`bot-credential.writer.ts`) need not carry it. A `create`
   *   through an unwired repo is a composition bug, not a row with a quietly
   *   absent identity, so it THROWS rather than writing the NULLs §11 reserves
   *   for legacy rows.
   */
  constructor(
    private readonly db: PrismaLike,
    private readonly projectIdentity: BotIdentityProjector = () => {
      throw new Error('PgBotRepo.create needs a bot-identity projector (wire it from the platform registry)')
    }
  ) {}

  async create(input: CreateBotInput): Promise<BotRecord> {
    // The D6 generic identity (§11) — the row's only demux identity, and what
    // the composite unique fences on. Written for every NEW row, whichever
    // platform and whichever install path produced it. Resolved BEFORE the write
    // so an unwired projector surfaces as itself rather than as something the
    // P2002 mapping below has to survive.
    const identity = this.projectIdentity(input)
    try {
      const b = await this.db.bot.create({
        data: {
          id: input.id,
          orgId: input.orgId,
          platform: toDbPlatform(input.platform),
          name: input.name,
          ...(input.prebuilt !== undefined ? { prebuilt: input.prebuilt } : {}),
          ...(input.slackAppId ? { slackAppId: input.slackAppId } : {}),
          ...(input.teamId ? { teamId: input.teamId } : {}),
          ...identity,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
          ...(input.botUserId ? { botUserId: input.botUserId } : {}),
          ...(input.shareable !== undefined ? { shareable: input.shareable } : {}),
          ...(input.transport !== undefined ? { transport: input.transport } : {}),
          // Only a non-empty observed set is worth writing: empty is the
          // column's "never observed" encoding, which the default already says.
          ...(input.grantedScopes && input.grantedScopes.length > 0 ? { grantedScopes: input.grantedScopes } : {}),
          // Generation 1 (the column default) lands NOW — so a lifecycle event that
          // predates this credential is fenced out even on a bot's first install.
          // Legacy rows keep a null stamp and fall back to the revision arm alone.
          credentialInstalledAt: new Date(),
          ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {})
        },
        include: botInclude
      })
      return toBotRecord(b)
    } catch (err) {
      // The composite unique fired: a bot with this external app identity already
      // exists on this platform. Typed so routes can 409 instead of 500.
      if (
        (err as { code?: string }).code === 'P2002' &&
        String((err as { meta?: { target?: unknown } }).meta?.target ?? '').includes('externalAppId')
      ) {
        throw new BotExternalIdentityTaken(input.platform)
      }
      throw err
    }
  }

  async get(orgId: OrgId, id: BotId): Promise<BotRecord | null> {
    // The org filter rides the unique lookup (extended where): a cross-org id
    // is indistinguishable from a missing row (org-scoped-data-layer.md §3).
    const b = await this.db.bot.findUnique({ where: { id, orgId }, include: botInclude })
    return b ? toBotRecord(b) : null
  }

  async getUnscoped(id: BotId): Promise<BotRecord | null> {
    const b = await this.db.bot.findUnique({ where: { id }, include: botInclude })
    return b ? toBotRecord(b) : null
  }

  async listForOrg(orgId: OrgId): Promise<BotRecord[]> {
    const rows = await this.db.bot.findMany({ where: { orgId }, include: botInclude, orderBy: { createdAt: 'asc' } })
    return rows.map(toBotRecord)
  }

  async setWorkspaceMetadata(
    orgId: OrgId,
    id: BotId,
    workspaceId: string,
    workspaceName: string | null
  ): Promise<void> {
    // Org fence rides the unique update (extended where): a cross-org id throws
    // the same P2025 as a missing row (org-scoped-data-layer.md §3), preserving
    // this method's existing missing-row behaviour rather than inventing a new one.
    await this.db.bot.update({
      where: { id, orgId },
      data: {
        workspaceId,
        ...(workspaceName ? { workspaceName } : {})
      }
    })
  }

  async renameFrom(orgId: OrgId, id: BotId, from: readonly string[], to: string): Promise<boolean> {
    return (
      (await this.db.bot.updateMany({ where: { id, orgId, name: { in: [...from] } }, data: { name: to } })).count > 0
    )
  }

  async setGrantedScopes(orgId: OrgId, id: BotId, scopes: readonly string[]): Promise<void> {
    // Advisory capability metadata: a cross-org (or vanished) id writes nothing
    // rather than throwing — no caller has a recovery beyond "keep going".
    await this.db.bot.updateMany({ where: { id, orgId }, data: { grantedScopes: [...scopes] } })
  }

  async listSlackMissingIdentity(): Promise<BotRecord[]> {
    const rows = await this.db.bot.findMany({
      where: {
        platform: 'slack',
        OR: [
          { transport: 'http', slackAppId: null },
          { workspaceId: null },
          { workspaceName: null },
          { botUserId: null }
        ]
      },
      include: botInclude,
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toBotRecord)
  }

  async setSlackAppIdIfMissing(id: BotId, slackAppId: string): Promise<boolean> {
    // Both in one statement, so the demux identity and the console's deep-link id
    // can never disagree. The tenant half stays NULL: this backfills a socket bot
    // that never captured a workspace, and NULL is what keeps such rows distinct
    // under the composite unique.
    const result = await this.db.bot.updateMany({
      where: { id, slackAppId: null },
      data: { slackAppId, externalAppId: slackAppId }
    })
    return result.count === 1
  }

  async setBotUserIdIfMissing(id: BotId, botUserId: string): Promise<boolean> {
    const result = await this.db.bot.updateMany({
      where: { id, botUserId: null },
      data: { botUserId }
    })
    return result.count === 1
  }

  async mergeBotIdentity(
    orgId: OrgId,
    id: BotId,
    merge: (current: BotIdentitySnapshot) => BotIdentityChange
  ): Promise<boolean> {
    return withAmbientTx(this.db, async (tx) => {
      const locked = await tx.$queryRaw<
        { platform: string; platformConfig: unknown; externalTenantId: string | null }[]
      >`SELECT platform, "platformConfig", "externalTenantId" FROM bot WHERE id = ${id} AND "orgId" = ${orgId} FOR UPDATE`
      if (locked.length === 0) throw new BotMissing(id)
      const row = locked[0]!
      const bag = (row.platformConfig as Record<string, unknown> | null) ?? {}
      const change = merge({ platformConfig: bag, externalTenantId: row.externalTenantId })
      const entries = change.platformConfig ?? {}
      const rekey = change.externalTenantId !== undefined && change.externalTenantId !== row.externalTenantId
      if (Object.keys(entries).length === 0 && !rekey) return false
      try {
        await tx.bot.update({
          where: { id, orgId },
          data: {
            ...(Object.keys(entries).length > 0
              ? { platformConfig: { ...bag, ...entries } as Prisma.InputJsonObject }
              : {}),
            ...(rekey ? { externalTenantId: change.externalTenantId } : {})
          }
        })
      } catch (err) {
        // The composite unique fired: another row already holds the new tenant key.
        if ((err as { code?: string }).code === 'P2002') throw new BotExternalIdentityTaken(row.platform)
        throw err
      }
      return true
    })
  }

  async setPlatformConfigEntry(
    orgId: OrgId,
    id: BotId,
    key: string,
    value: Record<string, unknown> | null
  ): Promise<void> {
    await withAmbientTx(this.db, async (tx) => {
      const locked = await tx.$queryRaw<
        { platformConfig: unknown }[]
      >`SELECT "platformConfig" FROM bot WHERE id = ${id} AND "orgId" = ${orgId} FOR UPDATE`
      if (locked.length === 0) throw new BotMissing(id)
      const bag = { ...((locked[0]!.platformConfig as Record<string, unknown> | null) ?? {}) }
      if (value === null) delete bag[key]
      else bag[key] = value
      await tx.bot.update({ where: { id, orgId }, data: { platformConfig: bag as Prisma.InputJsonObject } })
    })
  }

  async markFreed(orgId: OrgId, id: BotId, at: Date, lastAgentName: string | null): Promise<void> {
    // Org-fenced like `setWorkspaceMetadata`: cross-org and missing are the same P2025.
    await this.db.bot.update({ where: { id, orgId }, data: { lastUsedAt: at, lastAgentName } })
  }

  async update(orgId: OrgId, id: BotId, patch: BotUpdate): Promise<void> {
    // Serialized on the bot row with membership admission, so the capacity recount here is authoritative.
    await withAmbientTx(this.db, async (tx) => {
      // The org fence rides the row-lock read, so a foreign id is missing (404), never `BotStillShared`.
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM bot WHERE id = ${id} AND "orgId" = ${orgId} FOR UPDATE`
      if (locked.length === 0) throw new BotMissing(id)
      if (patch.shareable === false) {
        const active = await tx.integration.count({ where: { botId: id, status: 'active' } })
        if (active > 1) throw new BotStillShared(active)
      }
      await tx.bot.update({
        where: { id, orgId },
        data: patch.shareable !== undefined ? { shareable: patch.shareable } : {}
      })
    })
  }

  async listHttpActive(retainUnboundPlatforms: readonly string[] = []): Promise<BotRecord[]> {
    const rows = await this.db.bot.findMany({
      where: {
        transport: 'http',
        revokedAt: null,
        OR: [{ integrations: { some: { status: 'active' } } }, { platform: { in: [...retainUnboundPlatforms] } }]
      },
      include: botInclude,
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toBotRecord)
  }

  async listForPlatform(platform: Platform): Promise<BotRecord[]> {
    // Every row of the platform, install state included — a provider's re-stamp
    // must reach a bot whose installs are gone but whose secret row survives.
    const rows = await this.db.bot.findMany({
      where: { platform: toDbPlatform(platform) },
      include: botInclude,
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toBotRecord)
  }

  async workspaceClaimedElsewhere(
    orgId: OrgId,
    platform: string,
    appId: string,
    workspaceId: string
  ): Promise<boolean> {
    // Cross-org on purpose (the admission question IS cross-org), boolean on
    // purpose (no foreign row crosses the seam) — ingress-tenant-fence.md §5.
    //
    // The app id matches EITHER column. Every write that sets a Slack app id sets
    // the generic one in the same statement (`create` via the projector,
    // `setSlackAppIdIfMissing` explicitly), so `slackAppId` alone should be
    // unreachable — but nothing in the SCHEMA enforces that, and the cost of
    // being wrong here is one organization capturing another's workspace. A
    // second predicate is a cheap price for not resting a cross-org fence on an
    // invariant the database does not hold.
    const held = await this.db.bot.count({
      where: {
        platform: toDbPlatform(platform),
        workspaceId,
        NOT: { orgId },
        OR: [{ externalAppId: appId }, { slackAppId: appId }]
      }
    })
    return held > 0
  }

  async getByExternalIdentity(
    platform: string,
    externalAppId: string,
    externalTenantId: string
  ): Promise<BotRecord | null> {
    // Cross-org on purpose: an external app identity binds to exactly one org — a
    // workspace install of a distributed app is global — and a second org's claim
    // must find it wherever it lives in order to refuse.
    const b = await this.db.bot.findUnique({
      where: { platform_externalAppId_externalTenantId: { platform, externalAppId, externalTenantId } },
      include: botInclude
    })
    return b ? toBotRecord(b) : null
  }

  async bumpCredential(id: BotId, at: Date): Promise<number> {
    // One transaction: no reader sees a fresh credential still carrying the dead one's revocation, evidence, mark or observations.
    return withAmbientTx(this.db, async (tx) => {
      const row = await tx.bot.update({
        where: { id },
        data: {
          credentialRevision: { increment: 1 },
          credentialInstalledAt: at,
          revokedAt: null,
          revokedReason: null,
          revokedEvidence: null,
          revokedCode: null,
          credentialRejectedAt: null,
          credentialRejectedCode: null
        },
        select: { credentialRevision: true }
      })
      await tx.botCredentialObservation.deleteMany({ where: { botId: id } })
      return row.credentialRevision
    })
  }

  async revokeIfCurrent(
    id: BotId,
    at: Date,
    fence: { revision?: number; eventAt?: Date },
    record: BotRevocationRecord
  ): Promise<boolean> {
    // CAS in the WHERE clause, each arm skipped when absent (fail-open); a pre-fence NULL install time passes the time arm.
    const { count } = await this.db.bot.updateMany({
      where: {
        id,
        ...(fence.revision !== undefined ? { credentialRevision: fence.revision } : {}),
        ...(fence.eventAt
          ? { OR: [{ credentialInstalledAt: null }, { credentialInstalledAt: { lt: fence.eventAt } }] }
          : {})
      },
      data: { revokedAt: at, revokedReason: record.reason, revokedEvidence: record.evidence, revokedCode: record.code }
    })
    return count > 0
  }

  async recordCredentialCheck(id: BotId, relayId: string, check: BotCredentialCheck): Promise<boolean> {
    return withAmbientTx(this.db, async (tx) => {
      // Locks go relay → bot → observation, the sweeper's order too; a relay it already removed writes nothing.
      const relay = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM relay WHERE id = ${relayId}::uuid FOR KEY SHARE`
      if (relay.length === 0) return false
      // The bot row lock orders this against `bumpCredential` and other relays' checks, so the fence and the aggregate agree.
      const bot = await tx.$queryRaw<{ credentialRevision: number }[]>`
        SELECT "credentialRevision" FROM bot WHERE id = ${id} FOR UPDATE`
      if (bot[0]?.credentialRevision !== check.revision) return false
      const code = check.result === 'rejected' ? check.code : null
      // Only a strictly newer observation replaces this relay's row.
      const written = await tx.$executeRaw`
        INSERT INTO bot_credential_observation ("botId", "relayId", "credentialRevision", result, code, "observedAt")
        VALUES (${id}::uuid, ${relayId}::uuid, ${check.revision}::int, ${check.result}::text, ${code}::text,
          ${check.observedAt}::timestamptz)
        ON CONFLICT ("botId", "relayId") DO UPDATE SET "credentialRevision" = EXCLUDED."credentialRevision",
          result = EXCLUDED.result, code = EXCLUDED.code, "observedAt" = EXCLUDED."observedAt"
        WHERE bot_credential_observation."observedAt" < EXCLUDED."observedAt"
          OR bot_credential_observation."credentialRevision" <> EXCLUDED."credentialRevision"`
      if (written === 0) return false
      await recomputeCredentialMarks(tx, Prisma.sql`b.id = ${id}::uuid`)
      return true
    })
  }

  async delete(orgId: OrgId, id: BotId): Promise<void> {
    // Org-fenced delete: FK cascade drops bot_secret, Restrict blocks while
    // installed, and a cross-org id throws the same P2025 as an absent row.
    // Revoked memberships are dead rows no list ever shows; they leave with the bot.
    await withAmbientTx(this.db, async (tx) => {
      await tx.integration.deleteMany({ where: { botId: id, status: 'revoked', bot: { orgId } } })
      await tx.bot.delete({ where: { id, orgId } })
    })
  }
}

export class PgBotSecretStore implements BotSecretStore {
  constructor(
    private readonly db: PrismaLike,
    private readonly cipher: SecretCipher
  ) {}

  async put(orgId: OrgId, botId: BotId, material: BotSecretMaterial): Promise<void> {
    // `bot_secret` is keyed by botId alone, so the upsert below cannot carry the
    // org in its predicate — check the parent row once instead. A mismatch is a
    // caller bug: refuse rather than seal one org's material onto another's bot.
    if ((await this.db.bot.count({ where: { id: botId, orgId } })) === 0) {
      throw new Error('bot secret write outside its organization')
    }
    const scope = orgScope(orgId)
    const sealed = {
      botToken: await this.cipher.seal(material.botToken, scope),
      appToken: material.appToken === null ? null : await this.cipher.seal(material.appToken, scope),
      signingSecret: material.signingSecret === null ? null : await this.cipher.seal(material.signingSecret, scope),
      verificationToken:
        material.verificationToken == null ? null : await this.cipher.seal(material.verificationToken, scope),
      encryptKey: material.encryptKey == null ? null : await this.cipher.seal(material.encryptKey, scope)
    }
    await this.db.botSecret.upsert({
      where: { botId },
      create: { botId, ...sealed },
      update: sealed
    })
  }

  async get(orgId: OrgId, botId: BotId): Promise<BotSecretMaterial | null> {
    // Fences through the parent relation: a cross-org pair reads as "no row".
    const s = await this.db.botSecret.findFirst({ where: { botId, bot: { orgId } } })
    if (!s) return null
    const scope = orgScope(orgId)
    return {
      botToken: await this.cipher.open(s.botToken, scope),
      appToken: s.appToken === null ? null : await this.cipher.open(s.appToken, scope),
      signingSecret: s.signingSecret === null ? null : await this.cipher.open(s.signingSecret, scope),
      verificationToken: s.verificationToken === null ? null : await this.cipher.open(s.verificationToken, scope),
      encryptKey: s.encryptKey === null ? null : await this.cipher.open(s.encryptKey, scope),
      archive:
        s.archiveCredential === null ? null : readArchiveCredential(await this.cipher.open(s.archiveCredential, scope)),
      app: s.appCredential === null ? null : readAppCredential(await this.cipher.open(s.appCredential, scope))
    }
  }

  async setArchive(orgId: OrgId, botId: BotId, archive: BotArchiveCredential | null): Promise<boolean> {
    const sealed =
      archive === null
        ? null
        : await this.cipher.seal(
            JSON.stringify({ serverUrl: archive.serverUrl, token: archive.token }),
            orgScope(orgId)
          )
    const { count } = await this.db.botSecret.updateMany({
      where: { botId, bot: { orgId } },
      data: { archiveCredential: sealed }
    })
    return count === 1
  }

  async setApp(orgId: OrgId, botId: BotId, app: BotAppCredential | null): Promise<boolean> {
    const sealed =
      app === null
        ? null
        : await this.cipher.seal(JSON.stringify({ corpId: app.corpId, secret: app.secret }), orgScope(orgId))
    const { count } = await this.db.botSecret.updateMany({
      where: { botId, bot: { orgId } },
      data: { appCredential: sealed }
    })
    return count === 1
  }

  async delete(orgId: OrgId, botId: BotId): Promise<void> {
    // deleteMany → idempotent (the FK cascade may already have removed it).
    await this.db.botSecret.deleteMany({ where: { botId, bot: { orgId } } })
  }
}

/** The sealed pair as stored; anything else reads as no archive, so a damaged value never sends a token anywhere. */
function readArchiveCredential(raw: string): BotArchiveCredential | null {
  try {
    const value = JSON.parse(raw) as { serverUrl?: unknown; token?: unknown }
    return typeof value.serverUrl === 'string' && typeof value.token === 'string' && value.serverUrl && value.token
      ? { serverUrl: value.serverUrl, token: value.token }
      : null
  } catch {
    return null
  }
}

/** The sealed app pair as stored; anything else reads as no app. */
function readAppCredential(raw: string): BotAppCredential | null {
  try {
    const value = JSON.parse(raw) as { corpId?: unknown; secret?: unknown }
    return typeof value.corpId === 'string' && typeof value.secret === 'string' && value.corpId && value.secret
      ? { corpId: value.corpId, secret: value.secret }
      : null
  } catch {
    return null
  }
}

function toRecord(i: Integration): IntegrationRecord {
  return {
    ...(i.mattermostWebsocketRepliesOnly ? { mattermostWebsocketRepliesOnly: true } : {}),
    id: IntegrationId(i.id),
    orgId: OrgId(i.orgId),
    agentId: AgentId(i.agentId),
    botId: BotId(i.botId),
    platform: i.platform as Platform,
    name: i.name,
    status: i.status as IntegrationStatus,
    ...(i.feishuRegion ? { feishuRegion: i.feishuRegion as FeishuRegion } : {}),
    ...(i.createdByUserId ? { createdByUserId: i.createdByUserId } : {}),
    createdAt: i.createdAt
  }
}

export class PgIntegrationRepo implements IntegrationRepo {
  constructor(private readonly db: PrismaLike) {}

  async create(input: CreateIntegrationInput): Promise<IntegrationRecord> {
    return withAmbientTx(this.db, async (tx) => {
      const i = await tx.integration.create({
        data: {
          id: input.id,
          orgId: input.orgId,
          agentId: input.agentId,
          botId: input.botId,
          platform: toDbPlatform(input.platform),
          name: input.name,
          ...(input.feishuRegion ? { feishuRegion: input.feishuRegion } : {}),
          ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {})
        }
      })
      await seedExternalPlaces(tx, input.id, input.botId)
      return toRecord(i)
    })
  }

  async addBotMembership(
    input: CreateIntegrationInput
  ): Promise<
    | { outcome: 'added' | 'exists'; integration: IntegrationRecord }
    | { outcome: 'not_shareable' }
    | { outcome: 'revoked' }
  > {
    // Atomic bot-membership admission (the platform "Add to Slack" re-install
    // AND the generic reuse path): the bot row is LOCKED, so `shareable`,
    // `revokedAt`, and the active membership set read below are stable through
    // the insert — a concurrent sharing toggle (BotRepo.update takes the same
    // lock), a credential revoke (BotCredentialWriter.revoke opens with the
    // bot-row CAS), or a concurrent duplicate admission serializes here instead
    // of racing an earlier snapshot of the handler.
    return await withAmbientTx(this.db, async (tx) => {
      const locked = await tx.$queryRaw<
        { shareable: boolean; revokedAt: Date | null }[]
      >`SELECT shareable, "revokedAt" FROM bot WHERE id = ${input.botId} FOR UPDATE`
      // Bot vanished mid-flight (delete race) — nothing to admit onto; the
      // caller's refusal path is close enough for this exotic window.
      if (!locked[0]) return { outcome: 'not_shareable' as const }
      // A revoke that won the lock flipped every install AND stamped the bot:
      // admitting after it would mint a live membership on a dead credential
      // (the zero-active read below would otherwise wave it through).
      if (locked[0].revokedAt) return { outcome: 'revoked' as const }
      const active = await tx.integration.findMany({ where: { botId: input.botId, status: 'active' } })
      // Idempotent per (bot, agent): the loser of two concurrent same-agent
      // admissions lands here and reports the winner's row as success.
      const mine = active.find((i) => i.agentId === input.agentId)
      if (mine) return { outcome: 'exists' as const, integration: toRecord(mine) }
      if (active.length > 0 && !locked[0].shareable) return { outcome: 'not_shareable' as const }
      const created = await tx.integration.create({
        data: {
          id: input.id,
          orgId: input.orgId,
          agentId: input.agentId,
          botId: input.botId,
          platform: toDbPlatform(input.platform),
          name: input.name,
          ...(input.feishuRegion ? { feishuRegion: input.feishuRegion } : {}),
          ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {})
        }
      })
      await seedExternalPlaces(tx, input.id, input.botId)
      return { outcome: 'added' as const, integration: toRecord(created) }
    })
  }

  async setMattermostWebsocketRepliesOnly(orgId: OrgId, id: IntegrationId, enabled: boolean): Promise<boolean> {
    const { count } = await this.db.integration.updateMany({
      where: { orgId, id, platform: 'mattermost' },
      data: { mattermostWebsocketRepliesOnly: enabled }
    })
    return count === 1
  }

  async get(orgId: OrgId, id: IntegrationId): Promise<IntegrationRecord | null> {
    // The org filter rides the unique lookup (extended where): a cross-org id
    // is indistinguishable from a missing row (org-scoped-data-layer.md §3).
    const i = await this.db.integration.findUnique({ where: { id, orgId } })
    return i ? toRecord(i) : null
  }

  async getUnscoped(id: IntegrationId): Promise<IntegrationRecord | null> {
    const i = await this.db.integration.findUnique({ where: { id } })
    return i ? toRecord(i) : null
  }

  async listForOrg(orgId: OrgId, viewer?: ViewCtx): Promise<IntegrationRecord[]> {
    // Derived visibility: an integration inherits its parent agent's visibility.
    // Every human principal filters through the `agent` relation; an undefined
    // internal viewer produces `agent: {}` and stays unfiltered.
    const rows = await this.db.integration.findMany({
      where: { orgId, agent: { ...visibilityWhere(viewer) } },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toRecord)
  }

  async listForAgent(agentId: AgentId): Promise<IntegrationRecord[]> {
    const rows = await this.db.integration.findMany({
      where: { agentId, status: 'active' },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toRecord)
  }

  // Active integrations whose owning agent is placed on this daemon — the join that
  // keeps `register/ok.integrations[]` daemon-scoped (never org-wide token broadcast).
  async activeForDaemon(daemonId: DaemonId): Promise<IntegrationRecord[]> {
    const rows = await this.db.integration.findMany({
      where: { status: 'active', agent: { daemonId } },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toRecord)
  }

  // The duty half of that roster: the ledger names the agents, not the placement.
  async activeForAgents(agentIds: readonly string[]): Promise<IntegrationRecord[]> {
    if (agentIds.length === 0) return []
    const rows = await this.db.integration.findMany({
      where: { status: 'active', agentId: { in: [...agentIds] } },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toRecord)
  }

  // Agent-collaboration directory: agents present in a channel, ACROSS all daemons
  // (the CP is the only authority for the full roster). Join the channel's active
  // integrations to their agents; dedupe by agent (an agent may reach a channel via
  // more than one integration). Metadata only — no tokens.
  async agentsInChannel(orgId: OrgId, platform: Platform, channelId: string): Promise<ChannelAgentRecord[]> {
    const rows = await this.db.integration.findMany({
      where: {
        orgId,
        platform: toDbPlatform(platform),
        status: 'active',
        channels: { some: { channelId } }
      },
      select: {
        agent: {
          select: {
            id: true,
            name: true,
            displayName: true,
            description: true,
            status: true,
            callPolicy: true,
            allowedCallerAgentIds: true,
            outboundPolicy: true,
            allowedTargetAgentIds: true
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    })
    const byId = new Map<string, ChannelAgentRecord>()
    for (const { agent: a } of rows) {
      if (!byId.has(a.id)) {
        byId.set(a.id, {
          agentId: AgentId(a.id),
          name: a.name,
          displayName: a.displayName,
          description: a.description,
          status: a.status as ChannelAgentRecord['status'],
          callPolicy: a.callPolicy as ChannelAgentRecord['callPolicy'],
          allowedCallerAgentIds: a.allowedCallerAgentIds,
          outboundPolicy: a.outboundPolicy as ChannelAgentRecord['outboundPolicy'],
          allowedTargetAgentIds: a.allowedTargetAgentIds
        })
      }
    }
    return [...byId.values()]
  }

  async channelPlacements(orgId: OrgId): Promise<ChannelPlacementRecord[]> {
    // Every active integration in the org, joined to its agent (placement + policy)
    // and the channels it reaches. One row per (integration, channel); the caller
    // groups by (platform, channel). Dedupe per (channel, agent) deterministically —
    // earliest active integration wins the DEFINITE integrationId (§6.2, no fallback).
    const rows = await this.db.integration.findMany({
      where: { orgId, status: 'active' },
      select: {
        id: true,
        platform: true,
        // `botUserId` is the public member id a `<@…>` resolves to. Whether it is
        // shared is conversation-scoped and is derived from the complete placement set
        // in `buildCollabSnapshot`; the bot's `shareable` capacity flag is not identity.
        bot: { select: { slackAppId: true, externalAppId: true, botUserId: true, platformConfig: true, name: true } },
        agent: {
          select: {
            id: true,
            name: true,
            displayName: true,
            daemonId: true,
            callPolicy: true,
            allowedCallerAgentIds: true,
            outboundPolicy: true,
            allowedTargetAgentIds: true
          }
        },
        channels: { select: { channelId: true } }
      },
      orderBy: { createdAt: 'asc' }
    })
    const stripHandle = (value: unknown): string | null => {
      if (typeof value !== 'string') return null
      const clean = value.trim().replace(/^@+/, '').trim()
      return clean.length > 0 ? clean : null
    }
    // (platform, channelId, agentId) → the first (earliest) placement seen.
    const seen = new Map<string, ChannelPlacementRecord>()
    for (const i of rows) {
      const platform = i.platform as Platform
      const botAppId = platform === 'slack' ? i.bot.slackAppId : platform === 'mattermost' ? i.bot.externalAppId : null
      const botUserId = platform === 'slack' || platform === 'mattermost' ? i.bot.botUserId : null
      const botConfig = (i.bot.platformConfig as Record<string, unknown> | null) ?? null
      const botUsername =
        platform === 'mattermost' ? (stripHandle(botConfig?.botUsername) ?? stripHandle(i.bot.name)) : null
      for (const ch of i.channels) {
        const key = `${platform}\u0000${ch.channelId}\u0000${i.agent.id}`
        if (seen.has(key)) continue
        seen.set(key, {
          platform,
          channelId: ch.channelId,
          agentId: AgentId(i.agent.id),
          daemonId: i.agent.daemonId,
          integrationId: IntegrationId(i.id),
          ...(botAppId ? { botAppId } : {}),
          ...(botUserId ? { botUserId } : {}),
          ...(botUsername ? { botUsername } : {}),
          callPolicy: i.agent.callPolicy as ChannelPlacementRecord['callPolicy'],
          allowedCallerAgentIds: i.agent.allowedCallerAgentIds,
          outboundPolicy: i.agent.outboundPolicy as ChannelPlacementRecord['outboundPolicy'],
          allowedTargetAgentIds: i.agent.allowedTargetAgentIds,
          name: i.agent.name,
          ...(i.agent.displayName != null ? { displayName: i.agent.displayName } : {})
        })
      }
    }
    return [...seen.values()]
  }

  async listForBot(botId: BotId): Promise<IntegrationRecord[]> {
    const rows = await this.db.integration.findMany({
      where: { botId, status: 'active' },
      orderBy: { createdAt: 'asc' }
    })
    return rows.map(toRecord)
  }

  async markRevokedForBot(botId: BotId, credentialRevision: number): Promise<IntegrationId[]> {
    // Read-then-flip inside one statement pair: the ids are needed by the caller
    // (spec removal per daemon), and updateMany returns only a count.
    const rows = await this.db.integration.findMany({
      where: { botId, status: 'active' },
      select: { id: true }
    })
    if (rows.length === 0) return []
    await this.db.integration.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status: 'revoked', revokedCredentialRevision: credentialRevision }
    })
    return rows.map((r) => IntegrationId(r.id))
  }

  async restoreRevokedForBot(botId: BotId, credentialRevision: number): Promise<number> {
    const { count } = await this.db.integration.updateMany({
      where: { botId, status: 'revoked', revokedCredentialRevision: credentialRevision },
      data: { status: 'active', revokedCredentialRevision: null }
    })
    return count
  }

  async delete(orgId: OrgId, id: IntegrationId): Promise<void> {
    // Org-fenced delete: a cross-org id throws the same P2025 as an absent row.
    await this.db.integration.delete({ where: { id, orgId } })
  }

  async renameForBot(orgId: OrgId, botId: BotId, from: string, to: string): Promise<number> {
    return (await this.db.integration.updateMany({ where: { orgId, botId, name: from }, data: { name: to } })).count
  }
}

/** The detections a later report never lifts (assistant-mode.md §5.3). */
const STICKY_EXTERNAL_REASONS: string[] = PlaceExternalReason.options.filter(placeExternalReasonSticky)

// Mirror the integration rows' merged detection onto the bot, which outlives them: a detection upserts, a lifted share deletes.
async function rememberExternalPlaces(
  db: PrismaLike,
  integrationId: IntegrationId,
  channelIds: string[]
): Promise<void> {
  if (channelIds.length === 0) return
  await db.$executeRaw`
    INSERT INTO "bot_external_place" ("botId", "channelId", "reason", "name", "kind", "updatedAt")
    SELECT i."botId", ic."channelId", ic."externalReason", ic."name", ic."kind", NOW()
    FROM "integration_channel" ic JOIN "integration" i ON i."id" = ic."integrationId"
    WHERE ic."integrationId" = ${integrationId}::uuid AND ic."channelId" = ANY(${channelIds}::text[])
      AND ic."externalReason" IS NOT NULL
    ON CONFLICT ("botId", "channelId") DO UPDATE SET
      "reason" = CASE WHEN "bot_external_place"."reason" = ANY(${STICKY_EXTERNAL_REASONS}::text[])
                      THEN "bot_external_place"."reason" ELSE EXCLUDED."reason" END,
      "name" = COALESCE(EXCLUDED."name", "bot_external_place"."name"),
      "kind" = EXCLUDED."kind",
      "updatedAt" = NOW()
  `
  await db.$executeRaw`
    DELETE FROM "bot_external_place" p
    USING "integration_channel" ic, "integration" i
    WHERE i."id" = ic."integrationId" AND p."botId" = i."botId" AND p."channelId" = ic."channelId"
      AND ic."integrationId" = ${integrationId}::uuid AND ic."channelId" = ANY(${channelIds}::text[])
      AND ic."externalReason" IS NULL AND NOT (p."reason" = ANY(${STICKY_EXTERNAL_REASONS}::text[]))
  `
}

// A new integration starts every place its bot found external Off and undecided (§14.9), unless another install already holds the conversation.
async function seedExternalPlaces(db: PrismaLike, integrationId: IntegrationId, botId: BotId): Promise<void> {
  await db.$executeRaw`
    INSERT INTO "integration_channel"
      ("integrationId", "channelId", "name", "kind", "trigger", "externalReason", "firstSeenAt", "updatedAt")
    SELECT ${integrationId}::uuid, p."channelId", p."name", p."kind", 'off'::"ChannelTrigger", p."reason", NOW(), NOW()
    FROM "bot_external_place" p
    WHERE p."botId" = ${botId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM "integration_channel" ic JOIN "integration" i ON i."id" = ic."integrationId"
        WHERE i."botId" = p."botId" AND ic."channelId" = p."channelId" AND i."id" <> ${integrationId}::uuid
      )
    ON CONFLICT ("integrationId", "channelId") DO NOTHING
  `
}

// Every record read joins the bound gate Decision and the bot's router, so both ride each projection.
const CHANNEL_INCLUDE = {
  decision: true,
  integration: {
    select: {
      bot: {
        select: {
          transport: true,
          shareable: true,
          decisionRouting: { select: { decisionId: true, enabled: true, needsReview: true, rules: true, steps: true } }
        }
      }
    }
  }
} as const

type ChannelRouterJoin = {
  integration?: {
    bot: {
      transport: string
      shareable: boolean
      decisionRouting: {
        decisionId: string
        enabled: boolean
        needsReview: boolean
        rules: unknown
        steps: unknown
      } | null
    }
  }
}

// Fail closed: an unparseable binding or definition reads as null, which projection holds.
function bindingOf(value: unknown): ChannelDecisionBinding | null {
  const parsed = ChannelDecisionBinding.safeParse(value)
  return parsed.success ? parsed.data : null
}

// Fail closed: rules that no longer parse select nobody.
function routingTargetsOf(routing: { rules: unknown; steps: unknown }): string[] {
  const rules = SharedBotDecisionRouting.shape.rules.safeParse(routing.rules)
  const steps = SharedBotDecisionRouting.shape.steps.safeParse(routing.steps)
  return rules.success && steps.success ? decisionRoutingAgentIds({ rules: rules.data, steps: steps.data }) : []
}

function routingOf(
  c: ChannelRouterJoin,
  binding: ChannelDecisionBinding | null
): IntegrationChannelRecord['decisionRouting'] {
  const bot = c.integration?.bot
  if (!bot?.decisionRouting) return null
  const { decisionId, enabled, needsReview } = bot.decisionRouting
  return {
    decisionId,
    enabled,
    needsReview,
    botShared: bot.transport === 'http' && bot.shareable,
    targetAgentIds: binding?.type === 'shared_bot_routing' ? routingTargetsOf(bot.decisionRouting) : []
  }
}

function definitionOf(d: Decision | null | undefined): DecisionBundleDefinition | null {
  if (!d) return null
  const parsed = DecisionBundleDefinition.safeParse({
    id: d.id,
    orgId: d.orgId,
    name: d.name,
    providerId: d.providerId,
    model: d.model,
    question: d.question
  })
  return parsed.success ? parsed.data : null
}

function toChannelRecord(
  c: IntegrationChannel & { decision?: Decision | null } & ChannelRouterJoin
): IntegrationChannelRecord {
  const decisionBinding = c.decisionBinding === null ? null : bindingOf(c.decisionBinding)
  return {
    integrationId: IntegrationId(c.integrationId),
    channelId: c.channelId,
    name: c.name,
    spaceId: c.spaceId,
    space: c.space,
    icon: c.icon,
    color: c.color,
    key: c.key,
    url: c.url,
    isPrivate: c.isPrivate,
    isCodeSession: c.isCodeSession,
    kind: c.kind as ConversationKind,
    trigger: c.trigger as ChannelTrigger,
    sessionMode: c.sessionMode as ChannelSessionMode,
    blockedBotSenders: c.blockedBotSenders,
    decisionBinding,
    decisionNeedsReview: c.decisionNeedsReview,
    decisionDefinition: c.decisionBinding === null ? null : definitionOf(c.decision),
    decisionRouting: routingOf(c, decisionBinding),
    dmUserId: c.dmUserId,
    triggerChosen: c.triggerChosen,
    agentId: c.agentId ? AgentId(c.agentId) : null,
    externalReason: PlaceExternalReason.safeParse(c.externalReason).data ?? null
  }
}

async function channelRecords(
  db: PrismaLike,
  rows: Array<Parameters<typeof toChannelRecord>[0]>
): Promise<IntegrationChannelRecord[]> {
  const records = rows.map(toChannelRecord)
  const refs = rows.flatMap((row, index) => {
    const gate = records[index]!.decisionBinding
    return row.decision && gate?.type === 'gate' && gate.steps?.length
      ? [{ orgId: row.decision.orgId, id: { in: decisionChainIds(gate) } }]
      : []
  })
  if (!refs.length) return records
  const definitions = (await db.decision.findMany({ where: { OR: refs } })).flatMap((row) => {
    const definition = definitionOf(row)
    return definition ? [definition] : []
  })
  return records.map((record) => {
    const gate = record.decisionBinding
    return gate?.type === 'gate' && gate.steps?.length
      ? {
          ...record,
          decisionDefinitions: definitions.filter(
            (d) => d.orgId === record.decisionDefinition?.orgId && decisionChainIds(gate).includes(d.id)
          )
        }
      : record
  })
}

export class PgIntegrationChannelRepo implements IntegrationChannelRepo {
  constructor(private readonly db: PrismaLike) {}

  // Converge to a channel report (known rows keep their trigger, new ones take the seed); the channel→DM conversion is decided under the write's own lock, never off a prior read.
  async replaceSnapshot(
    integrationId: IntegrationId,
    channels: ReportedChannel[],
    opts?: {
      defaultTrigger?: SeedTrigger
      defaultTriggerByChannel?: ReadonlyMap<string, SeedTrigger>
      authoritative?: boolean
      removed?: string[]
      migrated?: readonly { from: string; to: string }[]
      autoKinds?: readonly ConversationKind[]
      newConversationMode?: NewConversationMode | null
    }
  ): Promise<{ externalChanged: boolean; migrated?: boolean; sessionModeChanged?: boolean; offSeeded?: boolean }> {
    // Read first only to decide whether the spec needs a push; the register snapshot backs up a missed one.
    const known = new Map(
      (
        await this.db.integrationChannel.findMany({
          where: { integrationId, channelId: { in: channels.map((c) => c.id) } },
          select: { channelId: true, externalReason: true, kind: true, sessionMode: true }
        })
      ).map((row) => [row.channelId, row])
    )
    // The spec carries only which places are external, so a reason turning sticky changes nothing there.
    const externalChanged = channels.some((c) => {
      const row = known.get(c.id)
      const stored = row ? (PlaceExternalReason.safeParse(row.externalReason).data ?? null) : null
      return (mergePlaceExternalReason(stored, c.externalReason) === null) !== (stored === null)
    })
    if (opts?.authoritative !== false) {
      await this.db.integrationChannel.deleteMany({
        where: { integrationId, kind: 'channel', channelId: { notIn: channels.map((c) => c.id) } }
      })
    }
    // A conversation named as removed is not re-created by the same report, so the
    // retraction wins over a stale entry the reporter also happened to list.
    const removed = new Set(opts?.removed ?? [])
    const authoritative = opts?.authoritative !== false
    // A new Auto row, or a room turning into a direct conversation with another mode, has to reach the daemon (auto-session-mode.md §3.2).
    const sessionModeChanged = channels.some((c) => {
      if (removed.has(c.id)) return false
      const row = known.get(c.id)
      const mode = openConversationSessionMode(c, opts?.autoKinds)
      if (!row) return mode === 'auto'
      const converts = (c.kind === 'im' || c.kind === 'mpim') && row.kind !== c.kind
      return converts && row.sessionMode !== mode
    })
    // A new row the agent's mode seeded Off is muted only once the daemon's spec lists it, so it has to reach the daemon too.
    const offSeeded =
      opts?.newConversationMode === 'off' &&
      channels.some(
        (c) =>
          !removed.has(c.id) &&
          !known.has(c.id) &&
          (opts.defaultTriggerByChannel?.get(c.id) ?? opts.defaultTrigger ?? openConversationTrigger(c, 'off')) ===
            'off'
      )
    for (const c of channels) {
      if (removed.has(c.id)) continue
      // Which columns a re-report is allowed to overwrite. An absent name/isPrivate is
      // authoritative-only (a partial report must not blank them); an absent space keeps
      // the known server (it resolves lazily at the edge); an absent kind must never
      // downgrade an established 'im' row.
      const setName = authoritative || c.name !== undefined
      const setPrivate = authoritative || c.isPrivate !== undefined
      // Direct conversations are observed rather than enumerated; an authoritative channel snapshot cannot delete either kind.
      const direct = c.kind === 'im' || c.kind === 'mpim'
      // A per-conversation seed (§14.8) outranks the install-wide default (restricted 'off'), which outranks the open one (§14.9); all seed a NEW row only.
      const createTrigger: SeedTrigger =
        opts?.defaultTriggerByChannel?.get(c.id) ??
        opts?.defaultTrigger ??
        openConversationTrigger(c, opts?.newConversationMode)
      const createMode = openConversationSessionMode(c, opts?.autoKinds)
      await this.db.$executeRaw`
        INSERT INTO "integration_channel"
          ("integrationId", "channelId", "name", "spaceId", "space", "icon", "color", "key", "url",
           "isPrivate", "isCodeSession", "kind", "trigger", "sessionMode", "dmUserId", "externalReason",
           "firstSeenAt", "updatedAt")
        VALUES (
          ${integrationId}::uuid, ${c.id}, ${c.name ?? null}, ${c.spaceId ?? null}, ${c.space ?? null},
          ${c.icon ?? null}, ${c.color ?? null}, ${c.key ?? null}, ${c.url ?? null},
          ${c.isPrivate ?? false}, ${c.isCodeSession ?? false}, ${c.kind ?? 'channel'}::"ConversationKind",
          ${createTrigger}::"ChannelTrigger", ${createMode}::"ChannelSessionMode", ${c.dmUserId ?? null},
          ${c.externalReason ?? null}, NOW(), NOW()
        )
        ON CONFLICT ("integrationId", "channelId") DO UPDATE SET
          -- Tri-state like the glyph, merged as mergePlaceExternalReason does: a sticky reason is never lifted or replaced.
          "externalReason" = CASE
            WHEN NOT ${c.externalReason !== undefined}::boolean THEN "integration_channel"."externalReason"
            WHEN "integration_channel"."externalReason" = ANY(${STICKY_EXTERNAL_REASONS}::text[])
              THEN "integration_channel"."externalReason"
            ELSE EXCLUDED."externalReason"
          END,
          "name" = CASE WHEN ${setName}::boolean THEN EXCLUDED."name" ELSE "integration_channel"."name" END,
          "spaceId" = CASE WHEN ${c.spaceId !== undefined}::boolean THEN EXCLUDED."spaceId"
                           ELSE "integration_channel"."spaceId" END,
          "space" = CASE WHEN ${c.space !== undefined}::boolean THEN EXCLUDED."space"
                         ELSE "integration_channel"."space" END,
          -- Learned once and never unlearned, like the space: a reporter that could not resolve
          -- the glyph must not blank a rendered row.
          "icon" = CASE WHEN ${c.icon !== undefined}::boolean THEN EXCLUDED."icon"
                        ELSE "integration_channel"."icon" END,
          "color" = CASE WHEN ${c.color !== undefined}::boolean THEN EXCLUDED."color"
                         ELSE "integration_channel"."color" END,
          "key" = CASE WHEN ${c.key !== undefined}::boolean THEN EXCLUDED."key"
                       ELSE "integration_channel"."key" END,
          "url" = CASE WHEN ${c.url !== undefined}::boolean THEN EXCLUDED."url"
                       ELSE "integration_channel"."url" END,
          "isPrivate" = CASE WHEN ${setPrivate}::boolean THEN EXCLUDED."isPrivate"
                             ELSE "integration_channel"."isPrivate" END,
          "isCodeSession" = CASE WHEN ${c.isCodeSession !== undefined}::boolean THEN EXCLUDED."isCodeSession"
                                 ELSE "integration_channel"."isCodeSession" END,
          -- Learned once and never unlearned: an omitting report (a channel snapshot, an
          -- older reporter) must not blank the member a DM row is with.
          "dmUserId" = CASE WHEN ${c.dmUserId !== undefined}::boolean THEN EXCLUDED."dmUserId"
                            ELSE "integration_channel"."dmUserId" END,
          -- A committed direct kind is never downgraded back to 'channel'. Slack
          -- classifies a group DM late, so a daemon that has lost its cache (a restart,
          -- a snapshot refresh) re-reports the conversation as a provisional 'channel'
          -- before conversations.info corrects it. Accepting that would flip the row
          -- twice and, through the fail-closed conversion below, silently reset an
          -- operator's enabled trigger to Off on every restart. The classification lives
          -- here, not in daemon memory.
          "kind" = CASE
            WHEN ${c.kind !== undefined}::boolean
              AND NOT (
                "integration_channel"."kind" IN ('im'::"ConversationKind", 'mpim'::"ConversationKind")
                AND EXCLUDED."kind" = 'channel'::"ConversationKind"
              )
              THEN EXCLUDED."kind"
            ELSE "integration_channel"."kind"
          END,
          -- Resolve a late channel→direct classification against the COMMITTED kind.
          -- The row receives this installation's direct-conversation default; a row
          -- already of the reported kind keeps whatever the operator set.
          "trigger" = CASE
            WHEN ${direct}::boolean AND "integration_channel"."kind" <> EXCLUDED."kind"
              THEN ${createTrigger}::"ChannelTrigger"
            ELSE "integration_channel"."trigger"
          END,
          -- The same conversion takes the direct kind's session mode, so a 1:1 DM never keeps a room's Auto.
          "sessionMode" = CASE
            WHEN ${direct}::boolean AND "integration_channel"."kind" <> EXCLUDED."kind"
              THEN ${createMode}::"ChannelSessionMode"
            ELSE "integration_channel"."sessionMode"
          END,
          -- The same conversion clears a By decision binding, or the trigger/binding CHECK fails.
          "decisionBinding" = CASE
            WHEN ${direct}::boolean AND "integration_channel"."kind" <> EXCLUDED."kind" THEN NULL
            ELSE "integration_channel"."decisionBinding"
          END,
          "decisionId" = CASE
            WHEN ${direct}::boolean AND "integration_channel"."kind" <> EXCLUDED."kind" THEN NULL
            ELSE "integration_channel"."decisionId"
          END,
          "decisionNeedsReview" = CASE
            WHEN ${direct}::boolean AND "integration_channel"."kind" <> EXCLUDED."kind" THEN false
            ELSE "integration_channel"."decisionNeedsReview"
          END,
          "updatedAt" = NOW()
      `
    }
    // After the upserts, so a target the report just seeded takes the source's settings.
    let migrated = false
    const moved: string[] = []
    for (const { from, to } of opts?.migrated ?? []) {
      if (from !== to && !removed.has(to) && (await this.migrateConversation(integrationId, from, to))) {
        migrated = true
        moved.push(to)
      }
    }
    const checked = channels.filter((c) => c.externalReason !== undefined && !removed.has(c.id)).map((c) => c.id)
    await rememberExternalPlaces(this.db, integrationId, [...checked, ...moved])
    // Retractions last: a conversation the reporter says it left is gone whatever
    // its kind, including a DM row that no authoritative snapshot could ever delete.
    if (removed.size > 0) {
      await this.db.integrationChannel.deleteMany({
        where: { integrationId, channelId: { in: [...removed] } }
      })
    }
    return {
      externalChanged,
      ...(migrated ? { migrated } : {}),
      ...(sessionModeChanged ? { sessionModeChanged } : {}),
      ...(offSeeded ? { offSeeded } : {})
    }
  }

  // Move one conversation's operator-owned settings to its new platform id and drop the old row; false when there was nothing to move.
  private async migrateConversation(integrationId: IntegrationId, from: string, to: string): Promise<boolean> {
    return withAmbientTx(this.db, async (tx) => {
      const old = await tx.integrationChannel.findUnique({
        where: { integrationId_channelId: { integrationId, channelId: from } }
      })
      if (!old) return false
      const target = await tx.integrationChannel.findUnique({
        where: { integrationId_channelId: { integrationId, channelId: to } }
      })
      const settings = {
        trigger: old.trigger,
        sessionMode: old.sessionMode,
        blockedBotSenders: old.blockedBotSenders,
        triggerChosen: old.triggerChosen,
        decisionBinding: old.decisionBinding === null ? Prisma.DbNull : (old.decisionBinding as Prisma.InputJsonValue),
        decisionId: old.decisionId,
        decisionNeedsReview: old.decisionNeedsReview
      }
      if (!target) {
        const { firstSeenAt: _seen, updatedAt: _updated, integrationId: _owner, channelId: _id, ...rest } = old
        await tx.integrationChannel.create({ data: { ...rest, ...settings, integrationId, channelId: to } })
      } else if (!target.triggerChosen) {
        // A choice an editor already made on the new id outranks the carried one.
        await tx.integrationChannel.update({
          where: { integrationId_channelId: { integrationId, channelId: to } },
          data: { ...settings, agentId: target.agentId ?? old.agentId, name: target.name ?? old.name }
        })
      }
      await tx.integrationChannel.deleteMany({ where: { integrationId, channelId: from } })
      return true
    })
  }

  async deleteChannel(integrationId: IntegrationId, channelId: string): Promise<boolean> {
    const { count } = await this.db.integrationChannel.deleteMany({ where: { integrationId, channelId } })
    return count > 0
  }

  async upsertConversation(
    integrationId: IntegrationId,
    conversation: ReportedChannel,
    opts?: {
      defaultTrigger?: SeedTrigger
      autoKinds?: readonly ConversationKind[]
      newConversationMode?: NewConversationMode | null
    }
  ): Promise<IntegrationChannelRecord> {
    const row = await this.db.integrationChannel.upsert({
      include: CHANNEL_INCLUDE,
      where: { integrationId_channelId: { integrationId, channelId: conversation.id } },
      create: {
        integrationId,
        channelId: conversation.id,
        name: conversation.name ?? null,
        spaceId: conversation.spaceId ?? null,
        space: conversation.space ?? null,
        icon: conversation.icon ?? null,
        color: conversation.color ?? null,
        key: conversation.key ?? null,
        url: conversation.url ?? null,
        isPrivate: conversation.isPrivate ?? false,
        isCodeSession: conversation.isCodeSession ?? false,
        kind: conversation.kind ?? 'channel',
        dmUserId: conversation.dmUserId ?? null,
        externalReason: conversation.externalReason ?? null,
        // Restricted installs supply Off; otherwise the same open default replaceSnapshot seeds (§14.9).
        trigger: opts?.defaultTrigger ?? openConversationTrigger(conversation, opts?.newConversationMode),
        sessionMode: openConversationSessionMode(conversation, opts?.autoKinds)
      },
      // Refresh only known metadata; trigger/agentId stay operator-owned.
      update: {
        ...(conversation.name ? { name: conversation.name } : {}),
        ...(conversation.spaceId ? { spaceId: conversation.spaceId } : {}),
        ...(conversation.space ? { space: conversation.space } : {}),
        // Absent leaves the stored glyph standing; an explicit `null` from a reporter that
        // enumerates the platform's own state clears it.
        ...(conversation.icon !== undefined ? { icon: conversation.icon } : {}),
        ...(conversation.color !== undefined ? { color: conversation.color } : {}),
        ...(conversation.key !== undefined ? { key: conversation.key } : {}),
        ...(conversation.url !== undefined ? { url: conversation.url } : {}),
        ...(conversation.isCodeSession !== undefined ? { isCodeSession: conversation.isCodeSession } : {}),
        ...(conversation.dmUserId ? { dmUserId: conversation.dmUserId } : {})
      }
    })
    if (conversation.externalReason !== undefined)
      await rememberExternalPlaces(this.db, integrationId, [conversation.id])
    return (await channelRecords(this.db, [row]))[0]!
  }

  async listForIntegration(integrationId: IntegrationId): Promise<IntegrationChannelRecord[]> {
    const rows = await this.db.integrationChannel.findMany({
      where: { integrationId },
      include: CHANNEL_INCLUDE,
      orderBy: [{ name: 'asc' }, { channelId: 'asc' }]
    })
    return channelRecords(this.db, rows)
  }

  async listForBot(botId: BotId): Promise<IntegrationChannelRecord[]> {
    // Channels across every active integration of the bot (shared-bot route source).
    const rows = await this.db.integrationChannel.findMany({
      where: { integration: { botId, status: 'active' } },
      include: CHANNEL_INCLUDE,
      orderBy: [{ name: 'asc' }, { channelId: 'asc' }]
    })
    return channelRecords(this.db, rows)
  }

  async setAgent(
    integrationId: IntegrationId,
    channelId: string,
    agentId: AgentId | null
  ): Promise<IntegrationChannelRecord | null> {
    const res = await this.db.integrationChannel.updateMany({
      where: { integrationId, channelId },
      data: { agentId }
    })
    if (res.count === 0) return null
    const row = await this.db.integrationChannel.findUnique({
      where: { integrationId_channelId: { integrationId, channelId } },
      include: CHANNEL_INCLUDE
    })
    return row ? (await channelRecords(this.db, [row]))[0]! : null
  }

  async upsertAgent(
    integrationId: IntegrationId,
    channelId: string,
    agentId: AgentId,
    opts?: { defaultTrigger?: SeedTrigger; kind?: ConversationKind }
  ): Promise<IntegrationChannelRecord> {
    const row = await this.db.integrationChannel.upsert({
      include: CHANNEL_INCLUDE,
      where: { integrationId_channelId: { integrationId, channelId } },
      create: {
        integrationId,
        channelId,
        agentId,
        ...(opts?.kind ? { kind: opts.kind } : {}),
        ...(opts?.defaultTrigger ? { trigger: opts.defaultTrigger } : {})
      },
      update: { agentId }
    })
    return (await channelRecords(this.db, [row]))[0]!
  }

  async setTrigger(
    integrationId: IntegrationId,
    channelId: string,
    activation: ChannelActivation,
    opts?: { chosen?: boolean }
  ): Promise<IntegrationChannelRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      const binding = activation.trigger === 'decision' ? activation.decisionBinding : null
      // Backstop for untyped callers; the DB CHECK enforces the same invariant.
      if (activation.trigger === 'decision' && !ChannelDecisionBinding.safeParse(binding).success)
        throw new Error('trigger decision requires a decisionBinding')
      const gate = binding?.type === 'gate' ? binding : null
      if (gate) {
        const integration = await tx.integration.findUnique({ where: { id: integrationId }, select: { orgId: true } })
        if (!integration) return null
        await lockDecisionChain(tx, integration.orgId, gate)
      }
      // updateMany → no throw on a missing row (the bot may have just left the channel).
      // `triggerChosen` is only ever set, never cleared: a decision does not expire, and
      // orchestration mirroring an owner's trigger must not unmark one either.
      const res = await tx.integrationChannel.updateMany({
        where: { integrationId, channelId },
        data: {
          trigger: activation.trigger,
          decisionBinding: binding ? (binding as Prisma.InputJsonValue) : Prisma.DbNull,
          decisionId: gate?.decisionId ?? null,
          // A router's review state lives on the bot record, never on the row (DB CHECK).
          decisionNeedsReview: gate && activation.trigger === 'decision' ? activation.decisionNeedsReview : false,
          ...(opts?.chosen ? { triggerChosen: true } : {})
        }
      })
      if (res.count === 0) return null
      const row = await tx.integrationChannel.findUnique({
        where: { integrationId_channelId: { integrationId, channelId } },
        include: CHANNEL_INCLUDE
      })
      return row ? (await channelRecords(tx, [row]))[0]! : null
    })
  }

  async openDefaulted(integrationId: IntegrationId, channelId: string, trigger: 'mention' | 'any'): Promise<boolean> {
    // One conditional write, so a person's Off landing beside it is never reopened.
    await this.db.integrationChannel.updateMany({
      where: { integrationId, channelId, trigger: 'off', triggerChosen: false },
      data: { trigger }
    })
    const row = await this.db.integrationChannel.findUnique({
      where: { integrationId_channelId: { integrationId, channelId } },
      select: { trigger: true }
    })
    return row !== null && row.trigger !== 'off'
  }

  async recordBotSender(botId: BotId, channelId: string, sender: ChannelBotSenderRecord): Promise<void> {
    const data = { name: sender.name, avatarUrl: sender.avatarUrl }
    await this.db.botChannelSender.upsert({
      where: { botId_channelId_senderId: { botId, channelId, senderId: sender.id } },
      create: { botId, channelId, senderId: sender.id, ...data },
      // An unnamed sighting keeps the name an earlier one gave.
      update: {
        ...(sender.name !== null ? { name: sender.name } : {}),
        ...(sender.avatarUrl !== null ? { avatarUrl: sender.avatarUrl } : {}),
        updatedAt: new Date()
      }
    })
    const stale = await this.db.botChannelSender.findMany({
      where: { botId, channelId },
      orderBy: { updatedAt: 'desc' },
      skip: BOT_SENDERS_PER_CHANNEL,
      select: { senderId: true }
    })
    if (stale.length > 0) {
      await this.db.botChannelSender.deleteMany({
        where: { botId, channelId, senderId: { in: stale.map((row) => row.senderId) } }
      })
    }
  }

  async listBotSenders(botId: BotId, channelId: string): Promise<ChannelBotSenderRecord[]> {
    const rows = await this.db.botChannelSender.findMany({
      where: { botId, channelId },
      orderBy: { updatedAt: 'desc' },
      take: BOT_SENDERS_PER_CHANNEL
    })
    return rows.map((row) => ({ id: row.senderId, name: row.name, avatarUrl: row.avatarUrl }))
  }

  async setBlockedBotSenders(
    integrationId: IntegrationId,
    channelId: string,
    senders: string[]
  ): Promise<IntegrationChannelRecord | null> {
    const res = await this.db.integrationChannel.updateMany({
      where: { integrationId, channelId },
      data: { blockedBotSenders: senders }
    })
    if (res.count === 0) return null
    const row = await this.db.integrationChannel.findUnique({
      where: { integrationId_channelId: { integrationId, channelId } },
      include: CHANNEL_INCLUDE
    })
    return row ? (await channelRecords(this.db, [row]))[0]! : null
  }

  async setSessionMode(
    integrationId: IntegrationId,
    channelId: string,
    sessionMode: ChannelSessionMode
  ): Promise<IntegrationChannelRecord | null> {
    // updateMany → no throw on a missing row, matching setTrigger above.
    const res = await this.db.integrationChannel.updateMany({
      where: { integrationId, channelId },
      data: { sessionMode }
    })
    if (res.count === 0) return null
    const row = await this.db.integrationChannel.findUnique({
      where: { integrationId_channelId: { integrationId, channelId } },
      include: CHANNEL_INCLUDE
    })
    return row ? (await channelRecords(this.db, [row]))[0]! : null
  }

  async namesForOrg(
    orgId: OrgId,
    conversations: readonly ConversationCoordinate[]
  ): Promise<IntegrationChannelNameRecord[]> {
    if (conversations.length === 0) return []
    const platforms = [...new Set(conversations.map((c) => c.platform))]
    const channelIds = [...new Set(conversations.map((c) => c.channelId))]
    // The org fence rides on the parent integration (§3.6); the platform narrows the
    // cross-product this coarse `IN` pair admits, and the caller keys on both anyway.
    const rows = await this.db.integrationChannel.findMany({
      where: {
        channelId: { in: channelIds },
        name: { not: null },
        integration: { orgId, platform: { in: platforms } }
      },
      select: { channelId: true, name: true, integration: { select: { platform: true } } },
      orderBy: [{ integrationId: 'asc' }, { channelId: 'asc' }]
    })
    const wanted = new Set(conversations.map((c) => `${c.platform}\u0000${c.channelId}`))
    const named = new Map<string, IntegrationChannelNameRecord>()
    for (const row of rows) {
      const key = `${row.integration.platform}\u0000${row.channelId}`
      // Shared-bot siblings repeat the conversation; the ordered first row wins so the
      // answer is stable across requests rather than whichever row the planner emits.
      if (!wanted.has(key) || named.has(key)) continue
      named.set(key, { platform: row.integration.platform, channelId: row.channelId, name: row.name! })
    }
    return [...named.values()]
  }

  async listDecisionUsages(orgId: OrgId, decisionIds?: readonly string[]): Promise<DecisionChannelUsage[]> {
    if (decisionIds?.length === 0) return []
    const rows = await this.db.integrationChannel.findMany({
      where: {
        decisionId: { not: null },
        integration: { orgId }
      },
      select: {
        decisionId: true,
        decisionBinding: true,
        integrationId: true,
        channelId: true,
        name: true,
        integration: { select: { agentId: true, botId: true } }
      },
      orderBy: [{ integrationId: 'asc' }, { channelId: 'asc' }]
    })
    return rows.flatMap((r) => {
      const gate = bindingOf(r.decisionBinding)
      return (gate?.type === 'gate' ? decisionChainIds(gate) : [r.decisionId!])
        .filter((id) => !decisionIds || decisionIds.includes(id))
        .map((id) => ({
          decisionId: id,
          rootDecisionId: gate?.type === 'gate' ? gate.decisionId : r.decisionId!,
          integrationId: IntegrationId(r.integrationId),
          agentId: AgentId(r.integration.agentId),
          botId: BotId(r.integration.botId),
          channelId: r.channelId,
          channelName: r.name,
          rules: gate?.type === 'gate' ? gateUsageRules(gate, id) : null
        }))
    })
  }
}
