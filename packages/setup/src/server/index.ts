import { randomBytes } from 'node:crypto'
import type { lookup as dnsLookup } from 'node:dns'
import { isDeepStrictEqual } from 'node:util'
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions
} from 'fastify'
import { z } from 'zod'
import { loadLicense, registerLicense, type SetupLicense } from './license.js'
import {
  OfficialFeishuRegistrationProvider,
  type FeishuRegistrationProvider
} from '@agentconnect.md/control-plane/feishu-registration-provider'
import { createFeishuAppSetupAuditor, type FeishuAppSetupAuditor } from '@agentconnect.md/control-plane/feishu-identity'
import { createSlackConfigApi, type SlackConfigApi } from '@agentconnect.md/control-plane/slack-config-api'
import { checkGoogleChatApp, probeFailureIsConnectivity } from '@agentconnect.md/control-plane/google-chat-credential'
import { checkFcmServiceAccount, mintFcmAccessToken } from '@agentconnect.md/control-plane/push-credential'
import { checkApnsKey } from '@agentconnect.md/control-plane/push-apns-credential'
import {
  DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
  DEPLOYMENT_CONFIG_SCHEMA_VERSION,
  DEPLOYMENT_SECRET_KEYS,
  DeploymentConfigConflictError,
  DeploymentConfigGiteaBaseUrlLockedError,
  DeploymentConfigGitlabBaseUrlLockedError,
  DeploymentConfigMissingSecretsError,
  DeploymentConfigSecretRefreshRequiredError,
  DeploymentConfigValuesV1Schema,
  DeploymentSecretPatchSchema,
  deploymentAdminClaimKey,
  openDeploymentConfigStore,
  type DeploymentConfigAdmin,
  type DeploymentConfigRuntime,
  type DeploymentConfigStore,
  type DeploymentOrganizations,
  type DeploymentPushStatus,
  type DeploymentConfigValuesV1
} from '@agentconnect.md/control-plane/deployment-config-store'
import { loadDeploymentEnvironment } from '../deployment-environment.js'
import {
  LOGTO_GITHUB_CONNECTOR_ID,
  LOGTO_GITLAB_CONNECTOR_ID,
  LOGTO_GOOGLE_CONNECTOR_ID,
  LOGTO_MATTERMOST_CONNECTOR_ID,
  LOGTO_SLACK_CONNECTOR_ID,
  LOGTO_LOGIN_APPS
} from '../logto-connectors.js'
import {
  githubDeploymentPut,
  giteaDeploymentPut,
  gitlabDeploymentPut,
  emailDeploymentPut,
  emailSignInDeploymentPut,
  googleChatDeploymentPut,
  linearDeploymentPut,
  pushDeploymentPut,
  apnsDeploymentPut,
  localAuthLogtoPut,
  logtoGoogleConnectorPut,
  logtoLoginAppPut,
  msTeamsAgentBotsPut,
  logtoGithubConnectorPut,
  logtoGitlabSignInPut,
  logtoSsoConnectorCreatedPut,
  logtoSsoConnectorPut,
  slackDeploymentPut
} from '../deployment-config-client.js'
import {
  auditGithubApp,
  buildGithubAppManifest,
  convertGithubManifest,
  githubConfiguredUrls,
  githubManifestRegistrationUrl
} from '../github-app.js'
import { gitlabConfiguredUrls } from '../gitlab-app.js'
import { GITLAB_DEFAULT_BASE_URL, normalizeGitlabBaseUrl } from '@agentconnect.md/control-plane/gitlab-config'
import { probeBlocksSave, probeGitlabInstance } from '../gitlab-probe.js'
import { probeBlocksSave as giteaProbeBlocksSave, probeGiteaInstance } from '../gitea-probe.js'
import { probeMattermostBlocksSave, probeMattermostInstance } from '../mattermost-probe.js'
import { linearConfiguredUrls } from '../linear-app.js'
import { googleChatConfiguredUrls } from '../google-chat-app.js'
import { msTeamsConfiguredUrls } from '../msteams-app.js'
import { emailConfiguredUrls } from '../email-app.js'
import { probeEmailSendingToken } from '../email-probe.js'
import { probeTurnstileSecret } from '../turnstile-probe.js'
import { azureDevOpsConfiguredUrls } from '../azure-devops-app.js'
import { verifyMsTeamsApp } from '@agentconnect.md/control-plane/msteams-credential'
import {
  MsTeamsAgentBotClient,
  MsTeamsAgentBotError,
  MsTeamsBlueprintIncomplete,
  checkMsTeamsAgentBotsAzure,
  createMsTeamsBlueprint,
  type MsTeamsAgentBotsCheck
} from '@agentconnect.md/control-plane/msteams-agent-bots'
import {
  auditSlackManifest,
  buildSlackDeploymentManifest,
  diffSlackManifest,
  reconcileSlackManifest,
  requireProviderAppEndpoints,
  slackConfiguredUrls
} from '../slack-app.js'
import type { ProviderAppConfig } from '../provider-app.js'
import {
  SetupAuthError,
  SetupAuthenticator,
  urlAtOrigin,
  type SetupOidcConfig,
  type SetupPrincipal,
  type VerifyOidcToken
} from './auth.js'
import { loadSetupServerProcessConfig } from './config.js'
import { SETUP_HTML } from './html.js'
import { startupPushOf, type StartupPush } from '../startup-push.js'
import {
  LogtoAdminClaimClient,
  LogtoManagementError,
  type LogtoManagementConfig,
  type LogtoEmailSignInInspection,
  type LogtoNamedConnector,
  type LogtoSetupDesired,
  type LogtoSsoDesired
} from './logto-management.js'

const PutDeploymentConfigBody = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  values: DeploymentConfigValuesV1Schema,
  secrets: DeploymentSecretPatchSchema.optional()
})

const ManagementApiResourceSchema = z
  .string()
  .trim()
  .pipe(DeploymentConfigValuesV1Schema.shape.logto.unwrap().shape.managementResource)

const BootstrapLogtoBody = z.strictObject({
  managementAppId: z.string().trim().min(1).max(200),
  managementAppSecret: z.string().min(1).max(10_000),
  managementResource: ManagementApiResourceSchema.optional(),
  socialProvider: z.enum(['github', 'google', 'slack']).optional()
})

const GithubOwnerSchema = z.discriminatedUnion('owner', [
  z.strictObject({ owner: z.literal('personal'), organization: z.null().optional() }),
  z.strictObject({
    owner: z.literal('organization'),
    organization: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
  })
])

const CreateGithubStartBody = z.strictObject({
  purpose: z.literal('deployment'),
  name: z.string().trim().min(1).max(100),
  ownership: GithubOwnerSchema,
  connectLogto: z.boolean().optional().default(false)
})

const CreateSlackBody = z.strictObject({
  name: z.string().trim().min(1).max(80),
  configToken: z.string().trim().min(1).max(10_000),
  connectLogto: z.boolean().optional().default(false)
})

const ConfigureGitlabBody = z.strictObject({
  application: z
    .strictObject({
      clientId: z.string().trim().min(1).max(500),
      clientSecret: z.string().min(1).max(10_000).optional(),
      /** Empty or absent means GitLab.com — the default value of the axis (§24.1). */
      baseUrl: z.string().trim().max(500).nullable().optional()
    })
    .nullable()
})

const ConfigureGiteaBody = z.strictObject({
  instance: z
    .strictObject({
      /** Empty or absent means gitea.com — the default value of the axis (gitea-integration.md §3). */
      baseUrl: z.string().trim().max(500).nullable().optional()
    })
    .nullable()
})

const ConfigureLinearBody = z.strictObject({
  application: z
    .strictObject({
      clientId: z.string().trim().min(1).max(500),
      clientSecret: z.string().min(1).max(10_000).optional(),
      signingSecret: z.string().min(1).max(10_000).optional()
    })
    .nullable()
})

// Mobile push through the deployment's own Firebase project (mobile-push.md §7.1); null turns push off.
const ConfigurePushBody = z.strictObject({
  push: z
    .strictObject({
      projectId: z.string().trim().min(1).max(100),
      appIds: z.array(z.string().trim().min(1).max(255)).min(1).max(20),
      /** The downloaded key file's JSON; omitted re-validates the stored key of the same project. */
      serviceAccount: z.string().trim().min(1).max(20_000).optional()
    })
    .nullable()
})

// Mobile push to iOS through the deployment's own APNs auth key (mobile-push.md §7.1); null removes it.
const ConfigureApnsBody = z.strictObject({
  apns: z
    .strictObject({
      teamId: z.string().trim().min(1).max(20),
      keyId: z.string().trim().min(1).max(20),
      topics: z.array(z.string().trim().min(1).max(255)).min(1).max(20),
      /** The downloaded `.p8` file's text; omitted re-validates the stored key of the same team and key id. */
      privateKey: z.string().trim().min(1).max(10_000).optional()
    })
    .nullable()
})

const ConfigureGoogleChatBody = z.strictObject({
  application: z
    .strictObject({
      projectId: z.string().trim().min(1).max(100),
      /** Optional cross-check; the stored number is the one resolved from the key's own project. */
      projectNumber: z.string().trim().min(1).max(40).optional(),
      /** The downloaded key file's JSON; omitted re-validates the stored key of the same project. */
      serviceAccountKey: z.string().trim().min(1).max(20_000).optional()
    })
    .nullable()
})

const ConfigureEmailSignInBody = z.strictObject({
  emailSignIn: z
    .strictObject({
      allowedDomains: z.array(z.string().trim().min(1).max(253)).min(1).max(500),
      /** Also send a link to a domain hosted at a listed business mail service; omitted means no. */
      allowHostedMail: z.boolean().optional(),
      dailySendLimit: z.number().int().positive().max(10_000_000).optional(),
      addressDailyLimit: z.number().int().positive().max(10_000).optional(),
      addressSourceDailyLimit: z.number().int().positive().max(10_000).optional(),
      addressTenMinuteLimit: z.number().int().positive().max(10_000).optional(),
      sourceTenMinuteLimit: z.number().int().positive().max(10_000).optional(),
      /** The Turnstile site a request for a link must pass; null or omitted asks for none. */
      turnstileSiteKey: z.string().trim().min(1).max(128).nullable().optional(),
      /** The site's secret key; omitted keeps the stored one of the same site. */
      turnstileSecretKey: z.string().trim().min(1).max(1024).optional()
    })
    .nullable()
})

const ConfigureEmailBody = z.strictObject({
  email: z
    .strictObject({
      mailDomain: z.string().trim().min(1).max(253),
      accountId: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{32}$/),
      /** The token that may send; omitted re-checks the stored token of the same account. */
      apiToken: z.string().trim().min(1).max(10_000).optional(),
      /** The deployment-wide daily send budget; null or omitted leaves it unset. */
      dailySendLimit: z.number().int().positive().max(10_000_000).nullable().optional(),
      /** Replace the ingress secret; the Worker must then be given the new one. */
      rotateIngressSecret: z.boolean().optional()
    })
    .nullable()
})

const ConfigureGoogleBody = z.strictObject({
  clientId: z.string().trim().min(1).max(500),
  clientSecret: z.string().min(1).max(10_000).optional()
})

const SsoProtocol = z.enum(['oidc', 'saml'])
const SsoName = z.string().trim().min(1).max(64)

const CreateSsoBody = z.strictObject({ protocol: SsoProtocol, name: SsoName })

const ConfigureSsoBody = z.strictObject({
  connector: z
    .strictObject({
      name: SsoName,
      domains: z.array(z.string().trim().min(1).max(253)).max(50).default([]),
      memberSource: z.enum(['invite', 'domain']).optional(),
      memberOrganization: z.string().trim().min(1).max(200).nullable().optional(),
      oidc: z
        .strictObject({
          issuer: z.string().trim().min(1).max(2_000),
          clientId: z.string().trim().min(1).max(500),
          clientSecret: z.string().min(1).max(10_000).optional(),
          scope: z.string().trim().max(500).default(''),
          trustUnverifiedEmail: z.boolean()
        })
        .optional(),
      saml: z
        .strictObject({
          metadataUrl: z.string().trim().min(1).max(2_000).optional(),
          metadata: z.string().trim().min(1).max(200_000).optional(),
          attributeMapping: z
            .strictObject({
              id: z.string().trim().min(1).max(500).optional(),
              email: z.string().trim().min(1).max(500).optional(),
              name: z.string().trim().min(1).max(500).optional()
            })
            .optional()
        })
        .optional()
    })
    .nullable()
})

const LoginAppProvider = z.enum(['telegram', 'discord', 'azuread'])
const ConfigureLoginAppBody = z.strictObject({
  application: ConfigureGoogleBody.nullable(),
  /** Microsoft only: the app's home tenant makes it the deployment's Teams app too; null turns that off. */
  teamsTenantId: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'must be a GUID')
    .transform((value) => value.toLowerCase())
    .nullable()
    .optional()
})

const Guid = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'must be a GUID')
  .transform((value) => value.toLowerCase())
const AzureBotsTarget = {
  subscriptionId: Guid,
  resourceGroup: z
    .string()
    .trim()
    .regex(/^[-\w.()]{0,89}[-\w()]$/, 'must be an Azure resource group name')
}
const ConfigureMsTeamsAgentBotsBody = z.strictObject({
  agentBots: z
    .strictObject({ blueprintId: Guid, clientSecret: z.string().min(1).optional(), ...AzureBotsTarget })
    .nullable()
})
const CreateMsTeamsBlueprintBody = z.strictObject({
  /** The operator's Microsoft Entra user, as a user principal name or object ID: the blueprint's owner and sponsor. */
  operator: z.string().trim().min(1).max(256),
  ...AzureBotsTarget
})

/** What each failed check tells the operator to do; Microsoft's own text is never relayed. */
const MSTEAMS_AGENT_BOTS_PROBLEMS: Record<Exclude<MsTeamsAgentBotsCheck, { ok: true }>['reason'], string> = {
  blueprint_credentials:
    'Microsoft Entra refused the blueprint ID with this secret, or its home tenant has no principal for it. Check the blueprint’s Application (client) ID and paste a current client secret Value.',
  blueprint_single_tenant:
    'This blueprint is open to one organization only. Set its supported account types to accounts in any organizational directory, then save again.',
  azure_credentials:
    'Microsoft Entra issued the Teams application no Azure token. Check the application’s client secret in the Microsoft sign-in settings above.',
  resource_group:
    'Azure does not show this resource group to the Teams application. Check the subscription ID and the group’s name, and assign the application’s service principal the Contributor role on the group.',
  provider_unregistered:
    'The Microsoft.BotService resource provider is not registered on this subscription. Register it, then save again.',
  unavailable: 'AgentConnect could not reach Microsoft to check these settings. Try again in a moment.'
}

