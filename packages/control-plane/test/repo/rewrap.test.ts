/**
 * `rewrapAllSecrets` — the at-rest convergence sweep (secret-store-seams.md §6):
 * every secret value in every secret-bearing table is re-sealed through the
 * cipher (plaintext residue → sealed; JSONB header names untouched), the typed
 * stores still read the original plaintexts back, and a second run is a
 * harmless re-seal (idempotent by value).
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { rewrapAllSecrets } from '../../src/secrets/rewrap.js'
import {
  PgBotSecretStore,
  PgAgentSecretStore,
  PgProviderKeyStore,
  PgOrganizationEnvironmentSecretStore
} from '../../src/persistence/index.js'
import {
  PgExternalMemoryConnectionSecretStore,
  PgExternalMemoryGrantRepo
} from '../../src/persistence/repositories/memory-connection.repo.js'
import type { SecretCipher } from '../../src/secrets/cipher.js'
import { PgWeComOrgAppStore } from '../../src/persistence/repositories/wecom-app.repo.js'
import { seedAgent } from '../fixtures/seed.js'
import { AgentId, BotId, OrgId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

/** The port-contract sealing fake: seal prefixes, open strips or passes through. */
class PrefixCipher implements SecretCipher {
  seal(plaintext: string): Promise<string> {
    return Promise.resolve(`sealed:${plaintext}`)
  }
  open(stored: string): Promise<string> {
    return Promise.resolve(stored.startsWith('sealed:') ? stored.slice('sealed:'.length) : stored)
  }
}

const ARCHIVE_PLAIN = JSON.stringify({ serverUrl: 'https://archive.example.test', token: 'archive-token-plain' })
const AGENT = 'ab11ab11-1111-4111-8111-ab11ab11ab11'
const BOT = 'b071b071-2222-4222-8222-b071b071b071'
const MEM_CONNECTION = 'ec111e11-3333-4333-8333-ec111e11ec11'

