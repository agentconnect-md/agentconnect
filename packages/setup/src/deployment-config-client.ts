/** Typed deployment mutations used by the Setup Server provider workflows. */
import {
  DeploymentConfigValuesV1Schema,
  DeploymentSecretPatchSchema,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { z } from 'zod'

export const DeploymentConfigPutSchema = z.strictObject({
  values: DeploymentConfigValuesV1Schema,
  secrets: DeploymentSecretPatchSchema.optional()
})
export type DeploymentConfigPut = z.infer<typeof DeploymentConfigPutSchema>

export interface GithubDeploymentCredentials {
  appId: string
  slug: string
  clientId: string
  clientSecret: string
  privateKeyBase64: string
  webhookSecret?: string
}

type CurrentDeploymentConfig = { values: DeploymentConfigValuesV1 }

type LogtoValues = NonNullable<DeploymentConfigValuesV1['logto']>
type SsoConnectorValues = NonNullable<LogtoValues['ssoConnector']>

/** An SSO connector counts as a sign-in method once it has its identity provider. */
function ssoReady(logto: LogtoValues): boolean {
  const sso = logto.ssoConnector
  return Boolean(sso && (sso.oidc || sso.saml))
}

/** The connector Logto just minted, before the operator has the IdP details. */
export function logtoSsoConnectorCreatedPut(
  current: CurrentDeploymentConfig,
  created: { connectorId: string; protocol: 'oidc' | 'saml'; name: string }
): DeploymentConfigPut {
  const logto = current.values.logto
  if (!logto?.browser) throw new Error('save Logto browser configuration first')
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: {
        ...logto,
        ssoConnector: {
          ...created,
          domains: [],
          memberSource: 'domain',
          memberOrganization: null,
          oidc: null,
          saml: null
        }
      }
    },
    secrets: { 'logto.ssoConnectorClientSecret': null }
  })
}

export interface LogtoSsoConnectorSettings {
  name: string
  domains: string[]
  /** Omitted keeps the saved choice. */
  memberSource?: 'invite' | 'domain'
  /** Omitted keeps the saved organization; null means the deployment's only one. */
  memberOrganization?: string | null
  oidc?: { issuer: string; clientId: string; clientSecret?: string; scope: string; trustUnverifiedEmail: boolean }
  saml?: {
    metadataUrl?: string
    metadata?: string
    attributeMapping?: { id?: string; email?: string; name?: string }
  }
}

/** The IdP details for the created connector; null removes SSO sign-in. */
export function logtoSsoConnectorPut(
  current: CurrentDeploymentConfig,
  settings: LogtoSsoConnectorSettings | null
): DeploymentConfigPut {
  const logto = current.values.logto
  if (!logto?.browser) throw new Error('save Logto browser configuration first')
  if (!settings) {
    if (logto.browser.socialProviders.length === 0) throw new Error('keep at least one sign-in provider configured')
    return DeploymentConfigPutSchema.parse({
      values: { ...current.values, logto: { ...logto, ssoConnector: null } },
      secrets: { 'logto.ssoConnectorClientSecret': null }
    })
  }
  const existing = logto.ssoConnector
  if (!existing) throw new Error('create the SSO connector first')
  const { oidc, saml } = settings
  const memberSource = settings.memberSource ?? existing.memberSource
  const memberOrganization =
    settings.memberOrganization === undefined ? existing.memberOrganization : settings.memberOrganization
  if (existing.protocol === 'oidc' ? !oidc || saml : !saml || oidc) {
    throw new Error(`this connector uses ${existing.protocol.toUpperCase()}; send its settings only`)
  }
  let next: SsoConnectorValues
  if (oidc) {
    const sameClient = existing.oidc?.issuer === oidc.issuer && existing.oidc.clientId === oidc.clientId
    if (!oidc.clientSecret && !sameClient) throw new Error('a new OIDC client requires its client secret')
    const { clientSecret: _secret, ...stored } = oidc
    next = {
      ...existing,
      name: settings.name,
      domains: settings.domains,
      memberSource,
      memberOrganization,
      oidc: stored,
      saml: null
    }
  } else {
    next = {
      ...existing,
      name: settings.name,
      domains: settings.domains,
      memberSource,
      memberOrganization,
      oidc: null,
      saml: {
        metadataUrl: saml?.metadataUrl ?? null,
        metadata: saml?.metadata ?? null,
        attributeMapping: saml?.attributeMapping ?? {}
      }
    }
  }
  return DeploymentConfigPutSchema.parse({
    values: { ...current.values, logto: { ...logto, ssoConnector: next } },
    ...(oidc?.clientSecret ? { secrets: { 'logto.ssoConnectorClientSecret': oidc.clientSecret } } : {})
  })
}

