import { describe, expect, it } from 'vitest'
import type { DeploymentConfigRuntime } from '../persistence/deployment-config.js'
import { googleChatRelayApp } from '../platforms/googlechat/deployment-app.js'
import { googleChatClaimAnchor } from '../platforms/googlechat/provider.js'
import { msTeamsConnectAnchor, msTeamsRelayApp, resolveMsTeamsAgentBots } from '../platforms/msteams/deployment-app.js'
import { emailRelayDeployment, resolveEmailDeployment } from '../platforms/email/deployment.js'
import { applyDeploymentEnvironment, relayDeploymentSnapshot, supersededStartupPushKeys } from './deployment.js'
import { loadConfig } from './env.js'

const bootstrap = {
  DATABASE_URL: 'postgresql://agentconnect:agentconnect@localhost:5432/agentconnect',
  API_KEY_PEPPER: 'a'.repeat(32)
}

function runtime(overrides: Partial<DeploymentConfigRuntime> = {}): DeploymentConfigRuntime {
  return {
    schemaVersion: 1,
    revision: 1,
    values: {
      auth: { mode: 'none' },
      github: null,
      slack: null,
      logto: null,
      features: { presetAgentsEnabled: true, maxOrgsPerNonAdminUser: 1, organizationSso: false }
    },
    secrets: {},
    updatedAt: new Date(0),
    ...overrides
  }
}

