/**
 * The platform env fold (§9 `envSchema`).
 *
 * `AppConfigSchema` used to spread two provider shapes by name. It now composes
 * whatever `platforms/env.ts` declares — which is only safe if the composed
 * schema still accepts EXACTLY what `loadConfig` accepted before, since every
 * key here is a deployment contract: a key that quietly stops being parsed reads
 * as "feature off" at boot, not as an error.
 *
 * So the first suite pins the current deployment contract, the second pins
 * that the composition and the four PROVIDER instances agree — the drift a
 * static list would otherwise hide — and the third pins the collision guards
 * that make the spread safe.
 */
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { CODE_HOST_PROVIDERS } from '@agentconnect.md/protocol'
import { AppConfigSchema, loadConfig } from '../config/env.js'
import { CP_PLATFORM_ENV_SCHEMAS, composeCpPlatformEnv } from './env.js'
import { buildCpPlatformRegistry } from './registry.js'
import { createTelegramCpProvider } from './telegram/provider.js'
import { createDiscordCpProvider } from './discord/provider.js'
import { createSlackCpProvider } from './slack/provider.js'
import { createFeishuCpProvider } from './feishu/provider.js'
import { createLinearCpProvider } from './linear/provider.js'
import { createGoogleChatCpProvider } from './googlechat/provider.js'
import { createWeChatCpProvider } from './wechat/provider.js'
import { createMsTeamsCpProvider } from './msteams/provider.js'
import { createEmailCpProvider } from './email/provider.js'
import { createMattermostCpProvider } from './mattermost/provider.js'