export function githubDeploymentPut(
  current: CurrentDeploymentConfig,
  credentials: GithubDeploymentCredentials,
  options: { webhookEnabled?: boolean; connectLogto?: boolean } = {}
): DeploymentConfigPut {
  const appId = Number(credentials.appId)
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error('GitHub App creation returned an invalid app id')
  const connectLogto = options.connectLogto && current.values.logto
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      github: {
        appId,
        slug: credentials.slug,
        clientId: credentials.clientId,
        webhookEnabled: options.webhookEnabled ?? true
      },
      ...(connectLogto
        ? {
            logto: {
              ...connectLogto,
              browser: connectLogto.browser
                ? {
                    ...connectLogto.browser,
                    socialProviders: [...new Set([...connectLogto.browser.socialProviders, 'github'])]
                  }
                : connectLogto.browser,
              githubConnector: {
                appId,
                slug: credentials.slug,
                clientId: credentials.clientId
              }
            }
          }
        : {})
    },
    secrets: {
      'github.privateKeyB64': credentials.privateKeyBase64,
      ...(credentials.webhookSecret ? { 'github.webhookSecret': credentials.webhookSecret } : {}),
      'github.clientSecret': credentials.clientSecret,
      ...(connectLogto ? { 'logto.githubConnectorClientSecret': credentials.clientSecret } : {})
    }
  })
}

export interface GitlabDeploymentCredentials {
  clientId: string
  /** Omitted keeps the sealed secret; GitLab shows it only once at registration. */
  clientSecret?: string
  /** The instance base URL (§24.1); null or omitted means GitLab.com. */
  baseUrl?: string | null
}

/** Null clears the application. GitLab OAuth applications are registered by hand (§18.3). */
export function gitlabDeploymentPut(
  current: CurrentDeploymentConfig,
  application: GitlabDeploymentCredentials | null
): DeploymentConfigPut {
  if (!application && current.values.logto?.browser?.socialProviders.includes('gitlab')) {
    throw new Error('disable GitLab sign-in before clearing its OAuth application')
  }
  // A different instance is a different application, so its secret is required
  // whenever either half of the identity moves (§24.1).
  const baseUrl = application?.baseUrl ?? null
  const identityChanged =
    application !== null &&
    (current.values.gitlab?.clientId !== application.clientId || (current.values.gitlab?.baseUrl ?? null) !== baseUrl)
  if (application && !application.clientSecret && identityChanged) {
    throw new Error('the GitLab OAuth application secret is required for a new application id or instance')
  }
  const secret = application ? application.clientSecret : null
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      gitlab: application ? { clientId: application.clientId, baseUrl } : null
    },
    ...(secret === undefined ? {} : { secrets: { 'gitlab.clientSecret': secret } })
  })
}

export interface GiteaDeploymentInstance {
  /** The instance base URL (gitea-integration.md §3); null or omitted means gitea.com. */
  baseUrl?: string | null
}