describe('applyDeploymentEnvironment', () => {
  it('leaves public service topology owned by the startup environment', () => {
    const env = applyDeploymentEnvironment(
      {
        ...bootstrap,
        PUBLIC_WEB_URL: 'https://console.example.test/',
        CORS_ORIGIN: 'https://console.example.test'
      },
      runtime()
    )

    expect(env.PUBLIC_WEB_URL).toBe('https://console.example.test/')
    expect(env.CORS_ORIGIN).toBe('https://console.example.test')
  })

  it('lets a persisted row clear stale DB-owned env configuration', () => {
    const config = loadConfig(
      applyDeploymentEnvironment(
        {
          ...bootstrap,
          PUBLIC_CP_URL: 'https://api.example.test',
          PUBLIC_RELAY_URL: 'https://relay.example.test',
          PUBLIC_WEB_URL: 'https://console.example.test',
          CORS_ORIGIN: 'https://console.example.test',
          OIDC_ISSUER: 'https://old-login.example.test/oidc',
          GITHUB_APP_ID: '123',
          GITHUB_APP_CLIENT_SECRET: 'old-client-secret',
          GITHUB_APP_SLUG: 'old-app',
          GITHUB_APP_PRIVATE_KEY_B64: 'old-key',
          SLACK_PLATFORM_APP_ID: 'AOLD'
        },
        runtime()
      )
    )

    expect(config).toMatchObject({
      PUBLIC_CP_URL: 'https://api.example.test',
      PUBLIC_RELAY_URL: 'https://relay.example.test',
      PUBLIC_WEB_URL: 'https://console.example.test',
      CORS_ORIGIN: 'https://console.example.test',
      PRESET_AGENTS_ENABLED: true,
      WAITLIST_MODE: false
    })
    expect(config.OIDC_ISSUER).toBe('https://old-login.example.test/oidc')
    expect(config.GITHUB_APP_ID).toBeUndefined()
    expect(config.GITHUB_APP_CLIENT_SECRET).toBeUndefined()
    expect(config.SLACK_PLATFORM_APP_ID).toBeUndefined()
  })

  it('projects provider identities and only their runtime secrets', () => {
    const base = runtime()
    const config = loadConfig(
      applyDeploymentEnvironment(
        {
          ...bootstrap,
          OIDC_ISSUER: 'https://login.example.test/oidc',
          LOGTO_MGMT_ENDPOINT: 'https://login.example.test'
        },
        runtime({
          values: {
            ...base.values,
            auth: {
              mode: 'oidc',
              audience: 'https://api.example.test',
              browserClient: {
                appId: 'web-app',
                apiResource: 'https://api.example.test'
              },
              socialProviders: ['github'],
              sso: null
            },
            github: { appId: 123, slug: 'agentconnect-example', clientId: 'Iv1.example' },
            slack: { appId: 'A123', clientId: '123.456' },
            feishu: { loginAppId: 'cli_feishu' },
            lark: { loginAppId: 'cli_lark' },
            logto: {
              managementAppId: 'm2m-app',
              managementResource: 'https://login.example.test/api',
              browser: null,
              githubConnector: null
            },
            features: { presetAgentsEnabled: false, maxOrgsPerNonAdminUser: 1, organizationSso: false }
          },
          secrets: {
            'github.privateKeyB64': 'github-key',
            'github.webhookSecret': 'relay-only',
            'github.clientSecret': 'connector-only',
            'slack.clientSecret': 'slack-client-secret',
            'slack.signingSecret': 'slack-signing-secret',
            'feishu.loginAppSecret': 'feishu-secret',
            'lark.loginAppSecret': 'lark-secret',
            'logto.managementAppSecret': 'logto-secret'
          }
        })
      )
    )

    expect(config).toMatchObject({
      OIDC_ISSUER: 'https://login.example.test/oidc',
      OIDC_AUDIENCE: 'https://api.example.test',
      GITHUB_APP_ID: 123,
      GITHUB_APP_PRIVATE_KEY_B64: 'github-key',
      GITHUB_APP_CLIENT_SECRET: 'connector-only',
      SLACK_PLATFORM_CLIENT_SECRET: 'slack-client-secret',
      FEISHU_PLATFORM_APP_ID: 'cli_feishu',
      FEISHU_PLATFORM_APP_SECRET: 'feishu-secret',
      LARK_PLATFORM_APP_ID: 'cli_lark',
      LARK_PLATFORM_APP_SECRET: 'lark-secret',
      LOGTO_MGMT_ENDPOINT: 'https://login.example.test',
      LOGTO_MGMT_APP_SECRET: 'logto-secret',
      PRESET_AGENTS_ENABLED: false,
      WAITLIST_MODE: false
    })
    expect(config).not.toHaveProperty('GITHUB_APP_WEBHOOK_SECRET')
  })

  it('projects the deployment-owned Google Chat app with its key, and clears stale startup values', () => {
    const base = runtime()
    const key = '{"type":"service_account","project_id":"example-project"}'
    const managed = applyDeploymentEnvironment(
      { ...bootstrap, GOOGLE_CHAT_PLATFORM_PROJECT_ID: 'startup-project' },
      runtime({
        values: { ...base.values, googleChat: { projectId: 'example-project', projectNumber: '123456789012' } },
        secrets: { 'googleChat.serviceAccountKey': key }
      })
    )
    expect(managed.GOOGLE_CHAT_PLATFORM_PROJECT_ID).toBe('example-project')
    expect(managed.GOOGLE_CHAT_PLATFORM_PROJECT_NUMBER).toBe('123456789012')
    expect(managed.GOOGLE_CHAT_PLATFORM_SERVICE_ACCOUNT_KEY).toBe(key)

    const cleared = applyDeploymentEnvironment(
      { ...bootstrap, GOOGLE_CHAT_PLATFORM_PROJECT_ID: 'startup-project' },
      runtime()
    )
    expect(cleared.GOOGLE_CHAT_PLATFORM_PROJECT_ID).toBeUndefined()
    expect(cleared.GOOGLE_CHAT_PLATFORM_SERVICE_ACCOUNT_KEY).toBeUndefined()
  })

  it('projects mobile push with its Firebase key, and keeps startup push without a section', () => {
    const base = runtime()
    const key = '{"type":"service_account","project_id":"example-push-project"}'
    const values = {
      ...base.values,
      push: {
        mode: 'direct' as const,
        fcm: { projectId: 'example-push-project', appIds: ['com.example.app', 'com.example.beta'] }
      }
    }
    const managed = applyDeploymentEnvironment(
      { ...bootstrap, PUSH_MODE: 'direct', PUSH_APNS_TEAM_ID: 'STARTUP123' },
      runtime({ values, secrets: { 'push.fcm.serviceAccount': key } })
    )
    expect(managed.PUSH_APNS_TEAM_ID).toBeUndefined()
    expect(managed.PUSH_MODE).toBe('direct')
    expect(managed.PUSH_FCM_PROJECT_ID).toBe('example-push-project')
    expect(managed.PUSH_FCM_APP_IDS).toBe('com.example.app,com.example.beta')
    expect(managed.PUSH_FCM_SERVICE_ACCOUNT).toBe(key)
    expect(loadConfig(managed).PUSH_MODE).toBe('direct')

    expect(loadConfig(applyDeploymentEnvironment(bootstrap, runtime())).PUSH_MODE).toBe('off')
    const startup = {
      ...bootstrap,
      PUSH_MODE: 'direct',
      PUSH_FCM_PROJECT_ID: 'startup-project',
      PUSH_FCM_SERVICE_ACCOUNT: key
    }
    const kept = applyDeploymentEnvironment(startup, runtime())
    expect(kept.PUSH_MODE).toBe('direct')
    expect(kept.PUSH_FCM_PROJECT_ID).toBe('startup-project')
    expect(kept.PUSH_FCM_SERVICE_ACCOUNT).toBe(key)
  })

  it('projects an APNs key beside or without Firebase', () => {
    const base = runtime()
    const p8 = '-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----\n'
    const values = {
      ...base.values,
      push: {
        mode: 'direct' as const,
        apns: { teamId: 'EXAMPLE123', keyId: 'KEYEXAMPLE', topics: ['com.example.app', 'com.example.beta'] }
      }
    }
    const managed = applyDeploymentEnvironment(bootstrap, runtime({ values, secrets: { 'push.apns.p8': p8 } }))
    expect(managed.PUSH_MODE).toBe('direct')
    expect(managed.PUSH_APNS_TEAM_ID).toBe('EXAMPLE123')
    expect(managed.PUSH_APNS_KEY_ID).toBe('KEYEXAMPLE')
    expect(managed.PUSH_APNS_TOPICS).toBe('com.example.app,com.example.beta')
    expect(managed.PUSH_APNS_PRIVATE_KEY).toBe(p8)
    expect(managed.PUSH_FCM_PROJECT_ID).toBeUndefined()

    const kept = applyDeploymentEnvironment({ ...bootstrap, PUSH_APNS_TEAM_ID: 'STARTUP123' }, runtime())
    expect(kept.PUSH_APNS_TEAM_ID).toBe('STARTUP123')

    const startup = { ...bootstrap, PUSH_APNS_TEAM_ID: 'STARTUP123', PUSH_FCM_PROJECT_ID: '' }
    expect(supersededStartupPushKeys(startup, runtime({ values }))).toEqual(['PUSH_APNS_TEAM_ID'])
    expect(supersededStartupPushKeys(startup, runtime())).toEqual([])
  })

  it('projects the mail domain with its token and ingress secret, and clears stale startup values', () => {
    const base = runtime()
    const email = { mailDomain: 'mail.example.test', accountId: '0123456789abcdef0123456789abcdef' }
    const secrets = { 'email.apiToken': 'example-api-token', 'email.ingressSecret': 's'.repeat(43) }
    const managed = applyDeploymentEnvironment(
      { ...bootstrap, EMAIL_PLATFORM_MAIL_DOMAIN: 'startup.example.test', EMAIL_PLATFORM_DAILY_SEND_LIMIT: '9' },
      runtime({ values: { ...base.values, email }, secrets })
    )
    expect(managed.EMAIL_PLATFORM_MAIL_DOMAIN).toBe('mail.example.test')
    expect(managed.EMAIL_PLATFORM_ACCOUNT_ID).toBe(email.accountId)
    expect(managed.EMAIL_PLATFORM_API_TOKEN).toBe('example-api-token')
    expect(managed.EMAIL_PLATFORM_INGRESS_SECRET).toBe('s'.repeat(43))
    // The document owns the budget too: none stored means none, whatever the startup environment said.
    expect(managed.EMAIL_PLATFORM_DAILY_SEND_LIMIT).toBeUndefined()
    expect(resolveEmailDeployment(loadConfig(managed))).toEqual({
      ...email,
      apiToken: 'example-api-token',
      ingressSecret: 's'.repeat(43)
    })

    const limited = applyDeploymentEnvironment(
      bootstrap,
      runtime({ values: { ...base.values, email: { ...email, dailySendLimit: 500 } }, secrets })
    )
    expect(resolveEmailDeployment(loadConfig(limited))?.dailySendLimit).toBe(500)

    const cleared = applyDeploymentEnvironment(
      { ...bootstrap, EMAIL_PLATFORM_MAIL_DOMAIN: 'startup.example.test', EMAIL_PLATFORM_API_TOKEN: 'startup-token' },
      runtime()
    )
    expect(cleared.EMAIL_PLATFORM_MAIL_DOMAIN).toBeUndefined()
    expect(cleared.EMAIL_PLATFORM_API_TOKEN).toBeUndefined()
    expect(resolveEmailDeployment(loadConfig(cleared))).toBeUndefined()
  })

  it('projects the Microsoft sign-in app as the Teams app in its home tenant, and clears stale startup values', () => {
    const base = runtime()
    const managed = applyDeploymentEnvironment(
      { ...bootstrap, MSTEAMS_PLATFORM_APP_ID: 'startup-app' },
      runtime({
        values: {
          ...base.values,
          logto: { azureadConnector: { clientId: '33333333-3333-4333-8333-333333333333' } } as never,
          msTeams: { tenantId: '44444444-4444-4444-8444-444444444444' }
        },
        secrets: { 'logto.azureadConnectorClientSecret': 'synthetic-secret' }
      })
    )
    expect(managed.MSTEAMS_PLATFORM_APP_ID).toBe('33333333-3333-4333-8333-333333333333')
    expect(managed.MSTEAMS_PLATFORM_TENANT_ID).toBe('44444444-4444-4444-8444-444444444444')
    expect(managed.MSTEAMS_PLATFORM_CLIENT_SECRET).toBe('synthetic-secret')
    expect(
      applyDeploymentEnvironment({ ...bootstrap, MSTEAMS_PLATFORM_APP_ID: 'startup-app' }, runtime())
        .MSTEAMS_PLATFORM_APP_ID
    ).toBeUndefined()
  })

  it('projects agent bots beside the Teams app, and clears stale startup values', () => {
    const base = runtime()
    const agentBots = {
      blueprintId: '55555555-5555-4555-8555-555555555555',
      subscriptionId: '66666666-6666-4666-8666-666666666666',
      resourceGroup: 'example-bots'
    }
    const stale = { ...bootstrap, MSTEAMS_AGENT_BOTS_RESOURCE_GROUP: 'startup-group' }
    const managed = applyDeploymentEnvironment(
      stale,
      runtime({
        values: {
          ...base.values,
          logto: { azureadConnector: { clientId: '33333333-3333-4333-8333-333333333333' } } as never,
          msTeams: { tenantId: '44444444-4444-4444-8444-444444444444', agentBots }
        },
        secrets: {
          'logto.azureadConnectorClientSecret': 'synthetic-secret',
          'msTeams.blueprintClientSecret': 'synthetic-blueprint-secret'
        }
      })
    )
    expect(managed.MSTEAMS_AGENT_BOTS_BLUEPRINT_ID).toBe(agentBots.blueprintId)
    expect(managed.MSTEAMS_AGENT_BOTS_BLUEPRINT_SECRET).toBe('synthetic-blueprint-secret')
    expect(managed.MSTEAMS_AGENT_BOTS_SUBSCRIPTION_ID).toBe(agentBots.subscriptionId)
    expect(managed.MSTEAMS_AGENT_BOTS_RESOURCE_GROUP).toBe('example-bots')
    expect(applyDeploymentEnvironment(stale, runtime()).MSTEAMS_AGENT_BOTS_RESOURCE_GROUP).toBeUndefined()
  })

  it('keeps regional Login Apps owned by the deployment document', () => {
    const base = runtime()
    const managed = applyDeploymentEnvironment(
      {
        ...bootstrap,
        FEISHU_PLATFORM_APP_ID: 'startup-feishu',
        FEISHU_PLATFORM_APP_SECRET: 'startup-secret',
        LARK_PLATFORM_APP_ID: 'startup-lark',
        LARK_PLATFORM_APP_SECRET: 'startup-secret'
      },
      runtime({
        values: { ...base.values, feishu: null, lark: { loginAppId: 'cli_lark' } },
        secrets: { 'lark.loginAppSecret': 'db-secret' }
      })
    )
    expect(managed.FEISHU_PLATFORM_APP_ID).toBeUndefined()
    expect(managed.FEISHU_PLATFORM_APP_SECRET).toBeUndefined()
    expect(managed.LARK_PLATFORM_APP_ID).toBe('cli_lark')
    expect(managed.LARK_PLATFORM_APP_SECRET).toBe('db-secret')
  })

  it('projects MATTERMOST_OAUTH_SERVER_URL from logto.mattermostConnector and clears stale startup values', () => {
    const base = runtime()
    const managed = applyDeploymentEnvironment(
      {
        ...bootstrap,
        MATTERMOST_OAUTH_SERVER_URL: 'https://stale-mm.example.test'
      },
      runtime({
        values: {
          ...base.values,
          logto: {
            managementAppId: 'm2m-app',
            managementResource: 'https://login.example.test/api',
            browser: null,
            githubConnector: null,
            mattermostConnector: { serverUrl: 'https://mm.example.test/sub', clientId: 'mm-client' }
          }
        },
        secrets: {
          'logto.managementAppSecret': 'logto-secret',
          'logto.mattermostConnectorClientSecret': 'mm-secret'
        }
      })
    )
    expect(managed.MATTERMOST_OAUTH_SERVER_URL).toBe('https://mm.example.test/sub')

    const cleared = applyDeploymentEnvironment(
      { ...bootstrap, MATTERMOST_OAUTH_SERVER_URL: 'https://stale-mm.example.test' },
      runtime()
    )
    expect(cleared.MATTERMOST_OAUTH_SERVER_URL).toBeUndefined()
  })
})

