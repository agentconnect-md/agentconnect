import type {
  RcDeploymentConfig,
  RcEmailDeployment,
  RcGoogleChatAnchor,
  RcGoogleChatDeploymentApp,
  RcMsTeamsAnchor,
  RcMsTeamsDeploymentApp
} from '@agentconnect.md/protocol'
import type { DeploymentConfigRuntime } from '../persistence/deployment-config.js'

/**
 * Environment-shaped runtime projection for the deployment settings stored in
 * Postgres. The Control Plane still has one validated `AppConfig`; this helper
 * simply overlays persisted provider/auth state before `loadConfig()` parses it.
 *
 * Public service URLs, database/bootstrap/Vault settings, and CORS remain
 * process topology owned by the startup environment. A persisted row owns
 * every key below, including absence, so disabling OIDC or a provider does not
 * silently fall back to stale container env; push keys are the exception (PUSH_KEYS).
 */
const MANAGED_KEYS = [
  'OIDC_AUDIENCE',
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY_B64',
  'GITLAB_CLIENT_ID',
  'GITLAB_CLIENT_SECRET',
  'GITLAB_BASE_URL',
  'GITEA_BASE_URL',
  'SLACK_PLATFORM_APP_ID',
  'SLACK_PLATFORM_CLIENT_ID',
  'SLACK_PLATFORM_CLIENT_SECRET',
  'SLACK_PLATFORM_SIGNING_SECRET',
  'LINEAR_PLATFORM_CLIENT_ID',
  'LINEAR_PLATFORM_CLIENT_SECRET',
  'LINEAR_PLATFORM_SIGNING_SECRET',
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
  'EMAIL_PLATFORM_MAIL_DOMAIN',
  'EMAIL_PLATFORM_ACCOUNT_ID',
  'EMAIL_PLATFORM_API_TOKEN',
  'EMAIL_PLATFORM_INGRESS_SECRET',
  'EMAIL_PLATFORM_DAILY_SEND_LIMIT',
  'FEISHU_PLATFORM_APP_ID',
  'FEISHU_PLATFORM_APP_SECRET',
  'LARK_PLATFORM_APP_ID',
  'LARK_PLATFORM_APP_SECRET',
  'LOGTO_MGMT_APP_ID',
  'LOGTO_MGMT_APP_SECRET',
  'LOGTO_MGMT_RESOURCE',
  'MATTERMOST_OAUTH_SERVER_URL',
  'PRESET_AGENTS_ENABLED'
] as const

// Owned by the document only when it has a `push` section; otherwise startup env (a hosted chart's Secret) keeps them.
const PUSH_KEYS = [
  'PUSH_MODE',
  'PUSH_FCM_PROJECT_ID',
  'PUSH_FCM_APP_IDS',
  'PUSH_FCM_SERVICE_ACCOUNT',
  'PUSH_APNS_TEAM_ID',
  'PUSH_APNS_KEY_ID',
  'PUSH_APNS_TOPICS',
  'PUSH_APNS_PRIVATE_KEY'
] as const

/** Startup PUSH_* names a document `push` section discards, so the boot can say a hosted Secret lost (names only). */
export function supersededStartupPushKeys(
  base: NodeJS.ProcessEnv,
  deployment: Pick<DeploymentConfigRuntime, 'values'>
): string[] {
  if (!deployment.values.push) return []
  return PUSH_KEYS.filter((key) => base[key] !== undefined && base[key] !== '')
}