export function logtoGitlabSignInPut(current: CurrentDeploymentConfig, enabled: boolean): DeploymentConfigPut {
  const logto = current.values.logto
  if (!logto?.browser || (enabled && !current.values.gitlab)) {
    throw new Error('save the GitLab application and Logto browser configuration first')
  }
  const socialProviders = enabled
    ? [...new Set([...logto.browser.socialProviders, 'gitlab'])]
    : logto.browser.socialProviders.filter((target) => target !== 'gitlab')
  if (!socialProviders.length && !ssoReady(logto)) throw new Error('keep at least one sign-in provider configured')
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: { ...logto, browser: { ...logto.browser, socialProviders } }
    }
  })
}

/** Null clears the entry. Gitea registers no application, so the instance address is the whole
 *  entry and nothing here is a secret (§3). */
export function giteaDeploymentPut(
  current: CurrentDeploymentConfig,
  instance: GiteaDeploymentInstance | null
): DeploymentConfigPut {
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      gitea: instance ? { baseUrl: instance.baseUrl ?? null } : null
    }
  })
}

export interface LogtoGithubConnectorCredentials {
  appId: string
  slug: string
  clientId: string
  clientSecret: string
}

export interface LocalAuthLogtoBootstrap {
  managementAppId?: string
  managementAppSecret?: string
  managementResource?: string
  socialProvider?: 'github' | 'google' | 'slack'
}

/** Fill the local Logto defaults without replacing existing provider state. */
export function localAuthLogtoPut(
  current: CurrentDeploymentConfig,
  bootstrap: LocalAuthLogtoBootstrap
): DeploymentConfigPut {
  const existing = current.values.logto
  const managementAppId = bootstrap.managementAppId ?? existing?.managementAppId
  if (!managementAppId) throw new Error('Logto Management API application id is required')
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: {
        ...existing,
        managementAppId,
        managementResource:
          bootstrap.managementResource ?? existing?.managementResource ?? 'https://default.logto.app/api',
        browser:
          existing?.browser ??
          ({
            applicationName: 'AgentConnect',
            apiResource: null,
            socialProviders: bootstrap.socialProvider ? [bootstrap.socialProvider] : []
          } as const),
        githubConnector: existing?.githubConnector ?? null,
        ...(existing?.googleConnector ? { googleConnector: existing.googleConnector } : {}),
        ...(existing?.slackConnector ? { slackConnector: existing.slackConnector } : {})
      }
    },
    ...(bootstrap.managementAppSecret
      ? { secrets: { 'logto.managementAppSecret': bootstrap.managementAppSecret } }
      : {})
  })
}

export function logtoGithubConnectorPut(
  current: CurrentDeploymentConfig,
  credentials: LogtoGithubConnectorCredentials
): DeploymentConfigPut {
  if (!current.values.logto) throw new Error('save Logto configuration before creating its GitHub connector App')
  const appId = Number(credentials.appId)
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error('GitHub App creation returned an invalid app id')
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: {
        ...current.values.logto,
        browser: current.values.logto.browser
          ? {
              ...current.values.logto.browser,
              socialProviders: [...new Set([...current.values.logto.browser.socialProviders, 'github'])]
            }
          : current.values.logto.browser,
        githubConnector: {
          appId,
          slug: credentials.slug,
          clientId: credentials.clientId
        }
      }
    },
    secrets: { 'logto.githubConnectorClientSecret': credentials.clientSecret }
  })
}

export interface SlackDeploymentCredentials {
  appId: string
  clientId: string
  clientSecret: string
  signingSecret: string
}

export function slackDeploymentPut(
  current: CurrentDeploymentConfig,
  credentials: SlackDeploymentCredentials,
  connectLogto = false
): DeploymentConfigPut {
  const logto = connectLogto && current.values.logto
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      slack: {
        appId: credentials.appId,
        clientId: credentials.clientId
      },
      ...(logto
        ? {
            logto: {
              ...logto,
              browser: logto.browser
                ? {
                    ...logto.browser,
                    socialProviders: [...new Set([...logto.browser.socialProviders, 'slack'])]
                  }
                : logto.browser,
              slackConnector: {
                appId: credentials.appId,
                clientId: credentials.clientId
              }
            }
          }
        : {})
    },
    secrets: {
      'slack.clientSecret': credentials.clientSecret,
      'slack.signingSecret': credentials.signingSecret
    }
  })
}