const RegionalLoginAppBody = z
  .strictObject({
    appId: z.string().trim().min(1).max(500),
    appSecret: z.string().min(1).max(10_000).optional()
  })
  .nullable()

const ConfigureRegionalLoginAppBody = z.strictObject({
  region: z.enum(['feishu', 'lark']),
  app: RegionalLoginAppBody
})

const CreateRegionalLoginAppBody = z.strictObject({
  region: z.enum(['feishu', 'lark']),
  name: z.string().trim().min(1).max(100)
})

const CheckSlackBody = z.strictObject({
  configToken: z.string().trim().min(1).max(10_000)
})

const CheckMattermostBody = z.strictObject({
  serverUrl: z.string().trim().min(1).max(2_000).optional()
})

const ReconcileLogtoBody = z.strictObject({
  refreshConnectorSecrets: z.boolean().optional().default(false)
})

interface OidcDiscovery {
  authorizationEndpoint: string
  tokenEndpoint: string
}

export interface SetupServerDeps {
  store: DeploymentConfigStore
  license?: SetupLicense
  /** The organizations the SSO connector's new members may join; absent lists none. */
  organizations?: DeploymentOrganizations
  /** How the Control Plane reports each push provider; absent reports none. */
  pushStatus?: DeploymentPushStatus
  publicUrl: string
  fetch?: typeof fetch
  /** Optional DNS lookup override for testing default SSRF-pinned Mattermost probing without deps.fetch. */
  mattermostLookup?: typeof dnsLookup
  /** The wait between tries while a new blueprint settles; tests pass one that does not sleep. */
  msTeamsBlueprintWait?: (ms: number) => Promise<void>
  verifyOidcToken?: VerifyOidcToken
  makeLogtoClaimClient?: (config: LogtoManagementConfig) => Pick<LogtoAdminClaimClient, 'assignAdmin'>
  makeLogtoCheckClient?: (
    config: LogtoManagementConfig
  ) => Pick<LogtoAdminClaimClient, 'verifyClientCredentials' | 'inspectAdminRole' | 'inspectSetup'> &
    Partial<Pick<LogtoAdminClaimClient, 'inspectEmailSignIn'>>
  makeLogtoSetupClient?: (
    config: LogtoManagementConfig
  ) => Pick<LogtoAdminClaimClient, 'reconcileSetup' | 'createSsoConnector' | 'deleteManagedSsoConnectors'>
  feishuRegistrationProvider?: Pick<FeishuRegistrationProvider, 'begin' | 'poll'>
  auditFeishuAppSetup?: FeishuAppSetupAuditor
  slackConfigApi?: Pick<SlackConfigApi, 'createApp' | 'exportApp' | 'updateApp'>
  localAuthBootstrap?: {
    issuer: string
    managementEndpoint?: string
    adminEndpoint?: string
    services: { web: string; controlPlane: string; relay: string }
  }
  now?: () => Date
  /** Container-only: the browser origin is loopback and no public route reaches this process. */
  allowContainerLoopbackProxy?: boolean
  /** The push the chart hands the Control Plane as PUSH_* variables, in force while the document has no `push` section. */
  startupPush?: StartupPush | null
}

export type SetupServerOptions = FastifyServerOptions

function problem(reply: FastifyReply, statusCode: number, message: string, code?: string): FastifyReply {
  return reply.code(statusCode).send({
    error:
      statusCode === 400
        ? 'Bad Request'
        : statusCode === 401
          ? 'Unauthorized'
          : statusCode === 403
            ? 'Forbidden'
            : statusCode === 409
              ? 'Conflict'
              : statusCode === 502
                ? 'Bad Gateway'
                : statusCode === 503
                  ? 'Service Unavailable'
                  : 'Internal Server Error',
    statusCode,
    message,
    ...(code ? { code } : {})
  })
}

function isLoopbackHostname(raw: string): boolean {
  const hostname = raw
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
}

function isLocalRequest(publicUrl: string, allowContainerLoopbackProxy: boolean, request: FastifyRequest): boolean {
  const advertisedLocal = isLoopbackHostname(new URL(publicUrl).hostname)
  const directLoopback = isLoopbackHostname(request.ip)
  return advertisedLocal && isLoopbackHostname(request.hostname) && (directLoopback || allowContainerLoopbackProxy)
}

function localOnly(publicUrl: string, allowContainerLoopbackProxy = false) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // Direct use requires a loopback peer. An isolated container may explicitly
    // accept its local port-forward proxy because that rewrites the peer address.
    if (!isLocalRequest(publicUrl, allowContainerLoopbackProxy, request)) {
      void problem(reply, 403, 'deployment bootstrap is available on loopback only', 'LOOPBACK_REQUIRED')
    }
  }
}

function toStatus(record: DeploymentConfigAdmin | null) {
  const secrets = record
    ? record.secrets.map((secret) => ({
        ...secret,
        updatedAt: secret.updatedAt?.toISOString() ?? null
      }))
    : DEPLOYMENT_SECRET_KEYS.map((key) => ({ key, configured: false, fingerprint: null, updatedAt: null }))
  return {
    configured: record !== null,
    schemaVersion: DEPLOYMENT_CONFIG_SCHEMA_VERSION,
    revision: record?.revision ?? 0,
    values: record?.values ?? DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1,
    secrets,
    updatedAt: record?.updatedAt.toISOString() ?? null
  }
}

function oidcOf(record: DeploymentConfigAdmin | null, issuer: string, upstream?: string): SetupOidcConfig | null {
  const auth = record?.values.auth
  // Logto emits the `roles` scope into the ID token. Setup Server therefore
  // validates that token against the browser application's client id. The CP
  // continues to validate API access tokens against auth.audience separately.
  return auth?.mode === 'oidc'
    ? { issuer, ...(upstream ? { upstream } : {}), audience: auth.browserClient.appId }
    : null
}

function authFailure(reply: FastifyReply, error: SetupAuthError): FastifyReply {
  return problem(reply, error.statusCode, error.message, error.code)
}

interface CheckFinding {
  id: string
  status: 'pass' | 'fail' | 'unknown'
  message: string
  diff?: Array<{ field: string; current: unknown; expected: unknown }>
}

function checkReport(findings: CheckFinding[], now: () => Date) {
  const pass = findings.filter((finding) => finding.status === 'pass').length
  const fail = findings.filter((finding) => finding.status === 'fail').length
  return {
    schemaVersion: '1' as const,
    checkedAt: now().toISOString(),
    findings,
    summary: { pass, fail, unknown: findings.length - pass - fail }
  }
}

function logtoUpstreamStatus(error: unknown): 'fail' | 'unknown' {
  if (error instanceof LogtoManagementError && error.code !== 'LOGTO_UNAVAILABLE') return 'fail'
  const status = error instanceof LogtoManagementError ? error.status : undefined
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'fail' : 'unknown'
}

function logtoConfig(record: DeploymentConfigRuntime | null, endpoint: string): LogtoManagementConfig | null {
  if (!record || !record.values.logto) return null
  const secret = record.secrets['logto.managementAppSecret']
  if (!secret) return null
  return {
    endpoint: new URL(endpoint).origin,
    appId: record.values.logto.managementAppId,
    appSecret: secret,
    resource: record.values.logto.managementResource
  }
}

interface ResolvedLogtoSetup {
  desired: LogtoSetupDesired
  endpoint: string
  apiResource: string | null
  socialProviders: string[]
  /** The SSO connector the console signs in through, once it has its IdP details. */
  sso: { connectorId: string; name: string } | null
}

/** The SSO connector's IdP settings in Logto's shape; undefined until the operator has supplied them. */
function ssoDesired(record: DeploymentConfigRuntime): LogtoSsoDesired | undefined {
  const connector = record.values.logto?.ssoConnector
  if (!connector) return undefined
  const base = { connectorId: connector.connectorId, displayName: connector.name, domains: connector.domains }
  if (connector.protocol === 'oidc') {
    const clientSecret = record.secrets['logto.ssoConnectorClientSecret']
    if (!connector.oidc || !clientSecret) return undefined
    const { issuer, clientId, scope, trustUnverifiedEmail } = connector.oidc
    return {
      ...base,
      providerName: 'OIDC',
      config: { issuer, clientId, clientSecret, ...(scope ? { scope } : {}), trustUnverifiedEmail }
    }
  }
  if (!connector.saml) return undefined
  const { metadataUrl, metadata, attributeMapping } = connector.saml
  return {
    ...base,
    providerName: 'SAML',
    config: {
      ...(metadataUrl ? { metadataUrl } : { metadata }),
      ...(Object.keys(attributeMapping).length > 0 ? { attributeMapping } : {})
    }
  }
}

/** Where the IdP sends people back: OIDC needs the callback, SAML the ACS URL and SP entity ID. */
function ssoServiceProviderUrls(endpoint: string, connectorId: string, protocol: 'oidc' | 'saml') {
  const id = encodeURIComponent(connectorId)
  return protocol === 'oidc'
    ? { redirectUri: appendPath(endpoint, `/callback/${id}`) }
    : {
        assertionConsumerServiceUrl: appendPath(endpoint, `/api/authn/single-sign-on/saml/${id}`),
        entityId: appendPath(endpoint, `/enterprise-sso/${id}`)
      }
}

function appendPath(origin: string, path: string): string {
  return new URL(path, `${origin.replace(/\/+$/, '')}/`).toString()
}

function socialRedirectUris(endpoint: string, connectorId: string, webUrl: string): string[] {
  return [
    appendPath(endpoint, `/callback/${connectorId}`),
    appendPath(endpoint, `/account/callback/social/${connectorId}`),
    appendPath(webUrl, '/auth/social/callback')
  ]
}

function googleRedirectUris(endpoint: string, connectorId: string, webUrl: string): string[] {
  return [...socialRedirectUris(endpoint, connectorId, webUrl), appendPath(webUrl, '/googlechat/recover')]
}

const REGIONAL_LOGTO_CONNECTOR_NAMES = { feishu: 'Feishu', lark: 'Lark' } as const

function emailSyncDiff(copying: LogtoEmailSignInInspection['copying']) {
  return copying.map(({ connector, emailSync }) =>
    emailSync === 'sso'
      ? {
          field: `Logto SSO connector ${connector}`,
          current: 'Not OIDC, or trusts an unverified email',
          expected:
            'OIDC that does not trust an unverified email, or the connector deleted; run the Logto reconcile after changing it in Setup'
        }
      : emailSync === 'unsupported'
        ? {
            field: `${connector} connector`,
            current: 'Logto cannot switch Disable Email Sync',
            expected: 'Logto 1.46.0 or later, or the connector deleted'
          }
        : { field: `${connector} connector Disable Email Sync`, current: 'Off', expected: 'On' }
  )
}

type ServiceTopology = { web: string; controlPlane: string; relay: string }

function providerAppConfig(services: ServiceTopology): ProviderAppConfig {
  return { services }
}

function slackProviderAppConfig(services: ServiceTopology): ProviderAppConfig {
  const config = providerAppConfig(services)
  requireProviderAppEndpoints(config)
  return config
}

function logtoSetup(
  record: DeploymentConfigRuntime,
  setupUrl: string,
  services: ServiceTopology,
  endpoint: string,
  license?: SetupLicense
): ResolvedLogtoSetup | null {
  const { auth, logto } = record.values
  if (!logto) return null
  const browser =
    logto.browser ??
    (auth.mode === 'oidc'
      ? {
          applicationName: 'AgentConnect',
          apiResource: auth.browserClient.apiResource,
          socialProviders: auth.socialProviders
        }
      : null)
  if (!browser) return null
  const resolvedEndpoint = new URL(endpoint).origin

  const githubSecret = record.secrets['logto.githubConnectorClientSecret']
  const googleSecret = record.secrets['logto.googleConnectorClientSecret']
  const slackSecret = record.secrets['slack.clientSecret']
  const mattermostSecret = record.secrets['logto.mattermostConnectorClientSecret']
  const applicationId = auth.mode === 'oidc' ? auth.browserClient.appId : undefined
  const webOrigin = new URL(services.web).origin
  const setupOrigin = new URL(setupUrl).origin
  const sso = ssoDesired(record)
  return {
    endpoint: resolvedEndpoint,
    apiResource: browser.apiResource,
    socialProviders: [...browser.socialProviders],
    sso: sso ? { connectorId: sso.connectorId, name: sso.displayName } : null,
    desired: {
      ...(sso ? { sso } : {}),
      ...(sso && license?.directory ? { directoryClaims: true } : {}),
      ...(logto.ssoConnector ? {} : { ssoRemoved: true }),
      ...(record.values.features.organizationSso ? { organizationSso: true } : {}),
      ...(record.values.emailSignIn ? { emailSignIn: true } : {}),
      ...(applicationId ? { applicationId } : {}),
      applicationName: browser.applicationName,
      redirectUris: [appendPath(webOrigin, '/auth/callback'), appendPath(setupOrigin, '/auth/callback')],
      postLogoutRedirectUris: [appendPath(webOrigin, '/login')],
      socialProviders: [...browser.socialProviders],
      ...(record.values.gitlab && record.secrets['gitlab.clientSecret']
        ? {
            gitlab: {
              clientId: record.values.gitlab.clientId,
              clientSecret: record.secrets['gitlab.clientSecret'],
              baseUrl: normalizeGitlabBaseUrl(record.values.gitlab.baseUrl ?? GITLAB_DEFAULT_BASE_URL)
            }
          }
        : {}),
      ...(logto.githubConnector && githubSecret
        ? {
            github: {
              clientId: logto.githubConnector.clientId,
              clientSecret: githubSecret
            }
          }
        : {}),
      ...(logto.googleConnector && googleSecret
        ? {
            google: {
              clientId: logto.googleConnector.clientId,
              clientSecret: googleSecret
            }
          }
        : {}),
      ...(logto.slackConnector && slackSecret
        ? {
            slack: {
              clientId: logto.slackConnector.clientId,
              clientSecret: slackSecret,
              scope: 'openid profile email'
            }
          }
        : {}),
      ...(logto.mattermostConnector && mattermostSecret
        ? {
            mattermost: {
              clientId: logto.mattermostConnector.clientId,
              clientSecret: mattermostSecret,
              serverUrl: logto.mattermostConnector.serverUrl
            }
          }
        : {}),
      ...Object.fromEntries(
        LoginAppProvider.options.flatMap((provider) => {
          const app = logto[`${provider}Connector`]
          const clientSecret = record.secrets[`logto.${provider}ConnectorClientSecret`]
          return app && clientSecret ? [[provider, { clientId: app.clientId, clientSecret }]] : []
        })
      )
    }
  }
}