export function applyDeploymentEnvironment(
  base: NodeJS.ProcessEnv,
  deployment: DeploymentConfigRuntime
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of MANAGED_KEYS) delete env[key]

  const { values, secrets } = deployment
  const set = (key: string, value: string | null | undefined): void => {
    if (value !== null && value !== undefined) env[key] = value
  }

  if (values.auth.mode === 'oidc') {
    if (!base.OIDC_ISSUER?.trim() && !base.LOGTO_ENDPOINT?.trim()) {
      throw new Error('OIDC_ISSUER or LOGTO_ENDPOINT startup environment is required when deployment auth is oidc')
    }
    set('OIDC_AUDIENCE', values.auth.audience)
  }

  if (values.github) {
    set('GITHUB_APP_ID', String(values.github.appId))
    set('GITHUB_APP_SLUG', values.github.slug)
    set('GITHUB_APP_CLIENT_ID', values.github.clientId)
    set('GITHUB_APP_CLIENT_SECRET', secrets['github.clientSecret'])
    set('GITHUB_APP_PRIVATE_KEY_B64', secrets['github.privateKeyB64'])
  }

  if (values.gitlab) {
    set('GITLAB_CLIENT_ID', values.gitlab.clientId)
    set('GITLAB_CLIENT_SECRET', secrets['gitlab.clientSecret'])
    set('GITLAB_BASE_URL', values.gitlab.baseUrl)
  }

  // Gitea carries the instance address alone (gitea-integration.md §3); a document with no gitea
  // entry leaves the axis unset, which means gitea.com.
  if (values.gitea) {
    set('GITEA_BASE_URL', values.gitea.baseUrl)
  }

  if (values.slack) {
    set('SLACK_PLATFORM_APP_ID', values.slack.appId)
    set('SLACK_PLATFORM_CLIENT_ID', values.slack.clientId)
    set('SLACK_PLATFORM_CLIENT_SECRET', secrets['slack.clientSecret'])
    set('SLACK_PLATFORM_SIGNING_SECRET', secrets['slack.signingSecret'])
  }

  // All three or none: a partial set fails fast in resolveLinearPlatformAppConfig.
  if (values.linear) {
    set('LINEAR_PLATFORM_CLIENT_ID', values.linear.clientId)
    set('LINEAR_PLATFORM_CLIENT_SECRET', secrets['linear.clientSecret'])
    set('LINEAR_PLATFORM_SIGNING_SECRET', secrets['linear.signingSecret'])
  }

  // All three or none: a partial set fails fast in resolveGoogleChatPlatformAppConfig.
  if (values.googleChat) {
    set('GOOGLE_CHAT_PLATFORM_PROJECT_ID', values.googleChat.projectId)
    set('GOOGLE_CHAT_PLATFORM_PROJECT_NUMBER', values.googleChat.projectNumber)
    set('GOOGLE_CHAT_PLATFORM_SERVICE_ACCOUNT_KEY', secrets['googleChat.serviceAccountKey'])
  }

  // The Microsoft sign-in app doubles as the Teams app; all three or none, which resolveMsTeamsPlatformApp checks.
  const microsoft = values.logto?.azureadConnector
  if (values.msTeams && microsoft) {
    set('MSTEAMS_PLATFORM_APP_ID', microsoft.clientId)
    set('MSTEAMS_PLATFORM_TENANT_ID', values.msTeams.tenantId)
    set('MSTEAMS_PLATFORM_CLIENT_SECRET', secrets['logto.azureadConnectorClientSecret'])
    // Agent bots exist only beside the Teams app; all four or none, which resolveMsTeamsAgentBots checks.
    if (values.msTeams.agentBots) {
      set('MSTEAMS_AGENT_BOTS_BLUEPRINT_ID', values.msTeams.agentBots.blueprintId)
      set('MSTEAMS_AGENT_BOTS_BLUEPRINT_SECRET', secrets['msTeams.blueprintClientSecret'])
      set('MSTEAMS_AGENT_BOTS_SUBSCRIPTION_ID', values.msTeams.agentBots.subscriptionId)
      set('MSTEAMS_AGENT_BOTS_RESOURCE_GROUP', values.msTeams.agentBots.resourceGroup)
    }
  }

  // All four or none, which resolveEmailDeployment checks; the daily budget is the operator's to leave unset.
  if (values.email) {
    set('EMAIL_PLATFORM_MAIL_DOMAIN', values.email.mailDomain)
    set('EMAIL_PLATFORM_ACCOUNT_ID', values.email.accountId)
    set('EMAIL_PLATFORM_API_TOKEN', secrets['email.apiToken'])
    set('EMAIL_PLATFORM_INGRESS_SECRET', secrets['email.ingressSecret'])
    if (values.email.dailySendLimit != null) {
      set('EMAIL_PLATFORM_DAILY_SEND_LIMIT', String(values.email.dailySendLimit))
    }
  }

  // Mobile push (mobile-push.md §7.1): a `push` section replaces every startup PUSH_* key; without one they stand.
  if (values.push) {
    for (const key of PUSH_KEYS) delete env[key]
    set('PUSH_MODE', values.push.mode)
    if (values.push.fcm) {
      set('PUSH_FCM_PROJECT_ID', values.push.fcm.projectId)
      set('PUSH_FCM_APP_IDS', values.push.fcm.appIds.join(','))
      set('PUSH_FCM_SERVICE_ACCOUNT', secrets['push.fcm.serviceAccount'])
    }
    if (values.push.apns) {
      set('PUSH_APNS_TEAM_ID', values.push.apns.teamId)
      set('PUSH_APNS_KEY_ID', values.push.apns.keyId)
      set('PUSH_APNS_TOPICS', values.push.apns.topics.join(','))
      set('PUSH_APNS_PRIVATE_KEY', secrets['push.apns.p8'])
    }
  }

  if (values.feishu) {
    set('FEISHU_PLATFORM_APP_ID', values.feishu.loginAppId)
    set('FEISHU_PLATFORM_APP_SECRET', secrets['feishu.loginAppSecret'])
  }
  if (values.lark) {
    set('LARK_PLATFORM_APP_ID', values.lark.loginAppId)
    set('LARK_PLATFORM_APP_SECRET', secrets['lark.loginAppSecret'])
  }

  if (values.logto) {
    set('LOGTO_MGMT_APP_ID', values.logto.managementAppId)
    set('LOGTO_MGMT_APP_SECRET', secrets['logto.managementAppSecret'])
    set('LOGTO_MGMT_RESOURCE', values.logto.managementResource)
    if (values.logto.mattermostConnector) {
      set('MATTERMOST_OAUTH_SERVER_URL', values.logto.mattermostConnector.serverUrl)
    }
  }

  env.PRESET_AGENTS_ENABLED = String(values.features.presetAgentsEnabled)
  return env
}