export interface LinearDeploymentCredentials {
  clientId: string
  /** Omitted keeps the sealed secret; Linear shows each value only once. */
  clientSecret?: string
  signingSecret?: string
}

/** Null clears the application. Linear OAuth applications are registered by hand (§7.1). */
export function linearDeploymentPut(
  current: CurrentDeploymentConfig,
  application: LinearDeploymentCredentials | null
): DeploymentConfigPut {
  // A different client id is a different application, so both of its write-only
  // secrets must arrive with it — the store would otherwise keep the old app's.
  const identityChanged = application !== null && current.values.linear?.clientId !== application.clientId
  if (application && identityChanged && !(application.clientSecret && application.signingSecret)) {
    throw new Error('a new Linear application id requires both its client secret and its webhook signing secret')
  }
  const secrets = application
    ? {
        ...(application.clientSecret ? { 'linear.clientSecret': application.clientSecret } : {}),
        ...(application.signingSecret ? { 'linear.signingSecret': application.signingSecret } : {})
      }
    : { 'linear.clientSecret': null, 'linear.signingSecret': null }
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      linear: application ? { clientId: application.clientId } : null
    },
    ...(Object.keys(secrets).length > 0 ? { secrets } : {})
  })
}

export interface GoogleChatDeploymentApp {
  projectId: string
  projectNumber: string
  /** Validated key JSON; omitted keeps the sealed key, which only the same project may reuse. */
  serviceAccountKey?: string
}

/** Null clears the app. Google Chat apps are configured by hand in Google Cloud Console (google-chat-integration.md §3). */
export function googleChatDeploymentPut(
  current: CurrentDeploymentConfig,
  app: GoogleChatDeploymentApp | null
): DeploymentConfigPut {
  if (app && !app.serviceAccountKey && current.values.googleChat?.projectId !== app.projectId) {
    throw new Error('a new Google Cloud project requires its service-account key')
  }
  const secret = app ? app.serviceAccountKey : null
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      googleChat: app ? { projectId: app.projectId, projectNumber: app.projectNumber } : null
    },
    ...(secret === undefined ? {} : { secrets: { 'googleChat.serviceAccountKey': secret } })
  })
}

export interface PushDeploymentInput {
  projectId: string
  appIds: string[]
  /** Validated service-account JSON; omitted keeps the sealed key, which only the same project may reuse. */
  serviceAccount?: string
}

type PushValues = NonNullable<DeploymentConfigValuesV1['push']>

/** Replace one provider of the push section; push turns off when neither provider is left (mobile-push.md §7.1). */
function pushWith(current: CurrentDeploymentConfig, change: Pick<PushValues, 'fcm'> | Pick<PushValues, 'apns'>) {
  const previous = current.values.push
  const fcm = 'fcm' in change ? change.fcm : previous?.fcm
  const apns = 'apns' in change ? change.apns : previous?.apns
  return fcm || apns ? { mode: 'direct' as const, ...(fcm ? { fcm } : {}), ...(apns ? { apns } : {}) } : null
}

/** Null removes the Firebase project and drops its key; a project turns on `direct` beside any APNs key. */
export function pushDeploymentPut(
  current: CurrentDeploymentConfig,
  push: PushDeploymentInput | null
): DeploymentConfigPut {
  if (push && !push.serviceAccount && current.values.push?.fcm?.projectId !== push.projectId) {
    throw new Error('a new Firebase project requires its service-account key')
  }
  const secret = push ? push.serviceAccount : null
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      push: pushWith(current, { fcm: push ? { projectId: push.projectId, appIds: push.appIds } : null })
    },
    ...(secret === undefined ? {} : { secrets: { 'push.fcm.serviceAccount': secret } })
  })
}