/** Build the thin UI/API over the shared typed deployment-config service. */
export function buildSetupServer(deps: SetupServerDeps, options: SetupServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false, ...options })
  const fetchImpl = deps.fetch ?? fetch
  const auditFeishuAppSetup = deps.auditFeishuAppSetup ?? createFeishuAppSetupAuditor(fetchImpl)
  const slackConfigApi = deps.slackConfigApi ?? createSlackConfigApi({ fetch: fetchImpl })
  const requireLocal = localOnly(deps.publicUrl, deps.allowContainerLoopbackProxy)
  const authenticator = new SetupAuthenticator(
    { get: async () => oidcOf(await deps.store.getAdmin(), localAuthBootstrap.issuer, logtoManagementEndpoint) },
    deps.verifyOidcToken
  )
  const discovery = new Map<string, Promise<OidcDiscovery>>()
  let mutationTail: Promise<void> = Promise.resolve()
  const defaultEnvironment = loadDeploymentEnvironment({})
  const localAuthBootstrap = deps.localAuthBootstrap ?? {
    issuer: defaultEnvironment.issuer,
    managementEndpoint: defaultEnvironment.managementEndpoint,
    adminEndpoint: 'http://localhost:3002',
    services: defaultEnvironment.services
  }
  const logtoEndpoint = new URL(localAuthBootstrap.issuer).origin
  const logtoManagementEndpoint = localAuthBootstrap.managementEndpoint ?? logtoEndpoint
  const logtoAdminEndpoint = localAuthBootstrap.adminEndpoint?.replace(/\/+$/, '') ?? 'http://localhost:3002'
  const githubFlows = new Map<
    string,
    {
      expectedRevision: number
      connectLogto: boolean
      webhookEnabled: boolean
      expires: ReturnType<typeof setTimeout>
    }
  >()
  const feishuRegistrationProvider =
    deps.feishuRegistrationProvider ?? new OfficialFeishuRegistrationProvider(fetchImpl)
  const regionalAppFlows = new Map<
    string,
    {
      region: 'feishu' | 'lark'
      providerDomain: string
      deviceCode: string
      intervalMs: number
      nextPollAt: number
      expiresAt: number
    }
  >()

  const serializeMutation = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = mutationTail.then(operation)
    mutationTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  type ManagedConnectorIds = Partial<
    Record<'github' | 'gitlab' | 'google' | 'slack' | 'mattermost' | z.infer<typeof LoginAppProvider>, string>
  >

  const resolveLogtoConnectorIds = async (): Promise<ManagedConnectorIds> => {
    const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
    const config = logtoConfig(runtime, logtoManagementEndpoint)
    if (!config) return {}
    return new LogtoAdminClaimClient(config, fetchImpl).resolveConnectorIds([
      'github',
      'gitlab',
      'google',
      'slack',
      'mattermost',
      ...LoginAppProvider.options
    ])
  }

  const resolveRegionalLogtoConnector = async (region: 'feishu' | 'lark'): Promise<LogtoNamedConnector | undefined> => {
    const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
    const config = logtoConfig(runtime, logtoManagementEndpoint)
    if (!config) return undefined
    const name = REGIONAL_LOGTO_CONNECTOR_NAMES[region]
    return (await new LogtoAdminClaimClient(config, fetchImpl).resolveConnectorsByName([name]))[name]
  }

  const expectedGithubManifest = (
    values: DeploymentConfigValuesV1,
    connectorIds: ManagedConnectorIds
  ): Record<string, unknown> => {
    const browser = values.logto?.browser
    const connectLogto = Boolean(values.logto?.githubConnector && browser)
    return buildGithubAppManifest(
      providerAppConfig(localAuthBootstrap.services),
      'AgentConnect',
      new URL('/api/v1/create/github/callback', deps.publicUrl).toString(),
      connectLogto && browser
        ? {
            webUrl: localAuthBootstrap.services.web,
            logtoEndpoint,
            connectorId: connectorIds.github ?? LOGTO_GITHUB_CONNECTOR_ID
          }
        : undefined
    )
  }

  const expectedSlackManifest = (
    values: DeploymentConfigValuesV1,
    connectorIds: ManagedConnectorIds
  ): Record<string, unknown> => {
    const browser = values.logto?.browser
    return buildSlackDeploymentManifest(
      slackProviderAppConfig(localAuthBootstrap.services),
      'AgentConnect',
      values.logto?.slackConnector && browser
        ? { logtoEndpoint, connectorId: connectorIds.slack ?? LOGTO_SLACK_CONNECTOR_ID }
        : undefined
    )
  }

  const providerExpectations = (values: DeploymentConfigValuesV1, connectorIds: ManagedConnectorIds) => {
    let github: ReturnType<typeof githubConfiguredUrls> | null = null
    let slack: ReturnType<typeof slackConfiguredUrls> | null = null
    try {
      const manifest = expectedGithubManifest(values, connectorIds)
      github = githubConfiguredUrls(providerAppConfig(localAuthBootstrap.services), manifest)
    } catch {
      // Invalid startup URLs are surfaced as an unavailable expectation in the UI.
    }
    try {
      slack = slackConfiguredUrls(expectedSlackManifest(values, connectorIds))
    } catch {
      // Slack requires HTTPS startup URLs; the UI keeps creation/check disabled.
    }
    let gitlab: ReturnType<typeof gitlabConfiguredUrls> | null = null
    try {
      // The instance the card's links must target (§24.1); absent ⇒ GitLab.com.
      gitlab = gitlabConfiguredUrls(providerAppConfig(localAuthBootstrap.services), values.gitlab?.baseUrl ?? undefined)
    } catch {
      // GitLab needs an HTTPS Control Plane URL before its redirect URI is publishable.
    }
    let linear: ReturnType<typeof linearConfiguredUrls> | null = null
    try {
      linear = linearConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch {
      // Linear needs HTTPS Control Plane and ingress URLs before either endpoint is publishable.
    }
    let msTeams: ReturnType<typeof msTeamsConfiguredUrls> | null = null
    try {
      msTeams = msTeamsConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch {
      // Teams needs HTTPS ingress and console URLs before its endpoints are publishable.
    }
    let azureDevOps: ReturnType<typeof azureDevOpsConfiguredUrls> | null = null
    try {
      azureDevOps = azureDevOpsConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch {
      // Azure DevOps needs an HTTPS console URL before its connect page is publishable.
    }
    let googleChat: ReturnType<typeof googleChatConfiguredUrls> | null = null
    try {
      googleChat = googleChatConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch {
      // Google Chat needs an HTTPS ingress URL before its HTTP endpoint is publishable.
    }
    let email: ReturnType<typeof emailConfiguredUrls> | null = null
    try {
      email = emailConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch {
      // Email needs an HTTPS ingress URL before the Worker's inbound URL is publishable.
    }
    return {
      github,
      gitlab,
      gitlabSignIn: {
        redirects: values.logto?.browser
          ? socialRedirectUris(
              logtoEndpoint,
              connectorIds.gitlab ?? LOGTO_GITLAB_CONNECTOR_ID,
              localAuthBootstrap.services.web
            )
          : [],
        scopes: ['openid', 'profile', 'email']
      },
      mattermostSignIn: {
        redirects: values.logto?.browser
          ? socialRedirectUris(
              logtoEndpoint,
              connectorIds.mattermost ?? LOGTO_MATTERMOST_CONNECTOR_ID,
              localAuthBootstrap.services.web
            )
          : []
      },
      slack,
      linear,
      googleChat,
      email,
      msTeams,
      azureDevOps,
      ...Object.fromEntries(
        LoginAppProvider.options.map((provider) => [
          provider,
          {
            redirects: values.logto?.browser
              ? socialRedirectUris(
                  logtoEndpoint,
                  connectorIds[provider] ?? LOGTO_LOGIN_APPS[provider].id,
                  localAuthBootstrap.services.web
                )
              : []
          }
        ])
      ),
      google: values.logto?.browser
        ? {
            origins: [logtoEndpoint],
            redirects: googleRedirectUris(
              logtoEndpoint,
              connectorIds.google ?? LOGTO_GOOGLE_CONNECTOR_ID,
              localAuthBootstrap.services.web
            )
          }
        : { origins: [], redirects: [] }
    }
  }

  const statusWithExpectations = async (record: DeploymentConfigAdmin | null) => {
    const status = toStatus(record)
    let connectorIds: ManagedConnectorIds = {}
    try {
      connectorIds = await resolveLogtoConnectorIds()
    } catch {
      // Logto availability is reported by the dedicated check. Fixed IDs remain correct for connectors we create.
    }
    // The organizations the SSO connector's new members may join, for its Organization control.
    const organizations = (await deps.organizations?.list()) ?? []
    // Each provider's health as the Control Plane last reported it: refused or unusable credentials, last delivery.
    const pushStatus = (await deps.pushStatus?.list().catch(() => [])) ?? []
    return {
      ...status,
      ...(deps.license ? { licenseAvailable: true } : {}),
      providerExpectations: providerExpectations(status.values, connectorIds),
      organizations,
      startupPush: deps.startupPush ?? null,
      pushStatus: pushStatus.map((row) => ({
        provider: row.provider,
        state: row.state,
        detail: row.detail,
        lastSentAt: row.lastSentAt?.toISOString() ?? null,
        lastFailureAt: row.lastFailureAt?.toISOString() ?? null
      }))
    }
  }

  app.addHook('onClose', async () => {
    for (const flow of githubFlows.values()) clearTimeout(flow.expires)
    githubFlows.clear()
    regionalAppFlows.clear()
  })

  const discover = (issuer: string): Promise<OidcDiscovery> => {
    const normalized = issuer.replace(/\/+$/, '')
    const cached = discovery.get(normalized)
    if (cached) return cached
    const pending = (async () => {
      const upstream = urlAtOrigin(normalized, logtoManagementEndpoint).toString().replace(/\/$/, '')
      const response = await fetchImpl(`${upstream}/.well-known/openid-configuration`)
      if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status}`)
      const body = (await response.json()) as { authorization_endpoint?: unknown; token_endpoint?: unknown }
      if (typeof body.authorization_endpoint !== 'string' || typeof body.token_endpoint !== 'string') {
        throw new Error('OIDC discovery is missing authorization_endpoint or token_endpoint')
      }
      const publicOrigin = new URL(normalized).origin
      return {
        authorizationEndpoint: urlAtOrigin(body.authorization_endpoint, publicOrigin).toString(),
        tokenEndpoint: urlAtOrigin(body.token_endpoint, publicOrigin).toString()
      }
    })().catch((error) => {
      discovery.delete(normalized)
      throw error
    })
    discovery.set(normalized, pending)
    return pending
  }

  const requireConfigurationAccess = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const current = await deps.store.getAdmin()
    const claimedFor = current ? deploymentAdminClaimKey(current.values, localAuthBootstrap.issuer) : null
    if (!current || current.values.auth.mode === 'none' || !claimedFor || current.adminClaimedFor !== claimedFor) {
      return requireLocal(request, reply)
    }
    try {
      request.setupPrincipal = await authenticator.authenticate(request.headers.authorization)
    } catch (error) {
      if (!(error instanceof SetupAuthError)) throw error
      void authFailure(reply, error)
    }
  }

  const requireDiagnosticAccess = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (isLocalRequest(deps.publicUrl, deps.allowContainerLoopbackProxy ?? false, request)) return
    return requireConfigurationAccess(request, reply)
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DeploymentConfigMissingSecretsError) {
      return problem(reply, 400, error.message, error.code)
    }
    if (error instanceof DeploymentConfigSecretRefreshRequiredError) {
      return problem(reply, 400, error.message, error.code)
    }
    if (error instanceof DeploymentConfigConflictError) {
      return problem(reply, 409, error.message, error.code)
    }
    if (error instanceof DeploymentConfigGitlabBaseUrlLockedError) {
      return problem(reply, 409, error.message, error.code)
    }
    if (error instanceof DeploymentConfigGiteaBaseUrlLockedError) {
      return problem(reply, 409, error.message, error.code)
    }
    if (error instanceof LogtoManagementError) {
      const status =
        error.code === 'LOGTO_UNAVAILABLE'
          ? 502
          : error.code === 'SOCIAL_CONNECTOR_UNSUPPORTED' || error.code === 'SSO_CONNECTOR_REJECTED'
            ? 400
            : 409
      return problem(reply, status, error.message, error.code)
    }
    request.log.error({ err: error }, 'setup-server request failed')
    return problem(reply, 500, 'internal server error')
  })

  app.get('/livez', async () => ({ status: 'ok' }))
  if (deps.license) registerLicense(app, deps.license, requireConfigurationAccess)
  app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(SETUP_HTML))
  app.get('/auth/callback', async (_request, reply) => reply.type('text/html; charset=utf-8').send(SETUP_HTML))

  // Public browser bootstrap data only; these values are already published to
  // the normal console. No deployment secrets or management credentials leave.
  app.get('/api/v1/auth-config', async (_request, reply) => {
    const current = await deps.store.getAdmin()
    const auth = current?.values.auth
    if (!auth || auth.mode === 'none') return { mode: 'none' as const, logtoAdminEndpoint }
    const claimedFor = deploymentAdminClaimKey(current.values, localAuthBootstrap.issuer)
    try {
      const endpoints = await discover(localAuthBootstrap.issuer)
      return {
        mode: 'oidc' as const,
        logtoAdminEndpoint,
        claimAvailable: claimedFor !== null && current.adminClaimedFor !== claimedFor,
        endpoint: logtoEndpoint,
        appId: auth.browserClient.appId,
        resource: auth.browserClient.apiResource,
        // With SSO the only way in, sign-in goes straight to it instead of Logto's email-routing page.
        ssoConnectorId: auth.socialProviders.length === 0 && auth.sso ? auth.sso.connectorId : null,
        redirectUri: new URL('/auth/callback', deps.publicUrl).toString(),
        ...endpoints
      }
    } catch (error) {
      return {
        mode: 'unavailable' as const,
        logtoAdminEndpoint,
        message: error instanceof Error ? error.message : 'OIDC discovery failed'
      }
    }
  })

  app.get('/api/v1/bootstrap-info', { preHandler: requireLocal }, async () => {
    const current = await deps.store.getAdmin()
    let connectorIds: ManagedConnectorIds = {}
    try {
      connectorIds = await resolveLogtoConnectorIds()
    } catch {
      // The setup check reports Logto errors; new connectors still use the fixed IDs below.
    }
    const googleConnectorId = connectorIds.google ?? LOGTO_GOOGLE_CONNECTOR_ID
    const slackConnectorId = connectorIds.slack ?? LOGTO_SLACK_CONNECTOR_ID
    const redirectUris = googleRedirectUris(logtoEndpoint, googleConnectorId, localAuthBootstrap.services.web)
    const logtoConfigured = Boolean(
      current?.values.logto?.managementAppId &&
      current.secrets.some((secret) => secret.key === 'logto.managementAppSecret' && secret.configured)
    )
    let githubAvailable = true
    let githubWebhookActive = false
    try {
      const config = providerAppConfig(localAuthBootstrap.services)
      const manifest = buildGithubAppManifest(
        config,
        'AgentConnect',
        new URL('/api/v1/create/github/callback', deps.publicUrl).toString()
      )
      githubWebhookActive = githubConfiguredUrls(config, manifest).webhookActive
    } catch {
      githubAvailable = false
    }
    const slackLoginEndpoint = logtoEndpoint
    let slackAvailable = new URL(slackLoginEndpoint).protocol === 'https:'
    if (slackAvailable) {
      try {
        slackProviderAppConfig(localAuthBootstrap.services)
      } catch {
        slackAvailable = false
      }
    }
    return {
      services: localAuthBootstrap.services,
      logtoEndpoint,
      logtoManagementEndpoint,
      logtoAdminEndpoint,
      logtoConfigured,
      logtoManagementAppId: current?.values.logto?.managementAppId ?? null,
      logtoManagementResource: current?.values.logto?.managementResource ?? 'https://default.logto.app/api',
      google: { javascriptOrigins: [logtoEndpoint], redirectUris },
      githubAvailable,
      githubWebhookActive,
      slackAvailable,
      slackLoginRedirectUrl: appendPath(slackLoginEndpoint, `/callback/${slackConnectorId}`)
    }
  })

  // Null once the refusal is sent: Logto cannot be read, or holds a connector that copies an unproven address onto accounts.
  async function inspectForEmailSignIn(
    reply: FastifyReply,
    config: LogtoManagementConfig
  ): Promise<LogtoEmailSignInInspection | null> {
    let inspection: LogtoEmailSignInInspection
    try {
      inspection = await new LogtoAdminClaimClient(config, fetchImpl).inspectEmailSignIn()
    } catch {
      problem(reply, 502, 'Setup could not read the Logto connectors. Nothing was saved; try again in a moment.')
      return null
    }
    if (inspection.copying.length === 0) return inspection
    const names = inspection.copying.map(({ connector }) => connector).join(', ')
    reply.code(409).send({
      error: 'Conflict',
      statusCode: 409,
      code: 'EMAIL_SYNC_ON',
      message: `email sign-in cannot be turned on while Logto copies the address of these connectors onto accounts: ${names}. A connector that is no longer offered still signs in until it is deleted in Logto.`,
      diff: emailSyncDiff(inspection.copying)
    })
    return null
  }

  app.get(
    '/api/v1/deployment-config',
    { preHandler: requireConfigurationAccess },
    async () => await statusWithExpectations(await deps.store.getAdmin())
  )

  app.put('/api/v1/deployment-config', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = PutDeploymentConfigBody.safeParse(request.body)
    if (!parsed.success) {
      return problem(reply, 400, 'request does not match the deployment configuration schema')
    }
    const save = async () => {
      const saved = await deps.store.replace({
        ...parsed.data,
        values: parsed.data.values
      })
      return {
        ...(await statusWithExpectations(saved)),
        restartRequired: true as const
      }
    }
    const emailSignIn = parsed.data.values.emailSignIn
    if (!emailSignIn) return save()
    // Turning sign-in links on, or changing them, is held here to the rule of the section's own route, in the same queue as a Logto reconcile.
    return serializeMutation(async () => {
      if (isDeepStrictEqual((await deps.store.getAdmin())?.values.emailSignIn, emailSignIn)) return save()
      const config = logtoConfig(await deps.store.getRuntime(['logto.managementAppSecret']), logtoManagementEndpoint)
      if (!config) {
        return problem(reply, 409, 'save the Logto Management API configuration before turning on email sign-in')
      }
      return (await inspectForEmailSignIn(reply, config)) ? save() : reply
    })
  })

  app.post('/api/v1/bootstrap/logto', { preHandler: requireLocal }, async (request, reply) => {
    const parsed = BootstrapLogtoBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'Logto Management API credentials are required')
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (current?.values.auth.mode === 'oidc') {
        return problem(reply, 409, 'Logto sign-in is already configured')
      }
      const put = localAuthLogtoPut(
        { values: current?.values ?? DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1 },
        {
          managementAppId: parsed.data.managementAppId,
          managementAppSecret: parsed.data.managementAppSecret,
          managementResource: parsed.data.managementResource,
          socialProvider: parsed.data.socialProvider
        }
      )
      const saved = await deps.store.replace({ expectedRevision: current?.revision ?? 0, ...put })
      return { ...(await statusWithExpectations(saved)), restartRequired: true as const }
    })
  })

  app.post('/api/v1/create/github/start', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = CreateGithubStartBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'choose a valid GitHub App owner, name, and organization')
    const current = await deps.store.getAdmin()
    if (!current) return problem(reply, 409, 'save deployment settings before creating a GitHub App')

    const redirectUrl = new URL('/api/v1/create/github/callback', deps.publicUrl).toString()
    let manifest: Record<string, unknown>
    let connectLogto = false
    try {
      if (current.values.github) return problem(reply, 409, 'a deployment GitHub App is already configured')
      const browser = current.values.logto?.browser
      connectLogto = Boolean(
        browser &&
        !current.values.logto?.githubConnector &&
        (parsed.data.connectLogto || browser.socialProviders.includes('github'))
      )
      const connectorIds = connectLogto ? await resolveLogtoConnectorIds() : {}
      manifest = buildGithubAppManifest(
        providerAppConfig(localAuthBootstrap.services),
        parsed.data.name,
        redirectUrl,
        connectLogto && browser
          ? {
              webUrl: localAuthBootstrap.services.web,
              logtoEndpoint,
              connectorId: connectorIds.github ?? LOGTO_GITHUB_CONNECTOR_ID
            }
          : undefined
      )
    } catch (error) {
      return problem(reply, 409, error instanceof Error ? error.message : 'GitHub App configuration is incomplete')
    }

    const state = randomBytes(32).toString('base64url')
    const organization = parsed.data.ownership.owner === 'organization' ? parsed.data.ownership.organization : undefined
    const expires = setTimeout(() => githubFlows.delete(state), 15 * 60_000)
    expires.unref()
    githubFlows.set(state, {
      expectedRevision: current.revision,
      connectLogto,
      webhookEnabled: githubConfiguredUrls(providerAppConfig(localAuthBootstrap.services), manifest).webhookActive,
      expires
    })
    return {
      action: githubManifestRegistrationUrl(organization, state),
      manifest,
      expiresInSeconds: 15 * 60
    }
  })

  app.get('/api/v1/create/github/callback', async (request, reply) => {
    const query = z
      .object({ state: z.string().min(1), code: z.string().min(1).optional(), error: z.string().optional() })
      .safeParse(request.query)
    if (!query.success) return reply.redirect('/?github=invalid-callback')
    const pending = githubFlows.get(query.data.state)
    if (!pending) return reply.redirect('/?github=expired')
    githubFlows.delete(query.data.state)
    clearTimeout(pending.expires)
    if (query.data.error || !query.data.code) return reply.redirect('/?github=cancelled')

    let credentials: Awaited<ReturnType<typeof convertGithubManifest>>
    try {
      credentials = await convertGithubManifest(query.data.code, { fetch: fetchImpl })
    } catch (error) {
      request.log.warn({ err: error }, 'GitHub App manifest conversion failed')
      return reply.redirect('/?github=conversion-failed')
    }

    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current || current.revision !== pending.expectedRevision) {
        return reply.redirect('/?github=save-failed')
      }
      try {
        const put = githubDeploymentPut(current, credentials, {
          webhookEnabled: pending.webhookEnabled,
          connectLogto: pending.connectLogto
        })
        await deps.store.replace({ expectedRevision: current.revision, ...put })
      } catch (error) {
        request.log.error({ err: error }, 'created GitHub App could not be saved')
        return reply.redirect('/?github=save-failed')
      }
      return reply.redirect(`/?github=${pending.connectLogto ? 'deployment-login-created' : 'deployment-created'}`)
    })
  })

  app.post('/api/v1/configure/github-login', { preHandler: requireConfigurationAccess }, async (_request, reply) =>
    serializeMutation(async () => {
      const runtime = await deps.store.getRuntime(['github.clientSecret'])
      const github = runtime?.values.github
      const logto = runtime?.values.logto
      const clientSecret = runtime?.secrets['github.clientSecret']
      if (!runtime || !github || !github.clientId || !logto) {
        return problem(reply, 409, 'save the deployment GitHub App and Logto configuration first')
      }
      if (!clientSecret) {
        return problem(reply, 409, 'the deployment GitHub App client secret is missing')
      }
      const put = logtoGithubConnectorPut(runtime, {
        appId: String(github.appId),
        slug: github.slug,
        clientId: github.clientId,
        clientSecret
      })
      const saved = await deps.store.replace({ expectedRevision: runtime.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const }
    })
  )

  app.post('/api/v1/configure/gitlab-login', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = z.strictObject({ enabled: z.boolean() }).safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'choose whether to enable GitLab sign-in')
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings first')
      let put: ReturnType<typeof logtoGitlabSignInPut>
      try {
        put = logtoGitlabSignInPut(current, parsed.data.enabled)
      } catch (error) {
        return problem(reply, 400, error instanceof Error ? error.message : 'invalid sign-in configuration')
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const }
    })
  })

  app.post('/api/v1/configure/gitlab', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureGitlabBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a valid GitLab OAuth application id is required')
    const application = parsed.data.application
    const requestedBaseUrl = application?.baseUrl?.trim()
    // The staged probe (§24.2): shape refuses the save, everything else is a
    // warning the operator reads, because this process and the Control Plane
    // need not share a network position.
    const probe = requestedBaseUrl ? await probeGitlabInstance(requestedBaseUrl, fetchImpl) : null
    if (probe && probeBlocksSave(probe)) return problem(reply, 400, probe.message, probe.status)
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring GitLab')
      let put: ReturnType<typeof gitlabDeploymentPut>
      try {
        put = gitlabDeploymentPut(current, application ? { ...application, baseUrl: probe?.baseUrl ?? null } : null)
      } catch (error) {
        return problem(reply, 400, error instanceof Error ? error.message : 'invalid GitLab OAuth application')
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const, ...(probe ? { probe } : {}) }
    })
  })

  app.post('/api/v1/configure/gitea', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureGiteaBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a valid Gitea instance base URL is required')
    const instance = parsed.data.instance
    const requestedBaseUrl = instance?.baseUrl?.trim()
    // The staged probe (gitea-integration.md §3): the URL shape and the version floor refuse
    // the save; unreachable, untrusted and not-an-API-root are warnings the operator reads, because
    // this process and the Control Plane need not share a network position.
    const probe = requestedBaseUrl ? await probeGiteaInstance(requestedBaseUrl, fetchImpl) : null
    if (probe && giteaProbeBlocksSave(probe)) return problem(reply, 400, probe.message, probe.status)
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring Gitea')
      let put: ReturnType<typeof giteaDeploymentPut>
      try {
        put = giteaDeploymentPut(current, instance ? { baseUrl: probe?.baseUrl ?? null } : null)
      } catch (error) {
        return problem(reply, 400, error instanceof Error ? error.message : 'invalid Gitea instance')
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const, ...(probe ? { probe } : {}) }
    })
  })

  app.post('/api/v1/configure/linear', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureLinearBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a valid Linear OAuth application client id is required')
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring Linear')
      let put: ReturnType<typeof linearDeploymentPut>
      try {
        put = linearDeploymentPut(current, parsed.data.application)
      } catch (error) {
        return problem(reply, 400, error instanceof Error ? error.message : 'invalid Linear OAuth application')
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const }
    })
  })

  app.post('/api/v1/configure/google-chat', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureGoogleChatBody.safeParse(request.body)
    if (!parsed.success) {
      return problem(reply, 400, 'a Google Cloud project ID and service-account key are required')
    }
    const application = parsed.data.application
    if (!application) {
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring Google Chat')
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          ...googleChatDeploymentPut(current, null)
        })
        return { revision: saved.revision, restartRequired: true as const }
      })
    }
    const { projectId } = application
    let urls: ReturnType<typeof googleChatConfiguredUrls>
    try {
      urls = googleChatConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch (error) {
      return problem(
        reply,
        409,
        error instanceof Error ? error.message : 'the Google Chat HTTP endpoint is unavailable'
      )
    }
    let rawKey = application.serviceAccountKey
    if (!rawKey) {
      // Only the same project may keep its sealed key, and that key is validated again like a new one.
      const runtime = await deps.store.getRuntime(['googleChat.serviceAccountKey'])
      const stored = runtime?.secrets['googleChat.serviceAccountKey']
      if (!stored || runtime?.values.googleChat?.projectId !== projectId) {
        return problem(reply, 400, 'paste the service-account key JSON for this project')
      }
      rawKey = stored
    }
    // The key check, the project number resolved with the key, and the chat.bot read, shared with the Control Plane.
    const checked = await checkGoogleChatApp(
      { projectId, projectNumber: application.projectNumber, serviceAccountKey: rawKey },
      fetchImpl,
      deps.now
    )
    if (checked.status !== 'ok') {
      return problem(reply, probeFailureIsConnectivity(checked.status) ? 502 : 400, checked.message, checked.status)
    }
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring Google Chat')
      let put: ReturnType<typeof googleChatDeploymentPut>
      try {
        put = googleChatDeploymentPut(current, {
          projectId: checked.key.projectId,
          projectNumber: checked.projectNumber,
          ...(application.serviceAccountKey ? { serviceAccountKey: checked.key.json } : {})
        })
      } catch (error) {
        const message = error instanceof z.ZodError ? 'the project ID is not a Google Cloud project ID' : undefined
        return problem(reply, 400, message ?? (error instanceof Error ? error.message : 'invalid Google Chat app'))
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return {
        revision: saved.revision,
        restartRequired: true as const,
        callbackUrl: urls.callbackUrl,
        probe: { status: checked.status, message: checked.message }
      }
    })
  })

  app.post('/api/v1/configure/push', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigurePushBody.safeParse(request.body)
    if (!parsed.success)
      return problem(reply, 400, 'a Firebase project ID and at least one app package name are required')
    const push = parsed.data.push
    if (!push) {
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring push')
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          ...pushDeploymentPut(current, null)
        })
        return { revision: saved.revision, restartRequired: true as const }
      })
    }
    let rawKey = push.serviceAccount
    if (!rawKey) {
      // Only the same project may keep its sealed key, and that key is checked again like a new one.
      const runtime = await deps.store.getRuntime(['push.fcm.serviceAccount'])
      const stored = runtime?.secrets['push.fcm.serviceAccount']
      if (!stored || runtime?.values.push?.fcm?.projectId !== push.projectId) {
        return problem(reply, 400, 'paste the service-account key JSON for this Firebase project')
      }
      rawKey = stored
    }
    const checked = checkFcmServiceAccount(rawKey, push.projectId)
    if (checked.status !== 'ok') return problem(reply, 400, checked.message, checked.status)
    // Minting a firebase.messaging token proves Google accepts the key; nothing is sent.
    const minted = await mintFcmAccessToken(checked.key, fetchImpl, (deps.now ?? (() => new Date()))().getTime())
    if (minted.status !== 'ok') {
      return problem(reply, minted.status === 'key_rejected' ? 400 : 502, minted.message, minted.status)
    }
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring push')
      let put: ReturnType<typeof pushDeploymentPut>
      try {
        put = pushDeploymentPut(current, {
          projectId: checked.key.projectId,
          appIds: push.appIds,
          ...(push.serviceAccount ? { serviceAccount: checked.key.json } : {})
        })
      } catch (error) {
        const message =
          error instanceof z.ZodError ? 'check the Firebase project ID and the app package names' : undefined
        return problem(reply, 400, message ?? (error instanceof Error ? error.message : 'invalid push configuration'))
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const }
    })
  })

  app.post('/api/v1/configure/push/apns', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureApnsBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a Team ID, a Key ID and at least one bundle ID are required')
    const apns = parsed.data.apns
    if (!apns) {
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring push')
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          ...apnsDeploymentPut(current, null)
        })
        return { revision: saved.revision, restartRequired: true as const }
      })
    }
    const teamId = apns.teamId.toUpperCase()
    const keyId = apns.keyId.toUpperCase()
    let rawKey = apns.privateKey
    if (!rawKey) {
      // Only the same team and key id may keep the sealed key, and it is checked again like a new one.
      const runtime = await deps.store.getRuntime(['push.apns.p8'])
      const stored = runtime?.secrets['push.apns.p8']
      const previous = runtime?.values.push?.apns
      if (!stored || previous?.teamId !== teamId || previous.keyId !== keyId) {
        return problem(reply, 400, 'paste the .p8 key file for this Key ID')
      }
      rawKey = stored
    }
    // Apple offers no call that checks a key without a device, so the format is what is checked here.
    const checked = checkApnsKey(rawKey, teamId, keyId)
    if (checked.status !== 'ok') return problem(reply, 400, checked.message, checked.status)
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring push')
      let put: ReturnType<typeof apnsDeploymentPut>
      try {
        put = apnsDeploymentPut(current, {
          teamId,
          keyId,
          topics: apns.topics,
          ...(apns.privateKey ? { privateKey: checked.key.pem } : {})
        })
      } catch (error) {
        const message = error instanceof z.ZodError ? 'check the iOS bundle IDs' : undefined
        return problem(reply, 400, message ?? (error instanceof Error ? error.message : 'invalid push configuration'))
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const }
    })
  })

  app.post('/api/v1/configure/email', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureEmailBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a mail domain and a Cloudflare account ID are required')
    const email = parsed.data.email
    if (!email) {
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring Email')
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          ...emailDeploymentPut(current, null)
        })
        return { revision: saved.revision, restartRequired: true as const }
      })
    }
    let urls: ReturnType<typeof emailConfiguredUrls>
    try {
      urls = emailConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
    } catch (error) {
      return problem(reply, 409, error instanceof Error ? error.message : 'the Email inbound URL is unavailable')
    }
    const accountId = email.accountId.toLowerCase()
    let apiToken = email.apiToken
    if (!apiToken) {
      // Only the same account may keep its sealed token, and that token is checked again like a new one.
      const runtime = await deps.store.getRuntime(['email.apiToken'])
      const stored = runtime?.secrets['email.apiToken']
      if (!stored || runtime?.values.email?.accountId !== accountId) {
        return problem(reply, 400, 'paste the API token for this Cloudflare account')
      }
      apiToken = stored
    }
    const probe = await probeEmailSendingToken({ accountId, apiToken }, fetchImpl)
    if (probe.status !== 'ok') return problem(reply, probe.status === 'unavailable' ? 502 : 400, probe.message)
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring Email')
      // The Worker and the relay share one secret, generated here and shown once; it is kept across saves unless replaced.
      const hasIngressSecret = current.secrets.some(
        (secret) => secret.key === 'email.ingressSecret' && secret.configured
      )
      const ingressSecret =
        email.rotateIngressSecret || !hasIngressSecret ? randomBytes(32).toString('base64url') : undefined
      let put: ReturnType<typeof emailDeploymentPut>
      try {
        put = emailDeploymentPut(current, {
          mailDomain: email.mailDomain,
          accountId,
          ...(email.dailySendLimit != null ? { dailySendLimit: email.dailySendLimit } : {}),
          ...(email.apiToken ? { apiToken: email.apiToken } : {}),
          ...(ingressSecret ? { ingressSecret } : {})
        })
      } catch (error) {
        const message =
          error instanceof z.ZodError ? 'enter a mail domain and the 32-character Cloudflare account ID' : undefined
        return problem(reply, 400, message ?? (error instanceof Error ? error.message : 'invalid Email configuration'))
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return {
        revision: saved.revision,
        restartRequired: true as const,
        inboundUrl: urls.inboundUrl,
        ...(ingressSecret ? { ingressSecret } : {}),
        probe
      }
    })
  })

  // Sign-in by an emailed link (email-link-sign-in.md §4, §10): refused while a connector could still copy a tenant-set address onto an account.
  app.post('/api/v1/configure/email-sign-in', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureEmailSignInBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'enter at least one allowed email domain')
    const input = parsed.data.emailSignIn
    if (!input) {
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring email sign-in')
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          ...emailSignInDeploymentPut(current, null)
        })
        return { revision: saved.revision, restartRequired: true as const }
      })
    }
    if (input.turnstileSecretKey) {
      const probe = await probeTurnstileSecret(input.turnstileSecretKey, fetchImpl)
      if (probe.status !== 'ok') return problem(reply, probe.status === 'unavailable' ? 502 : 400, probe.message)
    }
    // The connectors are read inside the mutation that writes: a Logto reconcile runs in the same queue, so it has either finished and is seen here, or runs later with the feature on and tests its own connectors.
    return serializeMutation(async () => {
      const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
      const config = logtoConfig(runtime, logtoManagementEndpoint)
      if (!runtime || !config) {
        return problem(reply, 409, 'save the Logto Management API configuration before turning on email sign-in')
      }
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring email sign-in')
      if (current.revision !== runtime.revision) {
        return problem(
          reply,
          409,
          'the deployment configuration changed while email sign-in was being saved; try again'
        )
      }
      const inspection = await inspectForEmailSignIn(reply, config)
      if (!inspection) return reply
      let put: ReturnType<typeof emailSignInDeploymentPut>
      try {
        put = emailSignInDeploymentPut(current, {
          ...input,
          secretSealed: current.secrets.some(
            (secret) => secret.key === 'emailSignIn.turnstileSecretKey' && secret.configured
          )
        })
      } catch (error) {
        if (!(error instanceof z.ZodError)) {
          return problem(reply, 400, error instanceof Error ? error.message : 'invalid email sign-in configuration')
        }
        const issue = error.issues[0]
        return problem(
          reply,
          400,
          issue?.path.includes('allowedDomains')
            ? 'enter email domains such as example.com, without an address or a path'
            : `email sign-in ${issue?.message ?? 'configuration is invalid'}`
        )
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, restartRequired: true as const, mailConnector: inspection.mailConnector }
    })
  })

  app.post('/api/v1/configure/google', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureGoogleBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'Google OAuth client id is required')
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current?.values.logto?.browser) return problem(reply, 409, 'save Logto browser configuration first')
      const connectorIds = await resolveLogtoConnectorIds()
      const connectorId = connectorIds.google ?? LOGTO_GOOGLE_CONNECTOR_ID
      const redirectUris = googleRedirectUris(logtoEndpoint, connectorId, localAuthBootstrap.services.web)
      const put = logtoGoogleConnectorPut(current, {
        clientId: parsed.data.clientId,
        ...(parsed.data.clientSecret ? { clientSecret: parsed.data.clientSecret } : {})
      })
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return { revision: saved.revision, redirectUris, restartRequired: true as const }
    })
  })

  app.post(
    '/api/v1/configure/login-app/:provider',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const params = z.strictObject({ provider: LoginAppProvider }).safeParse(request.params)
      const parsed = ConfigureLoginAppBody.safeParse(request.body)
      if (!params.success || !parsed.success)
        return problem(reply, 400, 'a Telegram, Discord or Microsoft login application is required')
      const teamsTenantId = params.data.provider === 'azuread' ? parsed.data.teamsTenantId : undefined
      const application = parsed.data.application
      let teamsUrls: ReturnType<typeof msTeamsConfiguredUrls> | undefined
      if (teamsTenantId && application) {
        try {
          teamsUrls = msTeamsConfiguredUrls(providerAppConfig(localAuthBootstrap.services))
        } catch (error) {
          return problem(reply, 409, error instanceof Error ? error.message : 'the Teams endpoints are unavailable')
        }
        // Only the same app keeps its sealed secret, and that secret is checked for Teams like a new one.
        let clientSecret = application.clientSecret
        if (!clientSecret) {
          const runtime = await deps.store.getRuntime(['logto.azureadConnectorClientSecret'])
          if (runtime?.values.logto?.azureadConnector?.clientId === application.clientId)
            clientSecret = runtime.secrets['logto.azureadConnectorClientSecret']
        }
        if (!clientSecret) return problem(reply, 400, 'paste a client secret for this application')
        const checked = await verifyMsTeamsApp(
          { appId: application.clientId.toLowerCase(), tenantId: teamsTenantId, clientSecret },
          fetchImpl
        )
        if (!checked.ok) return problem(reply, checked.status === 503 ? 502 : 400, checked.message, checked.code)
      }
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current?.values.logto?.browser) return problem(reply, 409, 'save Logto browser configuration first')
        let put: ReturnType<typeof logtoLoginAppPut>
        try {
          put = logtoLoginAppPut(current, params.data.provider, application, teamsTenantId)
        } catch (error) {
          return problem(reply, 400, error instanceof Error ? error.message : 'invalid login application')
        }
        const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
        return { revision: saved.revision, restartRequired: true as const, ...(teamsUrls ?? {}) }
      })
    }
  )

  // The Teams app the agent bots sit beside: the Microsoft sign-in application, its home tenant and its sealed secret.
  const msTeamsApp = async () => {
    const runtime = await deps.store.getRuntime(['logto.azureadConnectorClientSecret', 'msTeams.blueprintClientSecret'])
    const appId = runtime?.values.logto?.azureadConnector?.clientId
    const tenantId = runtime?.values.msTeams?.tenantId
    const clientSecret = runtime?.secrets['logto.azureadConnectorClientSecret']
    if (!runtime || !appId || !tenantId || !clientSecret) return undefined
    return {
      app: { appId: appId.toLowerCase(), tenantId, clientSecret },
      stored: runtime.values.msTeams?.agentBots ?? undefined,
      storedSecret: runtime.secrets['msTeams.blueprintClientSecret']
    }
  }
  const agentBotsProblem = (reply: FastifyReply, check: Exclude<MsTeamsAgentBotsCheck, { ok: true }>) =>
    problem(
      reply,
      check.reason === 'unavailable' ? 502 : 400,
      MSTEAMS_AGENT_BOTS_PROBLEMS[check.reason],
      `MSTEAMS_AGENT_BOTS_${check.reason.toUpperCase()}`
    )
  const storeAgentBots = (agentBots: Parameters<typeof msTeamsAgentBotsPut>[1]) =>
    serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current?.values.msTeams)
        return { refused: { status: 409, message: 'configure the Teams app before its agent bots' } }
      let put: ReturnType<typeof msTeamsAgentBotsPut>
      try {
        put = msTeamsAgentBotsPut(current, agentBots)
      } catch (error) {
        return {
          refused: { status: 400, message: error instanceof Error ? error.message : 'invalid agent bots configuration' }
        }
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      return {
        revision: saved.revision,
        restartRequired: true as const,
        ...(agentBots ? { blueprintId: agentBots.blueprintId } : {})
      }
    })
  const saveAgentBots = async (reply: FastifyReply, agentBots: Parameters<typeof msTeamsAgentBotsPut>[1]) => {
    const saved = await storeAgentBots(agentBots)
    return saved.refused ? problem(reply, saved.refused.status, saved.refused.message) : saved
  }

  // Agent bots (teams-integration.md §8.6.3): a blueprint entered by its ID and a secret, checked before it is saved.
  app.post(
    '/api/v1/configure/msteams-agent-bots',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const parsed = ConfigureMsTeamsAgentBotsBody.safeParse(request.body)
      if (!parsed.success)
        return problem(reply, 400, 'a blueprint ID, an Azure subscription ID and a resource group name are required')
      const agentBots = parsed.data.agentBots
      if (!agentBots) return saveAgentBots(reply, null)
      const teams = await msTeamsApp()
      if (!teams) return problem(reply, 409, 'configure the Teams app before its agent bots')
      // Only the same blueprint keeps its sealed secret, and that secret is checked like a new one.
      const clientSecret =
        agentBots.clientSecret ?? (teams.stored?.blueprintId === agentBots.blueprintId ? teams.storedSecret : undefined)
      if (!clientSecret) return problem(reply, 400, 'paste a client secret for this blueprint')
      const check = await new MsTeamsAgentBotClient({
        app: teams.app,
        agentBots: { ...agentBots, clientSecret },
        fetch: fetchImpl
      }).check()
      if (!check.ok) return agentBotsProblem(reply, check)
      return saveAgentBots(reply, agentBots)
    }
  )

  // Create blueprint: made through Graph with the Teams application's own permissions, its secret sealed and never shown.
  app.post(
    '/api/v1/configure/msteams-agent-bots/blueprint',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const parsed = CreateMsTeamsBlueprintBody.safeParse(request.body)
      if (!parsed.success)
        return problem(
          reply,
          400,
          'your Microsoft Entra user, an Azure subscription ID and a resource group name are required'
        )
      const { operator, ...azure } = parsed.data
      const teams = await msTeamsApp()
      if (!teams) return problem(reply, 409, 'configure the Teams app before its agent bots')
      if (teams.stored) return problem(reply, 409, 'clear the saved blueprint before creating another')
      // Azure is checked first, so no blueprint is made that could not be saved.
      const ready = await checkMsTeamsAgentBotsAzure(teams.app, azure, fetchImpl)
      if (!ready.ok) return agentBotsProblem(reply, ready)
      let created: Awaited<ReturnType<typeof createMsTeamsBlueprint>>
      try {
        created = await createMsTeamsBlueprint(
          teams.app,
          { displayName: 'AgentConnect agents', operator },
          fetchImpl,
          deps.msTeamsBlueprintWait
        )
      } catch (error) {
        if (error instanceof MsTeamsBlueprintIncomplete)
          return problem(
            reply,
            502,
            `Microsoft created blueprint ${error.blueprintId} but did not finish it. Add a client secret to it in the Microsoft Entra admin center and enter its ID here, or delete it and try again.`,
            'MSTEAMS_BLUEPRINT_INCOMPLETE'
          )
        if (error instanceof MsTeamsAgentBotError && !error.transient)
          return problem(
            reply,
            400,
            'Microsoft Graph refused to create the blueprint. Grant the Teams application the three application permissions listed here with administrator consent, and check that your Microsoft Entra user exists in its home tenant.',
            'MSTEAMS_BLUEPRINT_REFUSED'
          )
        return problem(reply, 502, MSTEAMS_AGENT_BOTS_PROBLEMS.unavailable, 'MSTEAMS_AGENT_BOTS_UNAVAILABLE')
      }
      const agentBots = { blueprintId: created.blueprintId, clientSecret: created.clientSecret, ...azure }
      // The secret is sealed before the last check, which only waits for it to take effect: a failure there leaves a saved blueprint to check again.
      const saved = await storeAgentBots(agentBots)
      if (saved.refused) return problem(reply, saved.refused.status, saved.refused.message)
      const check = await new MsTeamsAgentBotClient({
        app: teams.app,
        agentBots,
        fetch: fetchImpl,
        ...(deps.msTeamsBlueprintWait ? { wait: deps.msTeamsBlueprintWait } : {})
      }).check({ settle: true })
      return { ...saved, check: check.ok ? 'ok' : check.reason }
    }
  )

  app.post(
    '/api/v1/configure/regional-login-app',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const parsed = ConfigureRegionalLoginAppBody.safeParse(request.body)
      if (!parsed.success) return problem(reply, 400, 'a valid regional App ID is required')
      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'save deployment settings before configuring a regional App')
        const { region, app: regionalApp } = parsed.data
        const secretKey = `${region}.loginAppSecret` as const
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          values: {
            ...current.values,
            [region]: regionalApp ? { loginAppId: regionalApp.appId } : null
          },
          secrets: regionalApp?.appSecret
            ? { [secretKey]: regionalApp.appSecret }
            : regionalApp === null
              ? { [secretKey]: null }
              : undefined
        })
        return { region, revision: saved.revision, restartRequired: true as const }
      })
    }
  )

  app.get(
    '/api/v1/check/regional-login-app/:region',
    { preHandler: requireDiagnosticAccess },
    async (request, reply) => {
      const parsed = z.strictObject({ region: z.enum(['feishu', 'lark']) }).safeParse(request.params)
      if (!parsed.success) return problem(reply, 400, 'choose Feishu or Lark')
      const { region } = parsed.data
      const secretKey = `${region}.loginAppSecret` as const
      const runtime = await deps.store.getRuntime([secretKey])
      const regionalApp = runtime?.values[region]
      const appSecret = runtime?.secrets[secretKey]
      if (!regionalApp || !appSecret) {
        return problem(reply, 409, `${region === 'feishu' ? 'Feishu' : 'Lark'} App credentials are not configured`)
      }

      const label = region === 'feishu' ? 'Feishu' : 'Lark'
      const connectorDiff: Array<{ field: string; current: unknown; expected: unknown }> = []
      let connector: LogtoNamedConnector | undefined
      let connectorStatus: 'ok' | 'mismatch' | 'unavailable' = 'ok'
      try {
        connector = await resolveRegionalLogtoConnector(region)
        if (!connector) {
          connectorStatus = 'mismatch'
          connectorDiff.push({
            field: 'Logto connector',
            current: 'Missing',
            expected: `OAuth 2.0 connector named ${REGIONAL_LOGTO_CONNECTOR_NAMES[region]}`
          })
        } else {
          if (connector.connectorId !== 'oauth2') {
            connectorStatus = 'mismatch'
            connectorDiff.push({
              field: 'Logto connector type',
              current: connector.connectorId,
              expected: 'oauth2'
            })
          }
          if (connector.clientId !== regionalApp.loginAppId) {
            connectorStatus = 'mismatch'
            connectorDiff.push({
              field: 'Logto connector client ID',
              current: connector.clientId,
              expected: regionalApp.loginAppId
            })
          }
          // A tenant admin sets the address Feishu and Lark return, so it must not become the account email.
          if (connector.emailSync !== 'off') {
            connectorStatus = 'mismatch'
            connectorDiff.push(
              connector.emailSync === 'unsupported'
                ? {
                    field: 'Logto version',
                    current: 'OAuth 2.0 connector without Disable Email Sync',
                    expected: 'Logto 1.46.0 or later'
                  }
                : { field: 'Logto connector Disable Email Sync', current: 'Off', expected: 'On' }
            )
          }
        }
      } catch (error) {
        connectorStatus =
          error instanceof LogtoManagementError && error.code === 'LOGTO_UNAVAILABLE' ? 'unavailable' : 'mismatch'
        connectorDiff.push({
          field: 'Logto connector',
          current: error instanceof Error ? error.message : 'Could not query Logto',
          expected: `One OAuth 2.0 connector named ${REGIONAL_LOGTO_CONNECTOR_NAMES[region]}`
        })
      }

      const result = await auditFeishuAppSetup(regionalApp.loginAppId, appSecret, region, {
        ...(connector
          ? { redirectUris: socialRedirectUris(logtoEndpoint, connector.id, localAuthBootstrap.services.web) }
          : {})
      })
      const diff = [...connectorDiff, ...result.diff]
      const mismatch = connectorStatus === 'mismatch' || result.status === 'invalid' || result.status === 'mismatch'
      const unavailable = connectorStatus === 'unavailable' || result.status === 'unavailable'
      const status = mismatch ? ('fail' as const) : unavailable ? ('unknown' as const) : ('pass' as const)
      return {
        provider: region,
        status,
        connector: connector
          ? { id: connector.id, name: connector.name, type: connector.connectorId, clientId: connector.clientId }
          : null,
        diff,
        message:
          status === 'pass'
            ? `${label} Logto connector ${connector!.id} and published App${result.version ? ` version ${result.version}` : ''} match.`
            : result.status === 'invalid'
              ? `${label} rejected the saved App ID or secret.`
              : status === 'fail'
                ? `${label} App or Logto OAuth 2.0 connector needs an update.`
                : `${label} App or Logto connector could not be audited${result.message ? `: ${result.message}` : '.'}`
      }
    }
  )

  app.post(
    '/api/v1/create/regional-login-app/start',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const parsed = CreateRegionalLoginAppBody.safeParse(request.body)
      if (!parsed.success) return problem(reply, 400, 'choose Feishu or Lark and enter an App name')
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before creating a regional App')
      if (current.values[parsed.data.region]) {
        return problem(reply, 409, `${parsed.data.region === 'feishu' ? 'Feishu' : 'Lark'} is already configured`)
      }
      let begun: Awaited<ReturnType<FeishuRegistrationProvider['begin']>>
      try {
        begun = await feishuRegistrationProvider.begin(parsed.data.name, parsed.data.region)
      } catch {
        return problem(reply, 502, 'Could not start regional App creation. Please try again.')
      }
      const id = randomBytes(24).toString('base64url')
      const now = Date.now()
      regionalAppFlows.set(id, {
        region: parsed.data.region,
        providerDomain: begun.providerDomain,
        deviceCode: begun.deviceCode,
        intervalMs: begun.intervalMs,
        nextPollAt: now,
        expiresAt: now + begun.expiresInMs
      })
      return {
        id,
        region: parsed.data.region,
        authorizationUrl: begun.authorizationUrl,
        expiresAt: new Date(now + begun.expiresInMs).toISOString()
      }
    }
  )

  app.get(
    '/api/v1/create/regional-login-app/:id',
    { preHandler: requireConfigurationAccess },
    async (request, reply) => {
      const parsed = z.strictObject({ id: z.string().min(1) }).safeParse(request.params)
      if (!parsed.success) return problem(reply, 400, 'invalid regional App creation id')
      const flow = regionalAppFlows.get(parsed.data.id)
      if (!flow) return problem(reply, 404, 'regional App creation was not found or has expired')
      const now = Date.now()
      if (now >= flow.expiresAt) {
        regionalAppFlows.delete(parsed.data.id)
        return { status: 'failed' as const, reason: 'expired' as const }
      }
      if (now < flow.nextPollAt) {
        return { status: 'pending' as const, retryAfterMs: flow.nextPollAt - now }
      }

      let result: Awaited<ReturnType<FeishuRegistrationProvider['poll']>>
      try {
        result = await feishuRegistrationProvider.poll(flow.providerDomain, flow.deviceCode)
      } catch {
        flow.nextPollAt = now + flow.intervalMs
        return { status: 'pending' as const, retryAfterMs: flow.intervalMs }
      }
      if (result.outcome === 'pending' || result.outcome === 'slow_down' || result.outcome === 'switch_domain') {
        if (result.outcome === 'slow_down') flow.intervalMs += 5_000
        if (result.outcome === 'switch_domain') flow.providerDomain = result.providerDomain
        flow.nextPollAt = now + (result.outcome === 'switch_domain' ? 0 : flow.intervalMs)
        return { status: 'pending' as const, retryAfterMs: Math.max(250, flow.nextPollAt - now) }
      }
      if (result.outcome !== 'authorized') {
        regionalAppFlows.delete(parsed.data.id)
        return { status: 'failed' as const, reason: result.outcome }
      }
      const resolvedRegion = result.region ?? flow.region
      if (resolvedRegion !== flow.region) {
        regionalAppFlows.delete(parsed.data.id)
        return problem(reply, 409, 'The approved App belongs to the other regional platform. Use its matching card.')
      }

      return serializeMutation(async () => {
        const current = await deps.store.getAdmin()
        if (!current) return problem(reply, 409, 'deployment settings are no longer available')
        if (current.values[flow.region]) {
          regionalAppFlows.delete(parsed.data.id)
          return problem(
            reply,
            409,
            `${flow.region === 'feishu' ? 'Feishu' : 'Lark'} was configured by another session`
          )
        }
        const secretKey = `${flow.region}.loginAppSecret` as const
        const saved = await deps.store.replace({
          expectedRevision: current.revision,
          values: { ...current.values, [flow.region]: { loginAppId: result.appId } },
          secrets: { [secretKey]: result.appSecret }
        })
        regionalAppFlows.delete(parsed.data.id)
        return {
          status: 'completed' as const,
          region: flow.region,
          appId: result.appId,
          revision: saved.revision,
          restartRequired: true as const
        }
      })
    }
  )

  app.post('/api/v1/create/slack', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = CreateSlackBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'Slack App name and configuration token are required')
    return serializeMutation(async () => {
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before creating a Slack App')
      if (current.values.slack) return problem(reply, 409, 'a deployment Slack App is already configured')
      let manifest: Record<string, unknown>
      try {
        const browser = current.values.logto?.browser
        if (parsed.data.connectLogto && !browser) {
          return problem(reply, 409, 'save Logto browser configuration before enabling Slack sign-in')
        }
        manifest = buildSlackDeploymentManifest(
          slackProviderAppConfig(localAuthBootstrap.services),
          parsed.data.name,
          parsed.data.connectLogto && browser
            ? {
                logtoEndpoint,
                connectorId: (await resolveLogtoConnectorIds()).slack ?? LOGTO_SLACK_CONNECTOR_ID
              }
            : undefined
        )
      } catch (error) {
        return problem(reply, 409, error instanceof Error ? error.message : 'Slack App configuration is incomplete')
      }

      const created = await slackConfigApi.createApp(parsed.data.configToken, manifest)
      if (!created.ok) return problem(reply, 502, `Slack App creation failed: ${created.error}`)
      const credentials = created.app
      const put = slackDeploymentPut(current, credentials, parsed.data.connectLogto)
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })

      try {
        const exported = await slackConfigApi.exportApp(parsed.data.configToken, credentials.appId)
        if (!exported.ok) throw new Error(exported.error)
        const missing = auditSlackManifest(exported.manifest, manifest)
        if (missing.length > 0) throw new Error(`missing ${missing.join(', ')}`)
      } catch (error) {
        return problem(
          reply,
          502,
          `Slack App ${credentials.appId} was created and saved, but manifest verification failed: ${(error as Error).message}`,
          'SLACK_APP_VERIFICATION_FAILED'
        )
      }

      return {
        operation: 'create.slack' as const,
        app: { id: credentials.appId },
        revision: saved.revision,
        restartRequired: true as const
      }
    })
  })

  app.get('/api/v1/check/github', { preHandler: requireDiagnosticAccess }, async (_request, reply) => {
    const runtime = await deps.store.getRuntime(['github.privateKeyB64'])
    const github = runtime?.values.github
    const privateKey = runtime?.secrets['github.privateKeyB64']
    if (!runtime || !github || !privateKey) {
      return problem(reply, 409, 'the deployment GitHub App is not fully configured')
    }
    let manifest: Record<string, unknown>
    try {
      manifest = expectedGithubManifest(runtime.values, await resolveLogtoConnectorIds())
    } catch (error) {
      return problem(reply, 409, error instanceof Error ? error.message : 'GitHub App configuration is incomplete')
    }
    let audited: Awaited<ReturnType<typeof auditGithubApp>>
    try {
      audited = await auditGithubApp(github, privateKey, manifest, fetchImpl)
    } catch (error) {
      return problem(reply, 502, error instanceof Error ? error.message : 'GitHub App settings could not be checked')
    }
    const expectedUrls = githubConfiguredUrls(providerAppConfig(localAuthBootstrap.services), manifest)
    const missing = [...audited.missing]
    const unverified = ['setup_url', 'callback_urls', 'webhook_active']
    const diff = audited.diff.map(({ field, current, expected }) => ({ field, current, expected }))
    diff.push(
      {
        field: 'Setup URL',
        current: "Can't verify automatically",
        expected: expectedUrls.setupUrl
      },
      {
        field: 'Callback URLs',
        current: "Can't verify automatically",
        expected: expectedUrls.callbackUrls
      },
      {
        field: 'Webhook active',
        current: "Can't verify automatically",
        expected: expectedUrls.webhookActive
      }
    )
    return {
      provider: 'github' as const,
      status: missing.length > 0 ? ('fail' as const) : unverified.length > 0 ? ('unknown' as const) : ('pass' as const),
      missing: [...new Set(missing)],
      unverified,
      diff,
      expected: expectedUrls,
      settingsUrl: audited.app.settingsUrl,
      note: "GitHub exposes permissions, events, external URL, and webhook URL to this check. Callback, setup, and webhook-active settings can't be verified automatically."
    }
  })

  app.post('/api/v1/check/slack', { preHandler: requireDiagnosticAccess }, async (request, reply) => {
    const parsed = CheckSlackBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a Slack App configuration token is required')
    const current = await deps.store.getAdmin()
    const slack = current?.values.slack
    if (!current || !slack) return problem(reply, 409, 'the deployment Slack App is not configured')
    let manifest: Record<string, unknown>
    try {
      manifest = expectedSlackManifest(current.values, await resolveLogtoConnectorIds())
    } catch (error) {
      return problem(reply, 409, error instanceof Error ? error.message : 'Slack App configuration is incomplete')
    }
    const exported = await slackConfigApi.exportApp(parsed.data.configToken, slack.appId)
    if (!exported.ok) return problem(reply, 502, `Slack App settings could not be checked: ${exported.error}`)
    const actual = exported.manifest
    const manifestDiff = diffSlackManifest(actual, manifest)
    const missing = auditSlackManifest(actual, manifest)
    const expected = slackConfiguredUrls(manifest)
    let observed: ReturnType<typeof slackConfiguredUrls> | null = null
    try {
      observed = slackConfiguredUrls(actual)
    } catch {
      // The stable missing field names still explain malformed exported URLs.
    }
    return {
      provider: 'slack' as const,
      status: missing.length === 0 ? ('pass' as const) : ('fail' as const),
      missing,
      diff: manifestDiff.map(({ field, current, expected }) => ({ field, current, expected })),
      actual: observed,
      expected,
      settingsUrl: `https://api.slack.com/apps/${encodeURIComponent(slack.appId)}`,
      restartRequired: false as const
    }
  })

  app.post('/api/v1/check/mattermost', { preHandler: requireDiagnosticAccess }, async (request, reply) => {
    const parsed = CheckMattermostBody.safeParse(request.body ?? {})
    if (!parsed.success) return problem(reply, 400, 'a valid Mattermost server URL is required')
    const serverUrl =
      parsed.data.serverUrl ?? (await deps.store.getAdmin())?.values.logto?.mattermostConnector?.serverUrl
    if (!serverUrl) return problem(reply, 400, 'a Mattermost server URL is required')
    const probe = await probeMattermostInstance(serverUrl, deps.fetch, deps.mattermostLookup)
    return { ...probe, ok: probe.status === 'ok', blocksSave: probeMattermostBlocksSave(probe) }
  })

  // The deployment app's manifest is the one thing `check/slack` can see but not fix: `SLACK_BOT_SCOPES`
  // grows with releases while the app on Slack keeps the set it was created with, and a Slack-side
  // reinstall then grants only that stale set. This applies the same diff the check reports.
  app.post('/api/v1/reconcile/slack', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = CheckSlackBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'a Slack App configuration token is required')
    const current = await deps.store.getAdmin()
    const slack = current?.values.slack
    if (!current || !slack) return problem(reply, 409, 'the deployment Slack App is not configured')
    let manifest: Record<string, unknown>
    try {
      manifest = expectedSlackManifest(current.values, await resolveLogtoConnectorIds())
    } catch (error) {
      return problem(reply, 409, error instanceof Error ? error.message : 'Slack App configuration is incomplete')
    }
    const settingsUrl = `https://api.slack.com/apps/${encodeURIComponent(slack.appId)}`
    const exported = await slackConfigApi.exportApp(parsed.data.configToken, slack.appId)
    if (!exported.ok) return problem(reply, 502, `Slack App settings could not be read: ${exported.error}`)
    const before = auditSlackManifest(exported.manifest, manifest)
    if (before.length === 0) {
      return {
        provider: 'slack' as const,
        status: 'pass' as const,
        applied: [] as string[],
        missing: [] as string[],
        diff: [],
        permissionsUpdated: false,
        settingsUrl,
        restartRequired: false as const
      }
    }
    const updated = await slackConfigApi.updateApp(
      parsed.data.configToken,
      slack.appId,
      reconcileSlackManifest(exported.manifest, manifest)
    )
    if (!updated.ok) return problem(reply, 502, `Slack App settings could not be updated: ${updated.error}`)
    // Re-read rather than trust the write: what Slack kept is the only truth the badge may show.
    const after = await slackConfigApi.exportApp(parsed.data.configToken, slack.appId)
    if (!after.ok)
      return problem(reply, 502, `Slack App settings were updated but could not be re-read: ${after.error}`)
    const missing = auditSlackManifest(after.manifest, manifest)
    return {
      provider: 'slack' as const,
      status: missing.length === 0 ? ('pass' as const) : ('fail' as const),
      applied: before.filter((id) => !missing.includes(id)),
      missing,
      diff: diffSlackManifest(after.manifest, manifest).map(({ field, current, expected }) => ({
        field,
        current,
        expected
      })),
      // Scopes changed ⇒ every workspace must reinstall to pick them up; Slack says so on the update.
      permissionsUpdated: updated.permissionsUpdated,
      settingsUrl,
      restartRequired: false as const
    }
  })

  // Step one of SSO: Logto mints the connector, and its URLs go to the identity provider's team.
  app.post('/api/v1/create/sso', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = CreateSsoBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'an SSO protocol (oidc or saml) and a display name are required')
    return serializeMutation(async () => {
      const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
      const config = logtoConfig(runtime, logtoManagementEndpoint)
      if (!runtime || !config) return problem(reply, 409, 'save the Logto Management API configuration first')
      if (!runtime.values.logto?.browser) return problem(reply, 409, 'save Logto browser configuration first')
      const { protocol, name } = parsed.data
      // Refused before Logto is touched: creating a connector deletes the one of the other protocol, and the document would then refuse this one.
      if (protocol === 'saml' && runtime.values.emailSignIn) {
        return problem(
          reply,
          409,
          'a SAML connector cannot be used while email sign-in is on: SAML marks no address as verified. Turn email sign-in off first.'
        )
      }
      const client = deps.makeLogtoSetupClient?.(config) ?? new LogtoAdminClaimClient(config)
      const created = await client.createSsoConnector({
        providerName: protocol === 'oidc' ? 'OIDC' : 'SAML',
        displayName: name
      })
      const kept = runtime.values.logto.ssoConnector
      const saved =
        kept?.connectorId === created.id && kept.protocol === protocol
          ? null
          : await deps.store.replace({
              expectedRevision: runtime.revision,
              ...logtoSsoConnectorCreatedPut(runtime, { connectorId: created.id, protocol, name })
            })
      return {
        revision: saved?.revision ?? runtime.revision,
        connectorId: created.id,
        protocol,
        ...ssoServiceProviderUrls(logtoEndpoint, created.id, protocol)
      }
    })
  })

  // Step two: the identity provider's details; the caller then runs reconcile/logto. Null removes SSO sign-in.
  app.post('/api/v1/configure/sso', { preHandler: requireConfigurationAccess }, async (request, reply) => {
    const parsed = ConfigureSsoBody.safeParse(request.body)
    if (!parsed.success) return problem(reply, 400, 'invalid SSO connector settings')
    return serializeMutation(async () => {
      // A newly chosen organization must exist; a saved one that has gone stays until the operator picks again.
      const chosen = parsed.data.connector?.memberOrganization
      if (chosen && deps.organizations && !(await deps.organizations.list()).some((org) => org.id === chosen)) {
        const saved = (await deps.store.getAdmin())?.values.logto?.ssoConnector?.memberOrganization
        if (saved !== chosen) return problem(reply, 400, 'the chosen organization does not exist')
      }
      const current = await deps.store.getAdmin()
      if (!current) return problem(reply, 409, 'save deployment settings before configuring SSO')
      let put: ReturnType<typeof logtoSsoConnectorPut>
      try {
        put = logtoSsoConnectorPut(current, parsed.data.connector)
      } catch (error) {
        const issue = error instanceof z.ZodError ? error.issues[0] : undefined
        const message = issue
          ? `${issue.path.slice(2).join('.') || 'SSO connector'} ${issue.message}`
          : error instanceof Error
            ? error.message
            : 'invalid SSO connector settings'
        return problem(reply, 400, message)
      }
      if (!parsed.data.connector) {
        // Delete in Logto first, so a failure leaves the document still naming the connector that lives.
        const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
        const config = logtoConfig(runtime, logtoManagementEndpoint)
        if (!config) return problem(reply, 409, 'save the Logto Management API configuration first')
        const client = deps.makeLogtoSetupClient?.(config) ?? new LogtoAdminClaimClient(config)
        await client.deleteManagedSsoConnectors()
      }
      const saved = await deps.store.replace({ expectedRevision: current.revision, ...put })
      const connector = saved.values.logto?.ssoConnector
      return {
        revision: saved.revision,
        restartRequired: true as const,
        ...(connector ? ssoServiceProviderUrls(logtoEndpoint, connector.connectorId, connector.protocol) : {})
      }
    })
  })

  app.post('/api/v1/reconcile/logto', { preHandler: requireConfigurationAccess }, async (request, reply) =>
    serializeMutation(async () => {
      const parsed = ReconcileLogtoBody.safeParse(request.body ?? {})
      if (!parsed.success) return problem(reply, 400, 'invalid Logto reconciliation options')
      const secretKeys = [
        'logto.managementAppSecret',
        'logto.githubConnectorClientSecret',
        'logto.googleConnectorClientSecret',
        'logto.telegramConnectorClientSecret',
        'logto.discordConnectorClientSecret',
        'logto.azureadConnectorClientSecret',
        'logto.mattermostConnectorClientSecret',
        'logto.ssoConnectorClientSecret',
        'slack.clientSecret',
        'github.clientSecret',
        'gitlab.clientSecret'
      ] as const
      const initialRuntime = await deps.store.getRuntime(secretKeys)
      const config = logtoConfig(initialRuntime, logtoManagementEndpoint)
      if (!initialRuntime || !config) {
        return problem(reply, 409, 'save the Logto Management API configuration before creating Logto resources')
      }
      let runtime = initialRuntime
      let setup = logtoSetup(runtime, deps.publicUrl, localAuthBootstrap.services, logtoEndpoint, deps.license)
      if (!setup) {
        return problem(reply, 409, 'save Logto browser desired state before creating Logto resources')
      }
      const github = runtime.values.github
      const githubClientId = github?.clientId
      const githubSecret = runtime.secrets['github.clientSecret']
      const shouldReconnectGithub =
        setup.socialProviders.length === 0 &&
        setup.sso === null &&
        runtime.values.auth.mode === 'oidc' &&
        runtime.values.auth.socialProviders.includes('github') &&
        github !== null &&
        typeof githubClientId === 'string' &&
        githubSecret !== undefined
      if (shouldReconnectGithub) {
        const put = logtoGithubConnectorPut(runtime, {
          appId: String(github.appId),
          slug: github.slug,
          clientId: githubClientId,
          clientSecret: githubSecret
        })
        await deps.store.replace({ expectedRevision: runtime.revision, ...put })
        const refreshed = await deps.store.getRuntime(secretKeys)
        if (!refreshed) return problem(reply, 409, 'the deployment configuration changed while reconnecting GitHub')
        runtime = refreshed
        setup = logtoSetup(runtime, deps.publicUrl, localAuthBootstrap.services, logtoEndpoint, deps.license)
        if (!setup) return problem(reply, 409, 'save Logto browser desired state before creating Logto resources')
      }
      if (setup.socialProviders.length === 0 && setup.sso === null) {
        return problem(
          reply,
          409,
          'configure a Logto sign-in provider or an SSO connector before creating Logto resources'
        )
      }

      const client = deps.makeLogtoSetupClient?.(config) ?? new LogtoAdminClaimClient(config)
      const reconciled = await client.reconcileSetup(setup.desired, {
        refreshConnectorSecrets: parsed.data.refreshConnectorSecrets,
        // A connector added after email sign-in was turned on meets the same test before the sign-in page changes.
        ...(runtime.values.emailSignIn ? { noAddressCopying: true } : {})
      })
      const auth = {
        mode: 'oidc' as const,
        audience: setup.apiResource ?? reconciled.application.id,
        browserClient: {
          appId: reconciled.application.id,
          apiResource: setup.apiResource
        },
        socialProviders: setup.socialProviders,
        sso: setup.sso
      }
      const nextValues = { ...runtime.values, auth }
      const configChanged = JSON.stringify(runtime.values) !== JSON.stringify(nextValues)
      const saved = configChanged
        ? await deps.store.replace({
            expectedRevision: runtime.revision,
            values: nextValues
          })
        : null
      const changed = reconciled.changed || configChanged
      return {
        schemaVersion: '1' as const,
        operation: 'create.logto' as const,
        changed,
        revision: saved?.revision ?? runtime.revision,
        restartRequired: changed,
        application: reconciled.application,
        connectors: reconciled.connectors,
        sso: reconciled.sso,
        ssoConnectorsDeleted: reconciled.ssoConnectorsDeleted,
        signInExperienceChanged: reconciled.signInExperienceChanged,
        tokenClaimsChanged: reconciled.tokenClaimsChanged,
        accountEmailChanged: reconciled.accountEmailChanged,
        adminRoleCreated: reconciled.adminRoleCreated
      }
    })
  )

  app.get('/api/v1/check/logto', { preHandler: requireDiagnosticAccess }, async () => {
    const findings: CheckFinding[] = []
    const report = () => checkReport(findings, deps.now ?? (() => new Date()))
    const runtime = await deps.store.getRuntime([
      'logto.managementAppSecret',
      'logto.githubConnectorClientSecret',
      'logto.googleConnectorClientSecret',
      'logto.telegramConnectorClientSecret',
      'logto.discordConnectorClientSecret',
      'logto.azureadConnectorClientSecret',
      'logto.mattermostConnectorClientSecret',
      'logto.ssoConnectorClientSecret',
      'gitlab.clientSecret',
      'slack.clientSecret'
    ])

    if (!runtime) {
      findings.push({
        id: 'logto.configuration',
        status: 'fail',
        message: 'Deployment configuration has not been saved.',
        diff: [{ field: 'Logto configuration', current: 'Missing', expected: 'Configured' }]
      })
      return report()
    }
    if (!runtime.values.logto) {
      findings.push({
        id: 'logto.configuration',
        status: 'fail',
        message: 'Logto Management API configuration is missing.',
        diff: [{ field: 'Management API configuration', current: 'Missing', expected: 'Configured' }]
      })
      return report()
    }
    if (!runtime.secrets['logto.managementAppSecret']) {
      findings.push({
        id: 'logto.configuration',
        status: 'fail',
        message: 'Logto Management API application secret is missing.',
        diff: [{ field: 'Management App secret', current: 'Not configured', expected: '***' }]
      })
      return report()
    }

    findings.push({
      id: 'logto.configuration',
      status: 'pass',
      message: 'Logto Management API configuration is complete.'
    })
    const config = logtoConfig(runtime, logtoManagementEndpoint)!
    const client = deps.makeLogtoCheckClient?.(config) ?? new LogtoAdminClaimClient(config)
    const setup = logtoSetup(runtime, deps.publicUrl, localAuthBootstrap.services, logtoEndpoint, deps.license)

    try {
      await client.verifyClientCredentials()
      findings.push({
        id: 'logto.client_credentials',
        status: 'pass',
        message: 'Logto accepted the Management API client_credentials grant with scope all.'
      })
    } catch (error) {
      const status = logtoUpstreamStatus(error)
      const upstreamStatus = error instanceof LogtoManagementError ? error.status : undefined
      findings.push({
        id: 'logto.client_credentials',
        status,
        message:
          status === 'fail'
            ? `Logto rejected the Management API client_credentials grant (HTTP ${upstreamStatus}).`
            : 'The Management API client_credentials grant could not be verified because Logto or the network is unavailable.',
        diff: [
          {
            field: 'Management API credentials',
            current: status === 'fail' ? `Rejected (HTTP ${upstreamStatus})` : 'Could not check',
            expected: 'Accepted'
          }
        ]
      })
      return report()
    }

    let adminRole: Awaited<ReturnType<LogtoAdminClaimClient['inspectAdminRole']>>
    try {
      adminRole = await client.inspectAdminRole()
      findings.push({
        id: 'logto.roles_read',
        status: 'pass',
        message: 'The Management API application can read Logto roles.'
      })
    } catch (error) {
      const status = logtoUpstreamStatus(error)
      const upstreamStatus = error instanceof LogtoManagementError ? error.status : undefined
      findings.push({
        id: 'logto.roles_read',
        status,
        message:
          status === 'fail'
            ? `The Management API application cannot read Logto roles (HTTP ${upstreamStatus}).`
            : 'The Logto roles permission could not be verified because Logto or the network is unavailable.',
        diff: [
          {
            field: 'Management API roles access',
            current: status === 'fail' ? `Denied (HTTP ${upstreamStatus})` : 'Could not check',
            expected: 'Allowed'
          }
        ]
      })
      return report()
    }

    findings.push(
      adminRole.exists && adminRole.type === 'User' && adminRole.isDefault === false
        ? {
            id: 'logto.admin_role',
            status: 'pass',
            message: 'The exact non-default global User role ADMIN exists.'
          }
        : {
            id: 'logto.admin_role',
            status: 'fail',
            message: adminRole.exists
              ? 'A role named ADMIN exists, but it is not a non-default User role.'
              : 'The exact global User role ADMIN does not exist; the first administrator sign-in through Setup will create it.',
            diff: [
              {
                field: 'ADMIN role',
                current: adminRole.exists ? { type: adminRole.type, default: adminRole.isDefault } : 'Missing',
                expected: { type: 'User', default: false }
              }
            ]
          }
    )
    if (!setup) {
      findings.push({
        id: 'logto.setup_configuration',
        status: 'fail',
        message: 'Logto browser desired state is missing.',
        diff: [{ field: 'Browser application configuration', current: 'Missing', expected: 'Configured' }]
      })
      return report()
    }
    let setupInspection: Awaited<ReturnType<LogtoAdminClaimClient['inspectSetup']>>
    try {
      setupInspection = await client.inspectSetup(setup.desired)
    } catch (error) {
      const status = logtoUpstreamStatus(error)
      findings.push({
        id: 'logto.setup_configuration',
        status,
        message:
          status === 'fail'
            ? 'Logto browser resources are invalid or ambiguous.'
            : 'Logto browser resources could not be checked because Logto or the network is unavailable.',
        diff: [
          {
            field: 'Browser resources',
            current: status === 'fail' ? 'Invalid or ambiguous' : 'Could not check',
            expected: 'Configured once'
          }
        ]
      })
      return report()
    }
    findings.push(
      setupInspection.application.exists && setupInspection.application.matches
        ? {
            id: 'logto.application',
            status: 'pass',
            message: `Logto SPA ${setupInspection.application.id} has all required redirects.`
          }
        : {
            id: 'logto.application',
            status: 'fail',
            message: setupInspection.application.exists
              ? 'The selected Logto SPA is missing one or more required redirects.'
              : 'The AgentConnect Logto SPA does not exist.',
            diff: setupInspection.application.diff
          }
    )
    const invalidConnectors = setupInspection.connectors
      .filter((connector) => !connector.exists || !connector.matches)
      .map((connector) => connector.target)
    findings.push(
      invalidConnectors.length === 0
        ? {
            id: 'logto.connectors',
            status: 'pass',
            message: 'All configured Logto social connectors match their saved OAuth clients.'
          }
        : {
            id: 'logto.connectors',
            status: 'fail',
            message: `Missing or mismatched Logto social connectors: ${invalidConnectors.join(', ')}.`,
            diff: setupInspection.connectors
              .filter((connector) => !connector.exists || !connector.matches)
              .flatMap((connector) => connector.diff)
          }
    )
    if (setupInspection.sso) {
      findings.push(
        setupInspection.sso.matches
          ? {
              id: 'logto.sso_connector',
              status: 'pass',
              message: `Logto SSO connector ${setupInspection.sso.id} matches its saved identity provider.`
            }
          : {
              id: 'logto.sso_connector',
              status: 'fail',
              message:
                !setup.sso && setupInspection.sso.exists
                  ? 'SSO sign-in was removed, but its Logto SSO connector still exists; apply expected settings to delete it.'
                  : setupInspection.sso.exists
                    ? 'The Logto SSO connector differs from its saved identity provider.'
                    : 'The Logto SSO connector no longer exists; create it again.',
              diff: setupInspection.sso.diff
            }
      )
    }
    if (setupInspection.tokenClaims) {
      findings.push(
        setupInspection.tokenClaims.matches
          ? {
              id: 'logto.token_claims',
              status: 'pass',
              message: 'Logto access tokens carry the sign-in method organization SSO and email sign-in check.'
            }
          : {
              id: 'logto.token_claims',
              status: 'fail',
              message:
                'Logto access tokens do not carry the sign-in method, so members with addresses on an organization’s verified domains cannot open it, and nobody signs in by an emailed link.',
              diff: setupInspection.tokenClaims.diff
            }
      )
    }
    if (setupInspection.accountEmail) {
      findings.push(
        setupInspection.accountEmail.matches
          ? {
              id: 'logto.account_email',
              status: 'pass',
              message: 'Members cannot edit their own address in the Logto account center.'
            }
          : {
              id: 'logto.account_email',
              status: 'fail',
              message:
                'Members can edit their own address in the Logto account center, so one could move it out of an organization’s verified domains and leave its SSO rule.',
              diff: setupInspection.accountEmail.diff
            }
      )
    }
    findings.push(
      setupInspection.signInExperienceMatches
        ? {
            id: 'logto.sign_in_experience',
            status: 'pass',
            message: 'Logto sign-in methods match the deployment configuration.'
          }
        : {
            id: 'logto.sign_in_experience',
            status: 'fail',
            message: 'Logto sign-in methods do not match the deployment configuration.',
            diff: setupInspection.signInExperienceDiff
          }
    )
    // Sign-in by an emailed link trusts every address on an account (email-link-sign-in.md §6), so what could write one is checked on every run.
    if (runtime.values.emailSignIn && client.inspectEmailSignIn) {
      try {
        const emailSignIn = await client.inspectEmailSignIn()
        findings.push(
          emailSignIn.copying.length > 0
            ? {
                id: 'logto.email_sign_in',
                status: 'fail',
                message: 'Email sign-in is on while a Logto connector can copy an unproven address onto accounts.',
                diff: emailSyncDiff(emailSignIn.copying)
              }
            : {
                id: 'logto.email_sign_in',
                status: 'pass',
                message: emailSignIn.mailConnector
                  ? 'No Logto connector can place an unproven address on an account. Logto has a mail connector: an address it verifies itself signs in only where a link would be sent to it.'
                  : 'No Logto connector can place an unproven address on an account.'
              }
        )
      } catch {
        findings.push({
          id: 'logto.email_sign_in',
          status: 'unknown',
          message: 'The Logto connectors could not be read, so email sign-in was not checked.',
          diff: [{ field: 'Logto connectors', current: 'Could not check', expected: 'Checked' }]
        })
      }
    }
    return report()
  })

  // Local-only first-admin assignment. The Setup page calls this
  // automatically after the first OIDC sign-in. It verifies a real identity
  // without the role, then the Management API creates the exact global User
  // role ADMIN (if absent) and assigns that operator. Every ordinary config
  // route continues to require a fresh token carrying roles:[..., "ADMIN"].
  app.post('/api/v1/bootstrap/claim', { preHandler: requireLocal }, async (request, reply) =>
    serializeMutation(async () => {
      const runtime = await deps.store.getRuntime(['logto.managementAppSecret'])
      if (!runtime || runtime.values.auth.mode !== 'oidc' || !runtime.values.logto) {
        return problem(reply, 409, 'save OIDC and Logto Management API configuration before claiming ADMIN')
      }
      const claimedFor = deploymentAdminClaimKey(runtime.values, localAuthBootstrap.issuer)
      const admin = await deps.store.getAdmin()
      if (!claimedFor || admin?.revision !== runtime.revision) {
        return problem(reply, 409, 'deployment configuration changed while ADMIN was being claimed')
      }
      if (admin.adminClaimedFor === claimedFor) {
        return problem(reply, 409, 'ADMIN has already been claimed for this OIDC application', 'ADMIN_ALREADY_CLAIMED')
      }
      const managementSecret = runtime.secrets['logto.managementAppSecret']
      if (!managementSecret) {
        return problem(reply, 409, 'the Logto Management API secret is not configured')
      }

      let principal: SetupPrincipal
      try {
        principal = await authenticator.authenticate(request.headers.authorization, false)
      } catch (error) {
        if (!(error instanceof SetupAuthError)) throw error
        return authFailure(reply, error)
      }

      const logto = runtime.values.logto
      const claimClient =
        deps.makeLogtoClaimClient?.({
          endpoint: logtoManagementEndpoint,
          appId: logto.managementAppId,
          appSecret: managementSecret,
          resource: logto.managementResource
        }) ??
        new LogtoAdminClaimClient({
          endpoint: logtoManagementEndpoint,
          appId: logto.managementAppId,
          appSecret: managementSecret,
          resource: logto.managementResource
        })
      await claimClient.assignAdmin(principal.subject)
      await deps.store.markAdminClaimed(runtime.revision, claimedFor)
      return { claimed: true, reloginRequired: true }
    })
  )

  return app
}