/** Every supported deployment key. */
const EXPECTED_KEYS = [
  'ACK_TIMEOUT_MS',
  'WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR',
  'AGENTCONNECT_INTERNAL_ALLOWED_HOSTS',
  'AHP_MODE',
  'AHP_PUBLIC_ACCESS',
  'AHP_TEST_KEY_IDS',
  'AHP_TEST_USER_IDS',
  'API_KEY_PEPPER',
  'CAPABILITY_REQUESTS_ENABLED',
  'COMPUTER_CREDENTIAL_TTL_SEC',
  'COMPUTER_IMAGE',
  'COMPUTER_POOL_ENABLED',
  'COMPUTER_POOL_EPHEMERAL_IDLE_SEC',
  'COMPUTER_POOL_SLEEP_IDLE_SEC',
  'COMPUTER_STUN_URLS',
  'COMPUTER_TURN_CLOUDFLARE_API_TOKEN',
  'COMPUTER_TURN_CLOUDFLARE_KEY_ID',
  'COMPUTER_TURN_SECRET',
  'COMPUTER_TURN_TTL_SEC',
  'COMPUTER_TURN_URLS',
  'COMPUTER_VIEWER_APP_VIDEO',
  'COMPUTER_WS_PATH',
  'CORS_ORIGIN',
  'CRON_RUN_REAP_INTERVAL_SEC',
  'CRON_RUN_TTL_SEC',
  'DAEMON_DIST_TAG',
  'DAEMON_HANDSHAKE_CONCURRENCY',
  'DAEMON_POOL_ENABLED',
  'DATABASE_POOL_MAX',
  'DATABASE_URL',
  'EMAIL_PLATFORM_ACCOUNT_ID',
  'EMAIL_PLATFORM_API_TOKEN',
  'EMAIL_PLATFORM_DAILY_SEND_LIMIT',
  'EMAIL_PLATFORM_INGRESS_SECRET',
  'EMAIL_PLATFORM_MAIL_DOMAIN',
  'FEISHU_PLATFORM_APP_ID',
  'FEISHU_PLATFORM_APP_SECRET',
  'GITEA_BASE_URL',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY_B64',
  'GITHUB_APP_SLUG',
  'GITHUB_READ_ONLY_AGENT_IDS',
  'GITLAB_BASE_URL',
  'GITLAB_CLIENT_ID',
  'GITLAB_CLIENT_SECRET',
  'GOOGLE_CHAT_PLATFORM_PROJECT_ID',
  'GOOGLE_CHAT_PLATFORM_PROJECT_NUMBER',
  'GOOGLE_CHAT_PLATFORM_SERVICE_ACCOUNT_KEY',
  'MSTEAMS_PLATFORM_APP_ID',
  'MSTEAMS_PLATFORM_TENANT_ID',
  'MSTEAMS_PLATFORM_CLIENT_SECRET',
  'MSTEAMS_AGENT_BOTS_BLUEPRINT_ID',
  'MSTEAMS_AGENT_BOTS_BLUEPRINT_SECRET',
  'MSTEAMS_AGENT_BOTS_SUBSCRIPTION_ID',
  'MSTEAMS_AGENT_BOTS_RESOURCE_GROUP',
  'MSTEAMS_APP_LABEL',
  'HEARTBEAT_SEC',
  'HOST',
  'KEY_SERVER_TOKEN_PATH',
  'KEY_SERVER_URL',
  'LARK_PLATFORM_APP_ID',
  'LARK_PLATFORM_APP_SECRET',
  'LINEAR_PLATFORM_CLIENT_ID',
  'LINEAR_PLATFORM_CLIENT_SECRET',
  'LINEAR_PLATFORM_SIGNING_SECRET',
  'LOGTO_MGMT_APP_ID',
  'LOGTO_MGMT_APP_SECRET',
  'LOGTO_MGMT_ENDPOINT',
  'LOGTO_MGMT_RESOURCE',
  'MATTERMOST_ACTION_SECRET',
  'MATTERMOST_ALLOW_PRIVATE_NETWORK',
  'MATTERMOST_OAUTH_SERVER_URL',
  'MEETINGS_ENABLED',
  'MEETING_SCREEN_RECORDING_ENABLED',
  'MEETING_SERVICE_SERVICE_ACCOUNT',
  'MEETING_SERVICE_TOKEN_FILE',
  'MEETING_SERVICE_TOKEN_KEY_FILE',
  'MEETING_SERVICE_URL',
  'MISSED_BEATS',
  'NODE_ENV',
  'OIDC_AUDIENCE',
  'OIDC_ISSUER',
  'OPEN_CONNECTOR_PROVIDER_BLOCKLIST',
  'OPEN_CONNECTOR_PROVIDER_WHITELIST',
  'OPEN_CONNECTOR_URL',
  'ORG_HISTORY_RECLAIM',
  'PORT',
  'PRESET_AGENTS_ENABLED',
  'PRESET_AGENT_POOL_MODEL',
  'PRESET_AGENT_POOL_RUNTIME',
  'PUBLIC_CP_URL',
  'OPENAPI_PATH_PREFIX',
  'CP_ALLOWED_OUTBOUND_HOSTS',
  'CP_MCP_GOOGLE_ID_TOKEN_TARGETS',
  'PUBLIC_MCP_URL',
  'PUBLIC_RELAY_URL',
  'PUBLIC_WEB_URL',
  'TRUSTED_PROXY_HOPS',
  'PUSH_APNS_KEY_ID',
  'PUSH_APNS_PRIVATE_KEY',
  'PUSH_APNS_TEAM_ID',
  'PUSH_APNS_TOPICS',
  'PUSH_FCM_APP_IDS',
  'PUSH_FCM_PROJECT_ID',
  'PUSH_FCM_SERVICE_ACCOUNT',
  'PUSH_GRACE_MS',
  'PUSH_MODE',
  'REASSIGN_GRACE_SEC',
  'RELAY_REAP_INTERVAL_SEC',
  'RELAY_STALE_SEC',
  'RELAY_TOKEN',
  'RELAY_WS_PATH',
  'REPO_GRANT_REATTEST_AFTER_SEC',
  'REPO_GRANT_REATTEST_BATCH',
  'REPO_GRANT_REATTEST_INTERVAL_SEC',
  'S3_ACCESS_KEY_ID',
  'S3_BUCKET',
  'S3_ENDPOINT',
  'S3_PUBLIC_BASE_URL',
  'S3_REGION',
  'AC_FILE_TRANSFER',
  'ARTIFACTS_CONTENT_DOMAIN',
  'ARTIFACTS_DEFAULT_ORG_BYTES',
  'ARTIFACTS_MODERATION_TOKEN',
  'ARTIFACTS_PUBLIC_LINKS',
  'AC_COMPUTER_PLAN',
  'AC_COMPUTER_SCREENSHOTS',
  'S3_SECRET_ACCESS_KEY',
  'SECRETS_PROVIDER',
  'SECRET_CIPHER',
  'SESSION_ACCESS_IDENTITY_TTL_SEC',
  'SESSION_ACCESS_PUBLIC_TTL_SEC',
  'SESSION_ACCESS_RECHECK_SEC',
  'SESSION_POLICY_ENFORCEMENT',
  'SESSION_POLICY_TOKEN',
  'SESSION_POLICY_WRITER_SERVICE_ACCOUNT',
  'SLACK_INSTALL_REAP_INTERVAL_SEC',
  'SLACK_INSTALL_TTL_SEC',
  'SLACK_PLATFORM_APP_ID',
  'SLACK_PLATFORM_CLIENT_ID',
  'SLACK_PLATFORM_CLIENT_SECRET',
  'SLACK_PLATFORM_SIGNING_SECRET',
  'TOKEN_SIGNING_SECRET',
  'USAGE_COLLECTOR_SERVICE_ACCOUNT',
  'USAGE_INGEST_TOKEN',
  'VAULT_ADDR',
  'VAULT_AUTH_MOUNT',
  'VAULT_JWT_PATH',
  'VAULT_JWT_ROLE',
  'VAULT_NAMESPACE',
  'VAULT_TOKEN',
  'VAULT_TRANSIT_KEY',
  'VAULT_TRANSIT_ORG_KEY_PREFIX',
  'VAULT_TRANSIT_MOUNT',
  'WAITLIST_MODE',
  'WEBCHAT_PROTOCOL',
  'WECHAT_API_URL',
  'WS_PATH'
] as const