// Public service origins and provider configuration sent to relays on authentication.
export function relayDeploymentSnapshot(
  deployment: Pick<DeploymentConfigRuntime, 'revision' | 'values' | 'secrets'> | undefined,
  googleChatAnchor: RcGoogleChatAnchor | undefined,
  publicRelayUrl?: string,
  webAppUrl?: string,
  msTeamsAnchor?: RcMsTeamsAnchor,
  msTeamsApp?: RcMsTeamsDeploymentApp,
  googleChatApp?: RcGoogleChatDeploymentApp,
  email?: RcEmailDeployment
): RcDeploymentConfig | undefined {
  if (
    !deployment &&
    !googleChatAnchor &&
    !googleChatApp &&
    !msTeamsAnchor &&
    !msTeamsApp &&
    !email &&
    !publicRelayUrl &&
    !webAppUrl
  )
    return undefined
  const githubWebhookSecret = deployment?.values.github ? deployment.secrets['github.webhookSecret'] : undefined
  return {
    // Zero when nothing came from a stored document.
    revision: deployment?.revision ?? 0,
    ...(githubWebhookSecret ? { githubWebhookSecret } : {}),
    ...(googleChatAnchor ? { googleChatAnchor } : {}),
    ...(googleChatApp ? { googleChatApp } : {}),
    ...(msTeamsAnchor ? { msTeamsAnchor } : {}),
    ...(msTeamsApp ? { msTeamsApp } : {}),
    ...(email ? { email } : {}),
    ...(publicRelayUrl ? { publicRelayUrl } : {}),
    ...(webAppUrl ? { webAppUrl } : {})
  }
}