export interface ApnsDeploymentInput {
  teamId: string
  keyId: string
  topics: string[]
  /** The checked `.p8` PEM; omitted keeps the sealed key, which only the same team and key id may reuse. */
  privateKey?: string
}

/** Null removes the APNs key; a key turns on `direct` beside any Firebase project. */
export function apnsDeploymentPut(
  current: CurrentDeploymentConfig,
  apns: ApnsDeploymentInput | null
): DeploymentConfigPut {
  const previous = current.values.push?.apns
  if (apns && !apns.privateKey && (previous?.teamId !== apns.teamId || previous?.keyId !== apns.keyId)) {
    throw new Error('a new APNs key requires its .p8 file')
  }
  const secret = apns ? apns.privateKey : null
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      push: pushWith(current, { apns: apns ? { teamId: apns.teamId, keyId: apns.keyId, topics: apns.topics } : null })
    },
    ...(secret === undefined ? {} : { secrets: { 'push.apns.p8': secret } })
  })
}

export interface EmailDeploymentInput {
  mailDomain: string
  accountId: string
  /** The deployment-wide daily send budget; null or omitted leaves it unset. */
  dailySendLimit?: number | null
  /** A checked sending token; omitted keeps the sealed one, which only the same account may reuse. */
  apiToken?: string
  /** A newly generated ingress secret; omitted keeps the stored one. */
  ingressSecret?: string
}

/** Null clears Email and both of its secrets (email-integration.md §7). */
export function emailDeploymentPut(
  current: CurrentDeploymentConfig,
  email: EmailDeploymentInput | null
): DeploymentConfigPut {
  if (email && !email.apiToken && current.values.email?.accountId !== email.accountId.trim().toLowerCase()) {
    throw new Error('a new Cloudflare account requires its API token')
  }
  const secrets = email
    ? {
        ...(email.apiToken ? { 'email.apiToken': email.apiToken } : {}),
        ...(email.ingressSecret ? { 'email.ingressSecret': email.ingressSecret } : {})
      }
    : { 'email.apiToken': null, 'email.ingressSecret': null }
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      email: email
        ? {
            mailDomain: email.mailDomain,
            accountId: email.accountId,
            ...(email.dailySendLimit != null ? { dailySendLimit: email.dailySendLimit } : {})
          }
        : null
    },
    ...(Object.keys(secrets).length > 0 ? { secrets } : {})
  })
}

export interface EmailSignInDeploymentInput {
  allowedDomains: string[]
  /** Also send a link to a domain hosted at a listed business mail service. */
  allowHostedMail?: boolean
  dailySendLimit?: number
  addressDailyLimit?: number
  addressSourceDailyLimit?: number
  addressTenMinuteLimit?: number
  sourceTenMinuteLimit?: number
  /** The Turnstile site a request for a link must pass; null or omitted asks for none. */
  turnstileSiteKey?: string | null
  /** The site's secret key; omitted keeps the sealed one, which only the same site may reuse. */
  turnstileSecretKey?: string
  /** Whether a secret key is sealed now. */
  secretSealed: boolean
}