/** The minimum a boot needs; every other key is optional or defaulted. */
const MINIMAL_ENV = {
  DATABASE_URL: 'postgres://user:pass@db.example.test:5432/cp',
  API_KEY_PEPPER: 'x'.repeat(32)
}

describe('composed AppConfigSchema', () => {
  it('accepts exactly the supported deployment keys', () => {
    expect(Object.keys(AppConfigSchema.shape).sort()).toEqual([...EXPECTED_KEYS].sort())
  })

  it("reads an empty voice input budget as unset, so a blank variable does not turn every organization's voice input off", () => {
    const budget = (value?: string) =>
      loadConfig({ ...MINIMAL_ENV, ...(value === undefined ? {} : { WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: value }) })
        .WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR
    expect([budget(), budget(''), budget('0'), budget('600')]).toEqual([14_400, 14_400, 0, 600])
  })

  it('blocks every native integration in the connector catalog by default', () => {
    // Native integrations block their upstream service IDs; catalog order is not part of the contract.
    const blocklist = loadConfig(MINIMAL_ENV).OPEN_CONNECTOR_PROVIDER_BLOCKLIST.split(',')
    expect(new Set(blocklist)).toEqual(
      new Set([
        'github',
        'gitlab',
        'gitea',
        'azure-devops',
        'linear',
        'slack',
        'slackbot',
        'telegram',
        'discord',
        'discordbot',
        'feishu',
        'feishu_app_bot',
        'feishu_custom_bot',
        'googlechat',
        'dingtalk_bot',
        'dingtalk_mcp',
        'microsoft_teams',
        'microsoft_teams_bot',
        'weixin_bot',
        'mattermost'
      ])
    )
    for (const provider of CODE_HOST_PROVIDERS) expect(blocklist, provider).toContain(provider)
  })

  it('keeps each platform key parsing as its provider declared it', () => {
    const config = loadConfig({
      ...MINIMAL_ENV,
      SLACK_INSTALL_TTL_SEC: '120',
      SLACK_PLATFORM_APP_ID: 'A1',
      SLACK_PLATFORM_CLIENT_ID: 'cid',
      SLACK_PLATFORM_CLIENT_SECRET: 'csecret',
      SLACK_PLATFORM_SIGNING_SECRET: 'sig',
      FEISHU_PLATFORM_APP_ID: 'cli_feishu',
      FEISHU_PLATFORM_APP_SECRET: 'fsecret',
      LARK_PLATFORM_APP_ID: 'cli_lark',
      LARK_PLATFORM_APP_SECRET: 'lsecret',
      LINEAR_PLATFORM_CLIENT_ID: 'lin_client',
      LINEAR_PLATFORM_CLIENT_SECRET: 'lin_secret',
      LINEAR_PLATFORM_SIGNING_SECRET: 'lin_sig',
      GOOGLE_CHAT_PLATFORM_PROJECT_ID: 'example-project',
      GOOGLE_CHAT_PLATFORM_PROJECT_NUMBER: '123456789012',
      GOOGLE_CHAT_PLATFORM_SERVICE_ACCOUNT_KEY: '{"type":"service_account"}'
    } as NodeJS.ProcessEnv)

    // Coerced number + the reaper default that is NOT in the environment.
    expect(config.SLACK_INSTALL_TTL_SEC).toBe(120)
    expect(config.SLACK_INSTALL_REAP_INTERVAL_SEC).toBe(600)
    expect(config.SLACK_PLATFORM_APP_ID).toBe('A1')
    expect(config.FEISHU_PLATFORM_APP_SECRET).toBe('fsecret')
    expect(config.LARK_PLATFORM_APP_ID).toBe('cli_lark')
    expect(config.LINEAR_PLATFORM_CLIENT_ID).toBe('lin_client')
    expect(config.GOOGLE_CHAT_PLATFORM_PROJECT_NUMBER).toBe('123456789012')
  })

  it('leaves every platform key optional — an unset one never fail-fasts a boot', () => {
    const config = loadConfig(MINIMAL_ENV as NodeJS.ProcessEnv)
    expect(config.SLACK_PLATFORM_APP_ID).toBeUndefined()
    expect(config.FEISHU_PLATFORM_APP_ID).toBeUndefined()
    expect(config.LINEAR_PLATFORM_CLIENT_ID).toBeUndefined()
    expect(config.GOOGLE_CHAT_PLATFORM_PROJECT_ID).toBeUndefined()
    expect(config.SLACK_INSTALL_TTL_SEC).toBe(3600)
  })

  it('bounds the Teams app label so its suffix fits the 30-character short name', () => {
    const label = (value: string) => loadConfig({ ...MINIMAL_ENV, MSTEAMS_APP_LABEL: value } as NodeJS.ProcessEnv)
    expect(label(` ${'x'.repeat(26)} `).MSTEAMS_APP_LABEL).toBe('x'.repeat(26))
    expect(() => label('x'.repeat(27))).toThrow()
  })
})