async function seedAllSecretTables(): Promise<void> {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const linkedObjectId = '00000000-0000-4000-8000-000000000002'
  const clientId = '00000000-0000-4000-8000-000000000003'
  await prisma.azureDevOpsUserIdentity.create({
    data: {
      userId: DEFAULT_OWNER_ID,
      tenantId,
      linkedObjectId,
      clientId,
      objectId: '00000000-0000-4000-8000-000000000004',
      refreshToken: 'refresh-plain'
    }
  })
  await prisma.azureDevOpsUserIdentityState.create({
    data: {
      nonce: 'example-pending-state',
      userId: DEFAULT_OWNER_ID,
      orgId: DEFAULT_ORG_ID,
      tenantId,
      linkedObjectId,
      clientId,
      connectionId: '00000000-0000-4000-8000-000000000005',
      verifier: 'verifier-plain',
      expiresAt: new Date('2026-01-01T01:00:00Z')
    }
  })
  await prisma.deploymentConfig.create({
    data: {
      id: 1,
      schemaVersion: 1,
      values: {
        auth: { mode: 'none' },
        github: null,
        slack: null,
        logto: null,
        features: { presetAgentsEnabled: true }
      }
    }
  })
  await prisma.deploymentSecret.create({
    data: { deploymentConfigId: 1, key: 'github.clientSecret', value: 'deployment-plain', fingerprint: 'fp' }
  })

  await seedAgent(prisma, AGENT)
  await prisma.agentSecret.create({ data: { agentId: AGENT, key: 'API_KEY', value: 'sk-agent' } })

  await prisma.bot.create({ data: { id: BOT, orgId: DEFAULT_ORG_ID, platform: 'slack', name: 'sweep-bot' } })
  await prisma.botSecret.create({
    data: {
      botId: BOT,
      botToken: 'xoxb-plain',
      appToken: 'xapp-plain',
      signingSecret: null,
      archiveCredential: ARCHIVE_PLAIN
    }
  })

  const hook = await prisma.hookDef.create({
    data: { orgId: DEFAULT_ORG_ID, agentId: AGENT, kind: 'webhook', name: 'sweep-hook', sessionMode: 'perDelivery' }
  })
  await prisma.hookSecret.create({ data: { hookId: hook.id, hmacSecret: 'hmac-plain' } })

  const provider = await prisma.mcpProvider.create({
    data: { orgId: DEFAULT_ORG_ID, name: 'sweep-mcp', url: 'https://mcp.example.com' }
  })
  await prisma.mcpProviderSecret.create({
    data: { mcpProviderId: provider.id, headers: [{ name: 'authorization', value: 'Bearer up-plain' }] }
  })
  await prisma.mcpGrant.create({ data: { mcpProviderId: provider.id, key: 'grant-plain' } })

  await prisma.slackInstall.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      agentId: AGENT,
      appId: 'A123',
      clientId: 'c1',
      clientSecret: 'cs-plain',
      botToken: 'xoxb-pending-plain',
      signingSecret: null
    }
  })

  await prisma.slackWorkspaceInstall.create({
    data: {
      id: randomUUID(),
      appId: 'AEXAMPLE',
      teamId: 'TEXAMPLE',
      botUserId: 'UBOT',
      installerUserId: 'UINSTALLER',
      botToken: 'xoxb-unconnected-plain'
    }
  })

  // Short-lived install-flow state — the table this sweep did not reach until
  // per-org keys made an unswept value an unshreddable one.
  const feishuIntegration = await prisma.integration.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      agentId: AGENT,
      botId: BOT,
      platform: 'slack',
      name: 'sweep-feishu'
    }
  })
  await prisma.computerOrgSettings.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      egress: { mode: 'proxy', url: 'http://proxy.example.test:3128' },
      egressProxyPassword: 'proxy-password-plain'
    }
  })
  await prisma.feishuAppRegistration.create({
    data: {
      id: randomUUID(),
      targetKey: `${DEFAULT_ORG_ID}:${AGENT}`,
      orgId: DEFAULT_ORG_ID,
      agentId: AGENT,
      fallbackRegion: 'lark',
      transport: 'socket',
      authorizationUrl: 'https://open.example.test/authorize',
      providerDomain: 'open.example.test',
      deviceCode: 'device-plain',
      appSecret: 'feishu-app-secret-plain',
      intervalMs: 5000,
      nextPollAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2026-01-01T01:00:00Z'),
      botId: BOT,
      integrationId: feishuIntegration.id,
      createdByUserId: DEFAULT_OWNER_ID
    }
  })

  await prisma.msTeamsAgentBotRequest.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      agentId: AGENT,
      tenantId: '00000000-0000-4000-8000-0000000000e1',
      createdByUserId: DEFAULT_OWNER_ID,
      sponsorId: '00000000-0000-4000-8000-0000000000e2',
      identity: '00000000-0000-4000-8000-0000000000e3',
      catalogAppId: 'catalog-app',
      teamIds: ['team-1'],
      appPackage: 'fingerprint',
      botName: 'Microsoft Teams · Example',
      refreshToken: 'msteams-refresh-plain',
      status: 'pending',
      nextCheckAt: new Date('2026-01-01T00:00:00Z')
    }
  })

  await prisma.wechatPendingLogin.create({
    data: {
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      agentId: AGENT,
      createdByUserId: DEFAULT_OWNER_ID,
      qrcode: 'wechat-qrcode-plain',
      botToken: 'wechat-bot-token-plain',
      pollHost: 'https://ilinkai.example.test',
      status: 'authorized',
      expiresAt: new Date('2026-01-01T01:00:00Z')
    }
  })

  await prisma.slackUserConfig.create({
    data: {
      orgId: DEFAULT_ORG_ID,
      userId: DEFAULT_OWNER_ID,
      accessToken: 'xoxe.xoxp-plain',
      refreshToken: 'xoxe-plain',
      accessExpiresAt: new Date('2026-01-01T12:00:00Z')
    }
  })

  const installation = await prisma.memoryPluginInstallation.create({
    data: { orgId: DEFAULT_ORG_ID, pluginId: 'ai.example.memory', endpoint: 'https://plugin.example/mcp' }
  })
  await prisma.externalMemoryConnection.create({
    data: { id: MEM_CONNECTION, orgId: DEFAULT_ORG_ID, installationId: installation.id }
  })
  await prisma.externalMemoryConnectionSecret.create({
    data: { connectionId: MEM_CONNECTION, values: { apiKey: 'mem-plain', projectToken: 'mem-token-plain' } }
  })
  await prisma.externalMemoryGrant.create({ data: { connectionId: MEM_CONNECTION, key: 'memgrant-plain' } })

  await prisma.weComOrgApp.create({
    data: { orgId: DEFAULT_ORG_ID, corpId: 'corp-example', secret: 'wecom-app-plain' }
  })

  // Organization-owned secrets join the sweep like every other secret table
  // (organization-secrets-and-variables.md §5). The sibling `variable` kind holds
  // ordinary configuration inline and has no value row to re-seal.
  const entry = await prisma.organizationEnvironmentEntry.create({
    data: { orgId: DEFAULT_ORG_ID, key: 'ORG_API_KEY', kind: 'secret', audience: 'all' }
  })
  await prisma.organizationEnvironmentSecret.create({ data: { entryId: entry.id, value: 'org-secret-plain' } })
  await prisma.providerKey.create({
    data: { orgId: DEFAULT_ORG_ID, provider: 'typesafe', value: 'example-provider-key' }
  })
  await prisma.providerKeyHeader.create({
    data: { orgId: DEFAULT_ORG_ID, provider: 'typesafe', name: 'x-extra-key', value: 'example-header-value' }
  })
  // A legacy link stored no token, so only the non-legacy one is re-sealed.
  const artifact = await prisma.artifact.create({
    data: { id: randomUUID(), orgId: DEFAULT_ORG_ID, title: 'Report', visibility: 'org', latestRevision: 1 }
  })
  const link = { orgId: DEFAULT_ORG_ID, artifactId: artifact.id, displayTail: '…abcdef', audience: 'public' as const }
  const identities = { createdByIdentity: 'user:alice', enabledByIdentity: 'user:alice' }
  await prisma.artifactShare.create({
    data: {
      ...link,
      ...identities,
      id: randomUUID(),
      kind: 'latest',
      tokenHash: 'a'.repeat(64),
      sealedToken: 'link-plain'
    }
  })
  await prisma.artifactShare.create({
    data: {
      ...link,
      ...identities,
      id: randomUUID(),
      kind: 'revision',
      revisionNumber: 1,
      tokenHash: 'b'.repeat(64),
      legacy: true
    }
  })
}