describe('relayDeploymentSnapshot', () => {
  const app = { projectNumber: '100000000000' }
  const consoleUrl = 'https://console.example.test'
  const anchor = { projectNumber: '100000000000', claimUrl: 'https://console.example.test/googlechat/claim' }

  it('carries the Google Chat anchor exactly when the app and an https console URL are configured', () => {
    const stored = runtime({ revision: 7 })
    expect(relayDeploymentSnapshot(stored, googleChatClaimAnchor(app, consoleUrl))).toEqual({
      revision: 7,
      googleChatAnchor: anchor
    })
    // Configured from the startup environment alone, it still reaches the relay.
    expect(relayDeploymentSnapshot(undefined, googleChatClaimAnchor(app, consoleUrl))).toEqual({
      revision: 0,
      googleChatAnchor: anchor
    })
    for (const missing of [googleChatClaimAnchor(undefined, consoleUrl), googleChatClaimAnchor(app, undefined)]) {
      expect(relayDeploymentSnapshot(stored, missing)).toEqual({ revision: 7 })
      expect(relayDeploymentSnapshot(undefined, missing)).toBeUndefined()
    }
  })

  // teams-integration.md §8.4: the anchor carries the app's secret, so it rides only with an https Console.
  it('carries the Teams anchor exactly when the deployment app and an https console URL are configured', () => {
    const teams = {
      appId: '33333333-3333-4333-8333-333333333333',
      tenantId: '44444444-4444-4444-8444-444444444444',
      clientSecret: 'synthetic-secret'
    }
    expect(
      relayDeploymentSnapshot(undefined, undefined, undefined, undefined, msTeamsConnectAnchor(teams, consoleUrl))
    ).toEqual({
      revision: 0,
      msTeamsAnchor: { ...teams, connectUrl: 'https://console.example.test/msteams/connect' }
    })
    expect(msTeamsConnectAnchor(teams, 'http://console.example.test')).toBeUndefined()
    expect(msTeamsConnectAnchor(undefined, consoleUrl)).toBeUndefined()
  })

  // teams-integration.md §8.5: the relay sends the app's rows' calls, with or without an anchor.
  it('carries the Teams app the relay sends its rows’ calls with whenever it is configured', () => {
    const teams = {
      appId: '33333333-3333-4333-8333-333333333333',
      tenantId: '44444444-4444-4444-8444-444444444444',
      clientSecret: 'synthetic-secret'
    }
    const app = msTeamsRelayApp(teams, 'p'.repeat(32))!
    expect(relayDeploymentSnapshot(undefined, undefined, undefined, undefined, undefined, app)).toEqual({
      revision: 0,
      msTeamsApp: app
    })
    expect(app.blueprint).toBeUndefined()
  })

  // teams-integration.md §8.6.7: the blueprint rides beside the app, and only with it.
  it('carries the blueprint the relay obtains an agent bot’s token with', () => {
    const teams = {
      appId: '33333333-3333-4333-8333-333333333333',
      tenantId: '44444444-4444-4444-8444-444444444444',
      clientSecret: 'synthetic-secret'
    }
    const env = {
      MSTEAMS_AGENT_BOTS_BLUEPRINT_ID: '55555555-5555-4555-8555-55555555555A',
      MSTEAMS_AGENT_BOTS_BLUEPRINT_SECRET: 'synthetic-blueprint-secret',
      MSTEAMS_AGENT_BOTS_SUBSCRIPTION_ID: '66666666-6666-4666-8666-666666666666',
      MSTEAMS_AGENT_BOTS_RESOURCE_GROUP: 'example-bots'
    }
    const agentBots = resolveMsTeamsAgentBots(env, teams)!
    expect(msTeamsRelayApp(teams, 'p'.repeat(32), agentBots)!.blueprint).toEqual({
      appId: '55555555-5555-4555-8555-55555555555a',
      clientSecret: 'synthetic-blueprint-secret'
    })
    expect(msTeamsRelayApp(undefined, 'p'.repeat(32), agentBots)).toBeUndefined()
    expect(resolveMsTeamsAgentBots({}, teams)).toBeUndefined()
    expect(() => resolveMsTeamsAgentBots({ ...env, MSTEAMS_AGENT_BOTS_RESOURCE_GROUP: undefined }, teams)).toThrow(
      /partial/
    )
    expect(() => resolveMsTeamsAgentBots(env, undefined)).toThrow(/platform app/)
  })

  // google-chat-integration.md §10.10: the relay sends the app's rows' calls, with or without an anchor.
  it('carries the Google Chat app the relay sends its rows’ calls with whenever it is configured', () => {
    const app = googleChatRelayApp({
      projectNumber: '100000000000',
      serviceAccountKey: '{"type":"service_account"}'
    })!
    expect(relayDeploymentSnapshot(undefined, undefined, undefined, undefined, undefined, undefined, app)).toEqual({
      revision: 0,
      googleChatApp: app
    })
  })

  // email-integration.md §7: the relay receives and sends every address's mail from this alone.
  it('carries the Email configuration the relay receives and sends with whenever it is set up', () => {
    const email = emailRelayDeployment(
      {
        mailDomain: 'mail.example.test',
        accountId: '0123456789abcdef0123456789abcdef',
        apiToken: 'example-api-token',
        ingressSecret: 's'.repeat(43)
      },
      'p'.repeat(32)
    )!
    expect(
      relayDeploymentSnapshot(undefined, undefined, undefined, undefined, undefined, undefined, undefined, email)
    ).toEqual({ revision: 0, email })
    expect(emailRelayDeployment(undefined, 'p'.repeat(32))).toBeUndefined()
  })

  it('carries the relay pool’s public origin whenever it is configured, with or without a stored document', () => {
    const origin = 'https://relay.example.test'
    expect(relayDeploymentSnapshot(undefined, undefined, origin)).toEqual({ revision: 0, publicRelayUrl: origin })
    expect(relayDeploymentSnapshot(runtime({ revision: 7 }), undefined, origin)).toEqual({
      revision: 7,
      publicRelayUrl: origin
    })
    expect(relayDeploymentSnapshot(undefined, undefined, undefined)).toBeUndefined()
    expect(relayDeploymentSnapshot(undefined, undefined, undefined, 'https://console.example.test')).toEqual({
      revision: 0,
      webAppUrl: 'https://console.example.test'
    })
  })

  it('keeps the GitHub webhook secret only while the GitHub App is configured', () => {
    const secrets = { 'github.webhookSecret': 'ghw_secret' }
    const github = { appId: 123, slug: 'agentconnect-example', clientId: 'Iv1.example' }
    const base = runtime()
    expect(relayDeploymentSnapshot(runtime({ values: { ...base.values, github }, secrets }), undefined)).toEqual({
      revision: 1,
      githubWebhookSecret: 'ghw_secret'
    })
    expect(relayDeploymentSnapshot(runtime({ secrets }), undefined)).toEqual({ revision: 1 })
  })
})