describe('platform env declarations', () => {
  it('match what the production providers declare (no drift between list and provider)', () => {
    const registry = buildCpPlatformRegistry([
      createTelegramCpProvider({ verifyBot: async () => ({ status: 'unreachable' }) }),
      createDiscordCpProvider({ ensureMessageContentIntent: async () => 'ready' }),
      createSlackCpProvider({}),
      createFeishuCpProvider({}),
      createLinearCpProvider({}),
      createGoogleChatCpProvider(),
      createMsTeamsCpProvider(),
      createWeChatCpProvider({}),
      createEmailCpProvider(),
      createMattermostCpProvider()
    ])
    const fromProviders = registry
      .all()
      .flatMap((provider) => Object.keys(provider.envSchema ?? {}))
      .sort()
    const fromDeclaration = CP_PLATFORM_ENV_SCHEMAS.flatMap(({ envSchema }) => Object.keys(envSchema)).sort()

    expect(fromDeclaration).toEqual(fromProviders)
    // …and both are what the composed schema actually folded in.
    expect(Object.keys(composeCpPlatformEnv([])).sort()).toEqual(fromProviders)
  })

  it('declares nothing for a platform with no deployment configuration', () => {
    for (const platformId of ['telegram', 'discord']) {
      expect(CP_PLATFORM_ENV_SCHEMAS.some((decl) => decl.platformId === platformId)).toBe(false)
    }
  })
})

describe('fold collision guards', () => {
  it('refuses a platform key that shadows a core one', () => {
    // The real declaration, folded against a core list that claims one of its keys.
    expect(() => composeCpPlatformEnv(['SLACK_INSTALL_TTL_SEC'])).toThrow(
      /platform slack env key shadows a core config key: SLACK_INSTALL_TTL_SEC/
    )
  })

  it('refuses two platforms claiming one key', () => {
    const claim = (platformId: string) => ({ platformId, envSchema: { SHARED_KEY: z.string().optional() } })
    expect(() => composeCpPlatformEnv([], [claim('alpha'), claim('beta')])).toThrow(
      /platform env key SHARED_KEY is declared by both alpha and beta/
    )
  })

  it('folds a newly declared platform in with no core edit', () => {
    const composed = composeCpPlatformEnv(Object.keys(AppConfigSchema.shape), [
      { platformId: 'mastodon', envSchema: { MASTODON_INSTANCE_URL: z.string().url().optional() } }
    ])
    expect(Object.keys(composed)).toEqual(['MASTODON_INSTANCE_URL'])
  })
})