describe('rewrapAllSecrets — converge lazy migration / post-rotation rewrap (real Postgres)', () => {
  it('re-seals every value in every secret table; stores still read the plaintexts; idempotent', async () => {
    await seedAllSecretTables()
    const cipher = new PrefixCipher()

    const providerUpdatedAt = (await prisma.providerKey.findFirstOrThrow()).updatedAt
    const stats = await rewrapAllSecrets(prisma, cipher)
    const providerKey = await prisma.providerKey.findFirstOrThrow()
    expect(providerKey.value).toBe('sealed:example-provider-key')
    expect(providerKey.updatedAt).toEqual(providerUpdatedAt)
    expect(await new PgProviderKeyStore(prisma, cipher).get(OrgId(DEFAULT_ORG_ID), 'typesafe')).toEqual({
      apiKey: 'example-provider-key',
      endpoint: null,
      headers: { 'x-extra-key': 'example-header-value' }
    })
    expect((await prisma.providerKeyHeader.findFirstOrThrow()).value).toBe('sealed:example-header-value')
    expect(stats.map((s) => s.table).sort()).toEqual([
      'agent_secret',
      'artifact_share',
      'azure_devops_user_identity',
      'azure_devops_user_identity_state',
      'bot_secret',
      'computer_org_settings',
      'deployment_secret',
      'external_memory_connection_secret',
      'external_memory_grant',
      'feishu_app_registration',
      'hook_secret',
      'mcp_grant',
      'mcp_provider_secret',
      'msteams_agent_bot_request',
      'organization_environment_secret',
      'provider_key',
      'provider_key_header',
      'slack_install',
      'slack_user_config',
      'slack_workspace_install',
      'wechat_pending_login',
      'wecom_org_app'
    ])
    // Every table saw its seeded row with no concurrent-write skips; bot_secret
    // resealed 2 values (null signingSecret stays null), the external-memory
    // connection secret both entries of its JSONB values map.
    expect(stats.every((s) => s.rows === 1 && s.skipped === 0)).toBe(true)
    expect((await prisma.azureDevOpsUserIdentity.findFirstOrThrow()).refreshToken).toBe('sealed:refresh-plain')
    expect((await prisma.azureDevOpsUserIdentityState.findFirstOrThrow()).verifier).toBe('sealed:verifier-plain')
    expect(stats.find((s) => s.table === 'bot_secret')!.values).toBe(3)
    // Both nullable columns were populated on the seeded registration row.
    expect(stats.find((s) => s.table === 'feishu_app_registration')!.values).toBe(2)
    expect(stats.find((s) => s.table === 'wechat_pending_login')!.values).toBe(2)
    expect((await prisma.weComOrgApp.findFirstOrThrow()).secret).toBe('sealed:wecom-app-plain')
    expect(await new PgWeComOrgAppStore(prisma, cipher).get(OrgId(DEFAULT_ORG_ID))).toEqual({
      corpId: 'corp-example',
      secret: 'wecom-app-plain'
    })
    expect(await prisma.wechatPendingLogin.findFirstOrThrow()).toMatchObject({
      qrcode: 'sealed:wechat-qrcode-plain',
      botToken: 'sealed:wechat-bot-token-plain'
    })
    expect(stats.find((s) => s.table === 'external_memory_connection_secret')!.values).toBe(2)

    // At rest: sealed everywhere; nullable columns stay null; header NAMES readable.
    const bot = await prisma.botSecret.findUniqueOrThrow({ where: { botId: BOT } })
    expect(bot.botToken).toBe('sealed:xoxb-plain')
    expect(bot.appToken).toBe('sealed:xapp-plain')
    expect(bot.signingSecret).toBeNull()
    expect(bot.archiveCredential).toBe(`sealed:${ARCHIVE_PLAIN}`)
    expect((await prisma.deploymentSecret.findFirstOrThrow()).value).toBe('sealed:deployment-plain')
    const agentRow = await prisma.agentSecret.findFirstOrThrow({ where: { agentId: AGENT } })
    expect(agentRow.value).toBe('sealed:sk-agent')
    const hook = await prisma.hookSecret.findFirstOrThrow()
    expect(hook.hmacSecret).toBe('sealed:hmac-plain')
    const headers = (await prisma.mcpProviderSecret.findFirstOrThrow()).headers as Array<{
      name: string
      value: string
    }>
    expect(headers).toEqual([{ name: 'authorization', value: 'sealed:Bearer up-plain' }])
    expect((await prisma.mcpGrant.findFirstOrThrow()).key).toBe('sealed:grant-plain')
    const install = await prisma.slackInstall.findFirstOrThrow()
    expect(install.clientSecret).toBe('sealed:cs-plain')
    expect(install.botToken).toBe('sealed:xoxb-pending-plain')
    expect(install.signingSecret).toBeNull()
    expect((await prisma.slackWorkspaceInstall.findFirstOrThrow()).botToken).toBe('sealed:xoxb-unconnected-plain')
    const cfg = await prisma.slackUserConfig.findFirstOrThrow()
    expect(cfg.accessToken).toBe('sealed:xoxe.xoxp-plain')
    expect(cfg.refreshToken).toBe('sealed:xoxe-plain')
    // External memory: JSONB value-map NAMES stay readable, values sealed; grant key sealed.
    expect((await prisma.externalMemoryConnectionSecret.findFirstOrThrow()).values).toEqual({
      apiKey: 'sealed:mem-plain',
      projectToken: 'sealed:mem-token-plain'
    })
    expect((await prisma.externalMemoryGrant.findFirstOrThrow()).key).toBe('sealed:memgrant-plain')
    expect((await prisma.organizationEnvironmentSecret.findFirstOrThrow()).value).toBe('sealed:org-secret-plain')
    expect((await prisma.artifactShare.findMany({ orderBy: { kind: 'asc' } })).map((r) => r.sealedToken)).toEqual([
      'sealed:link-plain',
      null
    ])

    // The typed seams (same cipher) still hand back the original plaintexts.
    expect(await new PgBotSecretStore(prisma, cipher).get(OrgId(DEFAULT_ORG_ID), BotId(BOT))).toEqual({
      botToken: 'xoxb-plain',
      appToken: 'xapp-plain',
      signingSecret: null,
      verificationToken: null,
      encryptKey: null,
      archive: { serverUrl: 'https://archive.example.test', token: 'archive-token-plain' }
    })
    expect(await new PgAgentSecretStore(prisma, cipher).get(OrgId(DEFAULT_ORG_ID), AgentId(AGENT))).toEqual({
      API_KEY: 'sk-agent'
    })
    const orgEntry = await prisma.organizationEnvironmentEntry.findFirstOrThrow({ where: { key: 'ORG_API_KEY' } })
    expect(
      await new PgOrganizationEnvironmentSecretStore(prisma, cipher).values(OrgId(DEFAULT_ORG_ID), [orgEntry.id])
    ).toEqual(new Map([[orgEntry.id, 'org-secret-plain']]))
    expect(
      await new PgExternalMemoryConnectionSecretStore(prisma, cipher).get(OrgId(DEFAULT_ORG_ID), MEM_CONNECTION)
    ).toEqual({
      apiKey: 'mem-plain',
      projectToken: 'mem-token-plain'
    })
    expect(
      (
        await new PgExternalMemoryGrantRepo(prisma, cipher).activeForConnection(OrgId(DEFAULT_ORG_ID), MEM_CONNECTION)
      ).map((g) => g.key)
    ).toEqual(['memgrant-plain'])

    // Idempotent: a second sweep re-seals to the SAME values (no double prefix).
    const again = await rewrapAllSecrets(prisma, cipher)
    expect(again.find((s) => s.table === 'bot_secret')!.rows).toBe(1)
    const bot2 = await prisma.botSecret.findUniqueOrThrow({ where: { botId: BOT } })
    expect(bot2.botToken).toBe('sealed:xoxb-plain')
  })

  it('preserves the timestamp of a concurrent same-key save with the identity cipher', async () => {
    const where = { orgId_provider: { orgId: DEFAULT_ORG_ID, provider: 'typesafe' } }
    const updatedAt = new Date('2026-02-01T00:00:00Z')
    await prisma.providerKey.create({
      data: {
        orgId: DEFAULT_ORG_ID,
        provider: 'typesafe',
        value: 'example-key',
        updatedAt: new Date('2026-01-01T00:00:00Z')
      }
    })
    const stats = await rewrapAllSecrets(prisma, {
      open: async (value) => value,
      seal: async (value) => {
        await prisma.providerKey.update({ where, data: { value, updatedAt } })
        return value
      }
    })
    expect(stats.find((s) => s.table === 'provider_key')).toMatchObject({ rows: 0, skipped: 1 })
    expect((await prisma.providerKey.findUniqueOrThrow({ where })).updatedAt).toEqual(updatedAt)
  })

  it('SKIPS a row a live CP updated between snapshot and write — never reverts the newer credential', async () => {
    await seedAgent(prisma, AGENT)
    await prisma.bot.create({ data: { id: BOT, orgId: DEFAULT_ORG_ID, platform: 'slack', name: 'raced-bot' } })
    await prisma.botSecret.create({ data: { botId: BOT, botToken: 'xoxb-old', appToken: null, signingSecret: null } })

    // Fires a concurrent (already-sealed, as every store write is) credential
    // change exactly when the sweep seals this row's snapshot — i.e. between the
    // findMany snapshot and the CAS write.
    class RaceInjectingCipher extends PrefixCipher {
      private fired = false
      override async seal(plaintext: string): Promise<string> {
        if (!this.fired && plaintext === 'xoxb-old') {
          this.fired = true
          await prisma.botSecret.update({ where: { botId: BOT }, data: { botToken: 'sealed:xoxb-NEW' } })
        }
        return super.seal(plaintext)
      }
    }

    const stats = await rewrapAllSecrets(prisma, new RaceInjectingCipher())
    // The CAS lost to the concurrent write → the row is skipped, NOT reverted.
    expect(stats.find((s) => s.table === 'bot_secret')).toMatchObject({ rows: 0, values: 0, skipped: 1 })
    const row = await prisma.botSecret.findUniqueOrThrow({ where: { botId: BOT } })
    expect(row.botToken).toBe('sealed:xoxb-NEW')
  })
})