/** Null turns sign-in links off and clears the Turnstile secret (email-link-sign-in.md §4). */
export function emailSignInDeploymentPut(
  current: CurrentDeploymentConfig,
  emailSignIn: EmailSignInDeploymentInput | null
): DeploymentConfigPut {
  const siteKey = emailSignIn?.turnstileSiteKey?.trim() || null
  if (
    siteKey &&
    !emailSignIn?.turnstileSecretKey &&
    (!emailSignIn?.secretSealed || current.values.emailSignIn?.turnstileSiteKey !== siteKey)
  ) {
    throw new Error('a new Turnstile site requires its secret key')
  }
  const secrets = siteKey
    ? emailSignIn?.turnstileSecretKey
      ? { 'emailSignIn.turnstileSecretKey': emailSignIn.turnstileSecretKey }
      : {}
    : { 'emailSignIn.turnstileSecretKey': null }
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      emailSignIn: emailSignIn
        ? {
            allowedDomains: emailSignIn.allowedDomains,
            allowHostedMail: emailSignIn.allowHostedMail === true,
            ...(emailSignIn.dailySendLimit != null ? { dailySendLimit: emailSignIn.dailySendLimit } : {}),
            ...(emailSignIn.addressDailyLimit != null ? { addressDailyLimit: emailSignIn.addressDailyLimit } : {}),
            ...(emailSignIn.addressSourceDailyLimit != null
              ? { addressSourceDailyLimit: emailSignIn.addressSourceDailyLimit }
              : {}),
            ...(emailSignIn.addressTenMinuteLimit != null
              ? { addressTenMinuteLimit: emailSignIn.addressTenMinuteLimit }
              : {}),
            ...(emailSignIn.sourceTenMinuteLimit != null
              ? { sourceTenMinuteLimit: emailSignIn.sourceTenMinuteLimit }
              : {}),
            ...(siteKey ? { turnstileSiteKey: siteKey } : {})
          }
        : null
    },
    ...(Object.keys(secrets).length > 0 ? { secrets } : {})
  })
}

export interface LogtoOAuthClientCredentials {
  clientId: string
  clientSecret?: string
}

/** `teamsTenantId` is Microsoft's alone: a home tenant makes the sign-in app the Teams app too, null turns that off, omitted keeps it. */
export function logtoLoginAppPut(
  current: CurrentDeploymentConfig,
  provider: 'telegram' | 'discord' | 'azuread',
  credentials: LogtoOAuthClientCredentials | null,
  teamsTenantId?: string | null
): DeploymentConfigPut {
  const logto = current.values.logto
  if (!logto?.browser) throw new Error('save Logto browser configuration first')
  const key = `${provider}Connector` as const
  if (credentials && !credentials.clientSecret && logto[key]?.clientId !== credentials.clientId) {
    throw new Error('a new login application requires its client secret')
  }
  const socialProviders = credentials
    ? [...new Set([...logto.browser.socialProviders, provider])]
    : logto.browser.socialProviders.filter((target) => target !== provider)
  if (!credentials && socialProviders.length === 0 && !ssoReady(logto)) {
    throw new Error('keep at least one sign-in provider configured')
  }
  const secret = credentials ? credentials.clientSecret : null
  // Clearing Microsoft sign-in also stops the Teams app it is.
  const teams = provider !== 'azuread' ? undefined : credentials ? teamsTenantId : null
  // Agent bots belong to one app in one home tenant: they stay while both do, and go with either.
  const previous = current.values.msTeams
  const sameApp = Boolean(credentials) && logto[key]?.clientId === credentials?.clientId
  const agentBots = teams && sameApp && previous?.tenantId === teams.toLowerCase() ? previous.agentBots : undefined
  const dropsAgentBots = teams !== undefined && Boolean(previous?.agentBots) && !agentBots
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      ...(teams === undefined
        ? {}
        : { msTeams: teams ? { tenantId: teams, ...(agentBots ? { agentBots } : {}) } : null }),
      logto: {
        ...logto,
        browser: { ...logto.browser, socialProviders },
        [key]: credentials ? { clientId: credentials.clientId } : null
      }
    },
    ...(secret === undefined && !dropsAgentBots
      ? {}
      : {
          secrets: {
            ...(secret === undefined ? {} : { [`logto.${provider}ConnectorClientSecret`]: secret }),
            ...(dropsAgentBots ? { 'msTeams.blueprintClientSecret': null } : {})
          }
        })
  })
}

export interface MsTeamsAgentBotsInput {
  blueprintId: string
  subscriptionId: string
  resourceGroup: string
  /** Omitted keeps the stored secret, which only the same blueprint may. */
  clientSecret?: string
}