/** Run the Setup Server. */
export async function serveSetupServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadSetupServerProcessConfig(env)
  const host = config.HOST
  const port = config.PORT
  const publicUrl = env.SETUP_SERVER_URL ?? `http://localhost:${port}`
  const deploymentEnvironment = loadDeploymentEnvironment(env)
  if (!isLoopbackHostname(host) && !config.SETUP_SERVER_ALLOW_CONTAINER_PROXY) {
    throw new Error('Setup Server may bind outside loopback only behind an isolated local port forward')
  }
  const handle = openDeploymentConfigStore({
    databaseUrl: config.DATABASE_URL,
    // The no-document GitLab axis this deployment already serves: a first write
    // that would move it while GitLab state exists is refused.
    ...(env.GITLAB_BASE_URL ? { gitlabBaseUrl: env.GITLAB_BASE_URL } : {}),
    // The same for the Gitea axis (gitea-integration.md §3).
    ...(env.GITEA_BASE_URL ? { giteaBaseUrl: env.GITEA_BASE_URL } : {}),
    SECRET_CIPHER: config.SECRET_CIPHER,
    VAULT_TRANSIT_KEY: config.VAULT_TRANSIT_KEY,
    VAULT_TRANSIT_MOUNT: config.VAULT_TRANSIT_MOUNT,
    VAULT_JWT_PATH: config.VAULT_JWT_PATH,
    VAULT_AUTH_MOUNT: config.VAULT_AUTH_MOUNT,
    ...(config.GCP_KMS_KEY ? { GCP_KMS_KEY: config.GCP_KMS_KEY } : {}),
    ...(config.VAULT_ADDR ? { VAULT_ADDR: config.VAULT_ADDR } : {}),
    ...(config.VAULT_NAMESPACE ? { VAULT_NAMESPACE: config.VAULT_NAMESPACE } : {}),
    ...(config.VAULT_TOKEN ? { VAULT_TOKEN: config.VAULT_TOKEN } : {}),
    ...(config.VAULT_JWT_ROLE ? { VAULT_JWT_ROLE: config.VAULT_JWT_ROLE } : {})
  })
  const app = buildSetupServer(
    {
      store: handle.store,
      license: await loadLicense(env, config.DATABASE_URL),
      organizations: handle.organizations,
      pushStatus: handle.pushStatus,
      publicUrl,
      allowContainerLoopbackProxy: config.SETUP_SERVER_ALLOW_CONTAINER_PROXY,
      startupPush: startupPushOf(env),
      localAuthBootstrap: {
        issuer: deploymentEnvironment.issuer,
        managementEndpoint: deploymentEnvironment.managementEndpoint,
        adminEndpoint: config.LOGTO_ADMIN_ENDPOINT,
        services: deploymentEnvironment.services
      }
    },
    { logger: true }
  )
  try {
    await app.listen({ host, port })
    app.log.info(`Setup Server listening at ${publicUrl}`)
    await new Promise<void>((resolve) => {
      const stop = () => resolve()
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
  } finally {
    await app.close()
    await handle.close()
  }
}