/** Null turns agent bots off and clears the blueprint's secret; they exist only beside the Teams app (teams-integration.md §8.6.3). */
export function msTeamsAgentBotsPut(
  current: CurrentDeploymentConfig,
  agentBots: MsTeamsAgentBotsInput | null
): DeploymentConfigPut {
  const teams = current.values.msTeams
  if (!teams) throw new Error('configure the Teams app before its agent bots')
  if (agentBots && !agentBots.clientSecret && teams.agentBots?.blueprintId !== agentBots.blueprintId.toLowerCase()) {
    throw new Error('a new blueprint requires its client secret')
  }
  const secret = agentBots ? agentBots.clientSecret : null
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      msTeams: {
        tenantId: teams.tenantId,
        agentBots: agentBots
          ? {
              blueprintId: agentBots.blueprintId,
              subscriptionId: agentBots.subscriptionId,
              resourceGroup: agentBots.resourceGroup
            }
          : null
      }
    },
    ...(secret === undefined ? {} : { secrets: { 'msTeams.blueprintClientSecret': secret } })
  })
}

export function logtoGoogleConnectorPut(
  current: CurrentDeploymentConfig,
  credentials: LogtoOAuthClientCredentials
): DeploymentConfigPut {
  if (!current.values.logto) throw new Error('save Logto configuration before configuring its Google connector')
  if (!credentials.clientSecret && current.values.logto.googleConnector?.clientId !== credentials.clientId) {
    throw new Error('Google OAuth client secret is required for a new client id')
  }
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: {
        ...current.values.logto,
        browser: current.values.logto.browser
          ? {
              ...current.values.logto.browser,
              socialProviders: [...new Set([...current.values.logto.browser.socialProviders, 'google'])]
            }
          : current.values.logto.browser,
        googleConnector: {
          clientId: credentials.clientId
        }
      }
    },
    ...(credentials.clientSecret ? { secrets: { 'logto.googleConnectorClientSecret': credentials.clientSecret } } : {})
  })
}

export interface LogtoMattermostConnectorInput {
  serverUrl: string
  clientId: string
  clientSecret?: string
}

/** Add, update, or clear Logto's Mattermost oauth2 sign-in connector and `socialProviders` entry. */
export function logtoMattermostConnectorPut(
  current: CurrentDeploymentConfig,
  mattermost: LogtoMattermostConnectorInput | null
): DeploymentConfigPut {
  const logto = current.values.logto
  if (!logto?.browser) throw new Error('save Logto browser configuration first')
  if (mattermost) {
    const serverUrl = mattermost.serverUrl.trim().replace(/\/+$/, '')
    const clientId = mattermost.clientId.trim()
    const existing = logto.mattermostConnector
    const existingUrl = existing?.serverUrl.replace(/\/+$/, '')
    const identityChanged = existing?.clientId !== clientId || existingUrl !== serverUrl
    if (!mattermost.clientSecret && identityChanged) {
      throw new Error('Mattermost OAuth client secret is required when server URL or client ID changes')
    }
    const socialProviders = [...new Set([...logto.browser.socialProviders, 'mattermost'])]
    return DeploymentConfigPutSchema.parse({
      values: {
        ...current.values,
        logto: {
          ...logto,
          browser: { ...logto.browser, socialProviders },
          mattermostConnector: { serverUrl, clientId }
        }
      },
      ...(mattermost.clientSecret
        ? { secrets: { 'logto.mattermostConnectorClientSecret': mattermost.clientSecret } }
        : {})
    })
  }
  const socialProviders = logto.browser.socialProviders.filter((target) => target !== 'mattermost')
  if (socialProviders.length === 0 && !ssoReady(logto)) {
    throw new Error('keep at least one sign-in provider configured')
  }
  return DeploymentConfigPutSchema.parse({
    values: {
      ...current.values,
      logto: {
        ...logto,
        browser: { ...logto.browser, socialProviders },
        mattermostConnector: null
      }
    },
    secrets: { 'logto.mattermostConnectorClientSecret': null }
  })
}
