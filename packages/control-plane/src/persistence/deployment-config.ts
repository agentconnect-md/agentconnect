/**
 * Deployment-wide desired state.
 *
 * This is deliberately a typed product document, not an arbitrary env map.
 * Database/bootstrap/Vault/process settings stay in the boot environment. The
 * settings below are safe to load after Prisma and SecretCipher are available,
 * and take effect on the next process restart.
 *
 * Secret values are structurally write-only on the admin path: ordinary reads
 * expose only configured state, a stable fingerprint, and the last update time.
 * Only {@link DeploymentConfigStore.getRuntime} returns opened values.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SecretCipher } from '../secrets/cipher.js'
import { DEPLOYMENT_SCOPE } from '../secrets/scope.js'
import { GITLAB_DEFAULT_BASE_URL, normalizeGitlabBaseUrl } from '../gitlab/config.js'
import { GITEA_DEFAULT_BASE_URL, normalizeGiteaBaseUrl } from '../gitea/config.js'
import { normalizeMattermostServerUrl } from '../platforms/mattermost/server-url.js'

export const DEPLOYMENT_CONFIG_SCHEMA_VERSION = 1 as const

const HttpUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'must use HTTP or HTTPS' })
    }
    if (url.username || url.password) {
      ctx.addIssue({ code: 'custom', message: 'must not contain credentials' })
    }
    if (url.search || url.hash) {
      ctx.addIssue({ code: 'custom', message: 'must not contain query parameters or fragments' })
    }
  })

const NullableUrlSchema = HttpUrlSchema.nullable()

const AuthSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({
    mode: z.literal('oidc'),
    audience: z.string().min(1),
    browserClient: z.strictObject({
      appId: z.string().min(1),
      apiResource: NullableUrlSchema
    }),
    // Provider ids are deployment data (for example github, google, lark), not a closed core enum.
    socialProviders: z.array(z.string().trim().min(1)),
    // The SSO connector the console signs in through; null when the deployment offers none.
    sso: z
      .strictObject({ connectorId: z.string().trim().min(1), name: z.string().trim().min(1) })
      .nullable()
      .default(null)
  })
])

const LogtoBrowserSchema = z.strictObject({
  applicationName: z.string().trim().min(1).default('AgentConnect'),
  apiResource: NullableUrlSchema.default(null),
  // Management API access is verified before a sign-in provider is chosen; auth itself needs one or an SSO connector.
  socialProviders: z.array(z.string().trim().min(1)).default([])
})

function withoutDerivedConnectorId(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const { connectorId: _connectorId, ...stored } = value as Record<string, unknown>
  return stored
}

function withoutGoogleProviderSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const {
    connectorId: _connectorId,
    configuredRedirectUris: _configuredRedirectUris,
    ...stored
  } = value as Record<string, unknown>
  return stored
}

function withoutProviderUrlSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const { configuredUrls: _configuredUrls, ...stored } = value as Record<string, unknown>
  return stored
}

const LogtoGithubConnectorSchema = z.preprocess(
  withoutDerivedConnectorId,
  z.strictObject({
    appId: z.number().int().positive(),
    slug: z.string().trim().min(1),
    clientId: z.string().trim().min(1)
  })
)

const LogtoGoogleConnectorSchema = z.preprocess(
  withoutGoogleProviderSnapshot,
  z.strictObject({
    clientId: z.string().trim().min(1)
  })
)

const LogtoSlackConnectorSchema = z.preprocess(
  withoutDerivedConnectorId,
  z.strictObject({
    appId: z.string().trim().min(1),
    clientId: z.string().trim().min(1)
  })
)

const MattermostServerUrlSchema = z
  .string()
  .trim()
  .min(1)
  .transform((value, ctx) => {
    const normalized = normalizeMattermostServerUrl(value)
    if (!normalized.ok) {
      ctx.addIssue({ code: 'custom', message: normalized.reason })
      return z.NEVER
    }
    return normalized.serverUrl
  })

const LogtoMattermostConnectorSchema = z.strictObject({
  serverUrl: MattermostServerUrlSchema,
  clientId: z.string().trim().min(1)
})

export const SsoDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'must be an email domain')

/** The deployment's one SSO connector. Logto mints its id at creation; the IdP details arrive later. */
const LogtoSsoConnectorSchema = z.strictObject({
  connectorId: z.string().trim().min(1),
  protocol: z.enum(['oidc', 'saml']),
  /** Shown on the console's sign-in button. */
  name: z.string().trim().min(1).max(64),
  /** Email domains Logto routes to this connector; Logto offers the connector only once it has one. */
  domains: z.array(SsoDomainSchema).default([]),
  /** How accounts become members of the deployment's organization: by an address on `domains`, or only by invitation. */
  memberSource: z.enum(['invite', 'domain']).default('domain'),
  /** The organization id new members join; null means the deployment's only organization. */
  memberOrganization: z.string().trim().min(1).nullable().default(null),
  /** OIDC IdP; the client secret is the write-only 'logto.ssoConnectorClientSecret'. */
  oidc: z
    .strictObject({
      issuer: HttpUrlSchema,
      clientId: z.string().trim().min(1),
      scope: z.string().trim().default(''),
      trustUnverifiedEmail: z.boolean().default(false)
    })
    .nullable()
    .default(null),
  /** SAML IdP metadata, by URL or inline XML. */
  saml: z
    .strictObject({
      metadataUrl: HttpUrlSchema.nullable().default(null),
      metadata: z.string().trim().min(1).nullable().default(null),
      attributeMapping: z
        .strictObject({
          id: z.string().trim().min(1).optional(),
          email: z.string().trim().min(1).optional(),
          name: z.string().trim().min(1).optional()
        })
        .default({})
    })
    .nullable()
    .default(null)
})

const RegionalLoginAppSchema = z.strictObject({
  loginAppId: z.string().trim().min(1)
})

const GithubAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    appId: z.number().int().positive(),
    slug: z.string().trim().min(1),
    clientId: z.string().trim().min(1).nullable(),
    /** Whether Relay should accept GitHub webhook delivery for this App. Omitted means enabled. */
    webhookEnabled: z.boolean().optional()
  })
)

const GitlabBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((value, ctx) => {
    try {
      normalizeGitlabBaseUrl(value)
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message })
    }
  })

const GiteaBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((value, ctx) => {
    try {
      normalizeGiteaBaseUrl(value)
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message })
    }
  })

/** Gitea's whole deployment entry (gitea-integration.md §3): the instance address and nothing
 *  else. There is no application to register and no secret to seal — an organization's bot token
 *  is per-organization state, not deployment configuration. */
const GiteaInstanceSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    // Absent or null means gitea.com — the default value of the axis, not a separate mode.
    baseUrl: GiteaBaseUrlSchema.nullable().optional()
  })
)

const GitlabAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    // GitLab OAuth application id (gitlab-com-integration.md §18.3); the client
    // secret is the write-only 'gitlab.clientSecret' deployment secret.
    clientId: z.string().trim().min(1),
    // The instance that application is registered on (§24.1). Absent means
    // GitLab.com — the default value of the axis, not a separate mode.
    baseUrl: GitlabBaseUrlSchema.nullable().optional()
  })
)

const SlackAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    appId: z.string().trim().min(1),
    clientId: z.string().trim().min(1)
  })
)

const LinearAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    // The deployment's one Linear OAuth app (linear-integration.md §7.1); its client
    // secret and webhook signing secret are write-only 'linear.*' deployment secrets.
    clientId: z.string().trim().min(1)
  })
)

const GoogleChatAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    // The deployment-owned Chat app's Cloud project (google-chat-integration.md §3); an optional legacy domain prefix is allowed.
    projectId: z
      .string()
      .trim()
      .regex(/^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a Google Cloud project ID'),
    // The numeric project number, kept as a string; it is the app's identity.
    projectNumber: z
      .string()
      .trim()
      .regex(/^[1-9]\d{0,19}$/, 'must be a numeric Google Cloud project number')
  })
)

const GuidSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'must be a GUID')
  .transform((value) => value.toLowerCase())

// Where the deployment makes a bot for each further agent of a tenant (teams-integration.md §8.6.3); the blueprint's secret is the write-only 'msTeams.blueprintClientSecret'.
const MsTeamsAgentBotsSchema = z.strictObject({
  blueprintId: GuidSchema,
  subscriptionId: GuidSchema,
  // An Azure resource group name: letters, digits, underscores, hyphens, periods and parentheses, not ending in a period.
  resourceGroup: z
    .string()
    .trim()
    .regex(/^[-\w.()]{0,89}[-\w()]$/, 'must be an Azure resource group name')
})

const MsTeamsAppSchema = z.preprocess(
  withoutProviderUrlSnapshot,
  z.strictObject({
    // The Microsoft sign-in app's home tenant: set, that app is also the deployment's Teams app (teams-integration.md §8.2).
    tenantId: GuidSchema,
    agentBots: MsTeamsAgentBotsSchema.nullable().optional()
  })
)

// The deployment's mail domain and the provider account that receives and sends for it (email-integration.md §7); the sending token and the ingress secret are the write-only 'email.*' secrets.
const EmailSchema = z.strictObject({
  mailDomain: SsoDomainSchema,
  accountId: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{32}$/, 'must be a Cloudflare account ID')
    .transform((value) => value.toLowerCase()),
  // The most messages the whole deployment sends in a day (§6.3); absent, only the per-address and per-organization budgets apply.
  dailySendLimit: z.number().int().positive().max(10_000_000).nullable().optional()
})

// Sign-in by a one-time link sent to an address (email-link-sign-in.md §4); the Turnstile secret is the write-only 'emailSignIn.turnstileSecretKey'.
const EmailSignInSchema = z.strictObject({
  // The only mailbox domains a link is sent to.
  allowedDomains: z.array(SsoDomainSchema).min(1).max(500),
  // Also sends a link to a domain outside the list whose every mail exchanger is a listed business mail service's.
  allowHostedMail: z.boolean().default(false),
  // The most sign-in links the whole deployment sends in a day.
  dailySendLimit: z.number().int().positive().max(10_000_000).default(5000),
  // The most links one address is sent in a day.
  addressDailyLimit: z.number().int().positive().max(10_000).default(20),
  // The most of those one client source may ask for, so no single source spends an address's whole day.
  addressSourceDailyLimit: z.number().int().positive().max(10_000).default(5),
  // The most links one address is sent in ten minutes.
  addressTenMinuteLimit: z.number().int().positive().max(10_000).default(3),
  // The most requests one client source makes in ten minutes, counted per replica.
  sourceTenMinuteLimit: z.number().int().positive().max(10_000).default(10),
  // Set, a request must carry a Turnstile token for this site.
  turnstileSiteKey: z.string().trim().min(1).max(128).nullable().optional()
})

// An Android package name or iOS bundle id: dot-separated segments of letters, digits, underscores and hyphens.
const MobileAppIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/, 'must be an app package name or bundle id')
  .max(255)

// An Apple Team ID or Key ID: ten uppercase letters and digits.
const AppleIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Z0-9]{10}$/, 'must be a 10-character Apple ID')

// Mobile push (mobile-push.md §7.1): off, or sent with the deployment's own credentials, each key a write-only secret.
const PushSchema = z
  .strictObject({
    mode: z.enum(['off', 'direct']),
    // The Firebase project that sends to `appIds`; one project per deployment.
    fcm: z
      .strictObject({
        projectId: z
          .string()
          .trim()
          .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a Firebase project ID'),
        appIds: z.array(MobileAppIdSchema).min(1).max(20)
      })
      .nullable()
      .optional(),
    // One APNs auth key ('push.apns.p8') of an Apple team covers its bundle ids and both APNs environments.
    apns: z
      .strictObject({
        teamId: AppleIdSchema,
        keyId: AppleIdSchema,
        topics: z.array(MobileAppIdSchema).min(1).max(20)
      })
      .nullable()
      .optional()
  })
  .superRefine((push, ctx) => {
    if (push.mode === 'direct' && !push.fcm && !push.apns) {
      ctx.addIssue({ code: 'custom', path: ['fcm'], message: 'direct push needs a Firebase project or an APNs key' })
    }
  })

/** Version 1 of the JSONB document persisted in `deployment_config.values`. */
export const DeploymentConfigValuesV1Schema = z
  .strictObject({
    auth: AuthSchema,
    github: GithubAppSchema.nullable(),
    gitlab: GitlabAppSchema.nullable().optional(),
    gitea: GiteaInstanceSchema.nullable().optional(),
    slack: SlackAppSchema.nullable(),
    linear: LinearAppSchema.nullable().optional(),
    /** The deployment-owned Google Chat app; its key is the write-only 'googleChat.serviceAccountKey' secret. */
    googleChat: GoogleChatAppSchema.nullable().optional(),
    /** The deployment-owned Teams app: the Microsoft sign-in app (`logto.azureadConnector`) and its secret, in this home tenant. */
    msTeams: MsTeamsAppSchema.nullable().optional(),
    /** The mail domain agents get addresses on, with its 'email.apiToken' and 'email.ingressSecret' secrets. */
    email: EmailSchema.nullable().optional(),
    /** Sign-in by a one-time link sent through `email`; absent or null means off. */
    emailSignIn: EmailSignInSchema.nullable().optional(),
    /** Mobile push delivery; absent or null means off. */
    push: PushSchema.nullable().optional(),
    /** Regional Login Apps used as the tenant anchor for Bot App admission. */
    feishu: RegionalLoginAppSchema.nullable().optional(),
    lark: RegionalLoginAppSchema.nullable().optional(),
    logto: z
      .strictObject({
        managementAppId: z.string().trim().min(1),
        managementResource: HttpUrlSchema,
        /** Desired browser app state; `create logto` projects it into `auth`. */
        browser: LogtoBrowserSchema.nullable().default(null),
        /** GitHub App OAuth identity used by the Logto connector. */
        githubConnector: LogtoGithubConnectorSchema.nullable().default(null),
        /** Google OAuth client identity. Its secret stays write-only. */
        googleConnector: LogtoGoogleConnectorSchema.nullable().optional(),
        telegramConnector: z
          .strictObject({ clientId: z.string().trim().min(1) })
          .nullable()
          .optional(),
        discordConnector: z
          .strictObject({ clientId: z.string().trim().min(1) })
          .nullable()
          .optional(),
        /** Multi-tenant Microsoft Entra application for Microsoft sign-in. Its secret stays write-only. */
        azureadConnector: z
          .strictObject({ clientId: z.string().trim().min(1) })
          .nullable()
          .optional(),
        /** Deployment Slack App identity reused for Slack social sign-in. */
        slackConnector: LogtoSlackConnectorSchema.nullable().optional(),
        /** Self-hosted Mattermost OAuth 2.0 application for Mattermost social sign-in. Its secret stays write-only. */
        mattermostConnector: LogtoMattermostConnectorSchema.nullable().optional(),
        /** SSO (OIDC or SAML) connector. */
        ssoConnector: LogtoSsoConnectorSchema.nullable().optional()
      })
      .nullable(),
    features: z.strictObject({
      presetAgentsEnabled: z.boolean(),
      /** Maximum organizations a non-ADMIN account may create through the console. */
      maxOrgsPerNonAdminUser: z.number().int().nonnegative().default(1),
      /** Organizations own their SSO connections (organization-sso.md D1); the operator declares it. */
      organizationSso: z.boolean().default(false)
    })
  })
  .superRefine((values, ctx) => {
    if (values.logto?.slackConnector) {
      if (!values.slack) {
        ctx.addIssue({
          code: 'custom',
          path: ['logto', 'slackConnector'],
          message: 'requires the deployment Slack App'
        })
      } else if (
        values.logto.slackConnector.appId !== values.slack.appId ||
        values.logto.slackConnector.clientId !== values.slack.clientId
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['logto', 'slackConnector'],
          message: 'must reuse the deployment Slack App identity'
        })
      }
    }
    const sso = values.logto?.ssoConnector
    if (sso) {
      const other = sso.protocol === 'oidc' ? 'saml' : 'oidc'
      if (sso[other] !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['logto', 'ssoConnector', other],
          message: `must be null for ${sso.protocol}`
        })
      }
      if (sso.saml && (sso.saml.metadataUrl === null) === (sso.saml.metadata === null)) {
        ctx.addIssue({
          code: 'custom',
          path: ['logto', 'ssoConnector', 'saml'],
          message: 'set exactly one of metadataUrl and metadata'
        })
      }
      // Logto offers no sign-in through a connector without a domain, direct sign-in included.
      if ((sso.oidc || sso.saml) && sso.domains.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['logto', 'ssoConnector', 'domains'],
          message: 'needs at least one email domain once the identity provider is set'
        })
      }
    }
    if (values.features.organizationSso) {
      if (values.auth.mode !== 'oidc') {
        ctx.addIssue({
          code: 'custom',
          path: ['features', 'organizationSso'],
          message: 'requires console sign-in'
        })
      }
      // A deployment has one kind of SSO connection: its own connector, or its organizations'.
      if (values.logto?.ssoConnector) {
        ctx.addIssue({
          code: 'custom',
          path: ['features', 'organizationSso'],
          message: 'cannot be combined with the deployment SSO connector'
        })
      }
    }
    if (values.emailSignIn) {
      const need = (ok: boolean, message: string): void => {
        if (!ok) ctx.addIssue({ code: 'custom', path: ['emailSignIn'], message })
      }
      need(values.auth.mode === 'oidc', 'requires console sign-in')
      need(
        values.emailSignIn.addressSourceDailyLimit <= values.emailSignIn.addressDailyLimit,
        'one source cannot be allowed more links for an address than the address is sent in a day'
      )
      // Hosted mail has this process resolve a name an anonymous caller chose, so it stands only behind the captcha.
      need(
        !values.emailSignIn.allowHostedMail || Boolean(values.emailSignIn.turnstileSiteKey),
        'allows hosted mail only with a Turnstile site'
      )
      need(Boolean(values.email), 'requires the deployment mail domain')
      need(Boolean(values.logto), 'requires the Logto management application')
      // A connector that passes on unverified addresses could hold an address before its owner opens a link (§6).
      need(
        !sso || (sso.protocol === 'oidc' && sso.oidc?.trustUnverifiedEmail !== true),
        'cannot be combined with an SSO connector that does not verify addresses'
      )
      // The identity service signs a connector's domains in through the connector alone, so a link for one would be refused there.
      const bound = new Set(sso?.domains)
      need(
        !values.emailSignIn.allowedDomains.some((domain) => bound.has(domain)),
        'cannot allow a domain the SSO connector signs in'
      )
    }
    if (values.auth.mode === 'oidc') {
      if (values.auth.socialProviders.length === 0 && values.auth.sso === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['auth', 'socialProviders'],
          message: 'an enabled login needs a social provider or an SSO connector'
        })
      }
      const tokenAudience = values.auth.browserClient.apiResource ?? values.auth.browserClient.appId
      if (values.auth.audience !== tokenAudience) {
        ctx.addIssue({
          code: 'custom',
          path: ['auth', 'audience'],
          message: 'must equal the browser API resource, or the browser app id when no API resource is configured'
        })
      }
    }
  })

export type DeploymentConfigValuesV1 = z.infer<typeof DeploymentConfigValuesV1Schema>

export const DEFAULT_DEPLOYMENT_CONFIG_VALUES_V1: DeploymentConfigValuesV1 = {
  auth: { mode: 'none' },
  github: null,
  slack: null,
  logto: null,
  features: { presetAgentsEnabled: true, maxOrgsPerNonAdminUser: 1, organizationSso: false }
}

export const DEPLOYMENT_SECRET_KEYS = [
  'github.privateKeyB64',
  'github.webhookSecret',
  // GitHub returns this once; retain it for integration OAuth and optional Logto setup.
  'github.clientSecret',
  'gitlab.clientSecret',
  'slack.clientSecret',
  'slack.signingSecret',
  'linear.clientSecret',
  'linear.signingSecret',
  'googleChat.serviceAccountKey',
  'email.apiToken',
  'email.ingressSecret',
  'emailSignIn.turnstileSecretKey',
  'feishu.loginAppSecret',
  'lark.loginAppSecret',
  'logto.managementAppSecret',
  'logto.githubConnectorClientSecret',
  'logto.googleConnectorClientSecret',
  'logto.telegramConnectorClientSecret',
  'logto.discordConnectorClientSecret',
  'logto.azureadConnectorClientSecret',
  'logto.mattermostConnectorClientSecret',
  'logto.ssoConnectorClientSecret',
  'msTeams.blueprintClientSecret',
  'push.fcm.serviceAccount',
  'push.apns.p8'
] as const

export const DeploymentSecretKeySchema = z.enum(DEPLOYMENT_SECRET_KEYS)
export type DeploymentSecretKey = z.infer<typeof DeploymentSecretKeySchema>

/** Omission preserves; a string replaces; null clears. Unknown keys fail. */
export const DeploymentSecretPatchSchema = z.partialRecord(DeploymentSecretKeySchema, z.string().min(1).nullable())
export type DeploymentSecretPatch = z.infer<typeof DeploymentSecretPatchSchema>

export interface DeploymentSecretAdminStatus {
  key: DeploymentSecretKey
  configured: boolean
  fingerprint: string | null
  updatedAt: Date | null
}

export interface DeploymentConfigAdmin {
  schemaVersion: typeof DEPLOYMENT_CONFIG_SCHEMA_VERSION
  revision: number
  values: DeploymentConfigValuesV1
  /** One redacted status per known key; never contains a secret value. */
  secrets: DeploymentSecretAdminStatus[]
  /** Internal bootstrap marker; Admin HTTP responses deliberately omit it. */
  adminClaimedFor: string | null
  updatedAt: Date
}

export interface DeploymentConfigRuntime {
  schemaVersion: typeof DEPLOYMENT_CONFIG_SCHEMA_VERSION
  revision: number
  values: DeploymentConfigValuesV1
  /** Explicit runtime-only plaintext projection. Never return this from Admin APIs. */
  secrets: Partial<Record<DeploymentSecretKey, string>>
  updatedAt: Date
}

export interface DeploymentConfigReplaceInput {
  /** 0 creates the singleton; later writes must match the last observed revision. */
  expectedRevision: number
  /** Full replacement of the typed non-secret document. */
  values: DeploymentConfigValuesV1
  /** Partial write-only patch: omitted preserve, string replace, null clear. */
  secrets?: DeploymentSecretPatch
}

export interface StoredDeploymentSecretMetadata {
  key: string
  fingerprint: string
  updatedAt: Date
}

export interface StoredDeploymentSecretRuntime extends StoredDeploymentSecretMetadata {
  sealedValue: string
}

export interface StoredDeploymentConfigAdmin {
  schemaVersion: number
  revision: number
  values: unknown
  secrets: StoredDeploymentSecretMetadata[]
  adminClaimedFor: string | null
  updatedAt: Date
}

export interface StoredDeploymentConfigRuntime {
  schemaVersion: number
  revision: number
  values: unknown
  secrets: StoredDeploymentSecretRuntime[]
  updatedAt: Date
}

export interface PreparedDeploymentSecret {
  sealedValue: string
  fingerprint: string
}

export interface PreparedDeploymentConfigReplace {
  expectedRevision: number
  schemaVersion: typeof DEPLOYMENT_CONFIG_SCHEMA_VERSION
  values: DeploymentConfigValuesV1
  secrets: Partial<Record<DeploymentSecretKey, PreparedDeploymentSecret | null>>
  requiredSecretKeys: readonly DeploymentSecretKey[]
}

/** DB-only port. Implementations must serialize and atomically apply replace + patch. */
export interface DeploymentConfigPersistence {
  readAdmin(): Promise<StoredDeploymentConfigAdmin | null>
  readRuntime(): Promise<StoredDeploymentConfigRuntime | null>
  replace(input: PreparedDeploymentConfigReplace): Promise<StoredDeploymentConfigAdmin>
  markAdminClaimed(expectedRevision: number, claimedFor: string): Promise<void>
}

/** The only public persistence surface used by admin/runtime composition. */
export interface DeploymentConfigStore {
  getAdmin(): Promise<DeploymentConfigAdmin | null>
  replace(input: DeploymentConfigReplaceInput): Promise<DeploymentConfigAdmin>
  /** Omit `secretKeys` for the normal active-provider projection. */
  getRuntime(secretKeys?: readonly DeploymentSecretKey[]): Promise<DeploymentConfigRuntime | null>
  markAdminClaimed(expectedRevision: number, claimedFor: string): Promise<void>
}

export class DeploymentConfigMissingSecretsError extends Error {
  readonly code = 'DEPLOYMENT_CONFIG_MISSING_SECRETS'

  constructor(readonly missing: readonly DeploymentSecretKey[]) {
    super(`deployment configuration is missing required secrets: ${missing.join(', ')}`)
    this.name = 'DeploymentConfigMissingSecretsError'
  }
}

export class DeploymentConfigConflictError extends Error {
  readonly code = 'DEPLOYMENT_CONFIG_REVISION_CONFLICT'

  constructor(
    readonly expectedRevision: number,
    readonly actualRevision: number
  ) {
    super(`deployment configuration revision changed: expected ${expectedRevision}, found ${actualRevision}`)
    this.name = 'DeploymentConfigConflictError'
  }
}

export class DeploymentConfigSecretRefreshRequiredError extends Error {
  readonly code = 'DEPLOYMENT_CONFIG_SECRET_REFRESH_REQUIRED'

  constructor(readonly keys: readonly DeploymentSecretKey[]) {
    super(`provider identity changed; replace its write-only secrets in the same request: ${keys.join(', ')}`)
    this.name = 'DeploymentConfigSecretRefreshRequiredError'
  }
}

/** The named reason a GitLab base-URL change is refused (gitlab-com-integration.md §24.1). */
export const GITLAB_BASE_URL_LOCKED_REASON = 'gitlab_base_url_locked' as const

/** Retargeting would send the old host's credentials and host-relative numeric
 *  ids to a new one, because no GitLab row carries instance provenance (§24.1):
 *  the axis is immutable while any GitLab state exists. */
export class DeploymentConfigGitlabBaseUrlLockedError extends Error {
  readonly code = GITLAB_BASE_URL_LOCKED_REASON

  constructor(
    readonly currentBaseUrl: string,
    readonly requestedBaseUrl: string
  ) {
    super(
      `the GitLab instance base URL is locked while GitLab state exists (${currentBaseUrl} → ${requestedBaseUrl}); disconnect every GitLab project first`
    )
    this.name = 'DeploymentConfigGitlabBaseUrlLockedError'
  }
}

/** The named reason a Gitea base-URL change is refused (gitea-integration.md §3). */
export const GITEA_BASE_URL_LOCKED_REASON = 'gitea_base_url_locked' as const

/** The GitLab lock's twin, and for the same reason: no Gitea row carries instance provenance, so
 *  retargeting would send one host's token and host-relative numeric ids to another. */
export class DeploymentConfigGiteaBaseUrlLockedError extends Error {
  readonly code = GITEA_BASE_URL_LOCKED_REASON

  constructor(
    readonly currentBaseUrl: string,
    readonly requestedBaseUrl: string
  ) {
    super(
      `the Gitea instance base URL is locked while Gitea state exists (${currentBaseUrl} → ${requestedBaseUrl}); disconnect every Gitea repository first`
    )
    this.name = 'DeploymentConfigGiteaBaseUrlLockedError'
  }
}

/** The instance a document's Gitea entry selects; absent means gitea.com (§3). */
export function effectiveGiteaBaseUrl(values: DeploymentConfigValuesV1): string {
  const configured = values.gitea?.baseUrl
  return configured ? normalizeGiteaBaseUrl(configured) : GITEA_DEFAULT_BASE_URL
}

/** The instance a document's GitLab entry selects; absent means GitLab.com (§24.1). */
export function effectiveGitlabBaseUrl(values: DeploymentConfigValuesV1): string {
  const configured = values.gitlab?.baseUrl
  return configured ? normalizeGitlabBaseUrl(configured) : GITLAB_DEFAULT_BASE_URL
}

export function parseDeploymentConfigValues(schemaVersion: number, values: unknown): DeploymentConfigValuesV1 {
  if (schemaVersion !== DEPLOYMENT_CONFIG_SCHEMA_VERSION) {
    throw new Error(`unsupported deployment configuration schema version: ${schemaVersion}`)
  }
  return DeploymentConfigValuesV1Schema.parse(values)
}

export function deploymentSecretsRequiringRefresh(
  previous: DeploymentConfigValuesV1 | null,
  next: DeploymentConfigValuesV1
): DeploymentSecretKey[] {
  const githubAppChanged = next.github && previous?.github?.appId !== next.github.appId
  const githubClientChanged =
    next.github !== null && next.github.clientId !== null && previous?.github?.clientId !== next.github.clientId
  const githubWebhookEnabled = next.github !== null && next.github.webhookEnabled !== false
  // A different instance is a different application, so its secret must be re-entered.
  const gitlabClientChanged =
    next.gitlab != null &&
    (previous?.gitlab?.clientId !== next.gitlab.clientId ||
      (previous != null && effectiveGitlabBaseUrl(previous) !== effectiveGitlabBaseUrl(next)))
  const slackIdentityChanged =
    next.slack && (previous?.slack?.appId !== next.slack.appId || previous?.slack?.clientId !== next.slack.clientId)
  // A different Linear OAuth app is a different client secret AND a different webhook signing secret.
  const linearIdentityChanged = next.linear && previous?.linear?.clientId !== next.linear.clientId
  // A key belongs to one project, so only a project ID change needs a new one; the number is that project's alias.
  const googleChatProjectChanged = next.googleChat && previous?.googleChat?.projectId !== next.googleChat.projectId
  const feishuIdentityChanged = next.feishu && previous?.feishu?.loginAppId !== next.feishu.loginAppId
  const larkIdentityChanged = next.lark && previous?.lark?.loginAppId !== next.lark.loginAppId
  const logtoIdentityChanged = next.logto && previous?.logto?.managementAppId !== next.logto.managementAppId
  const logtoGithubConnectorChanged =
    next.logto?.githubConnector &&
    (previous?.logto?.githubConnector?.appId !== next.logto.githubConnector.appId ||
      previous?.logto?.githubConnector?.clientId !== next.logto.githubConnector.clientId)
  const logtoGoogleConnectorChanged =
    next.logto?.googleConnector && previous?.logto?.googleConnector?.clientId !== next.logto.googleConnector.clientId
  // An OIDC client is named by its issuer and client id; either changing is a different client.
  const nextSsoOidc = next.logto?.ssoConnector?.oidc
  const previousSsoOidc = previous?.logto?.ssoConnector?.oidc
  const logtoSsoClientChanged =
    nextSsoOidc &&
    (previousSsoOidc?.issuer !== nextSsoOidc.issuer || previousSsoOidc?.clientId !== nextSsoOidc.clientId)
  // A Mattermost OAuth client belongs to one Mattermost server and client ID; changing either requires its secret again.
  const nextMattermostConnector = next.logto?.mattermostConnector
  const previousMattermostConnector = previous?.logto?.mattermostConnector
  const normalizedMattermostUrl = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined
    const parsed = normalizeMattermostServerUrl(raw)
    return parsed.ok ? parsed.serverUrl : raw
  }
  const logtoMattermostConnectorChanged =
    nextMattermostConnector &&
    (previousMattermostConnector?.clientId !== nextMattermostConnector.clientId ||
      normalizedMattermostUrl(previousMattermostConnector?.serverUrl) !==
        normalizedMattermostUrl(nextMattermostConnector.serverUrl))
  // A token belongs to one account, so another account needs its own; the ingress secret is the deployment's and stays.
  const emailAccountChanged = next.email && previous?.email?.accountId !== next.email.accountId
  // A secret key belongs to one Turnstile site.
  const turnstileSiteChanged =
    next.emailSignIn?.turnstileSiteKey && previous?.emailSignIn?.turnstileSiteKey !== next.emailSignIn.turnstileSiteKey
  // A secret belongs to one blueprint, so another blueprint needs its own.
  // A service-account key belongs to one Firebase project.
  const pushFcmProjectChanged = next.push?.fcm && previous?.push?.fcm?.projectId !== next.push.fcm.projectId
  // A .p8 key is one key of one team.
  const pushApnsKeyChanged =
    next.push?.apns &&
    (previous?.push?.apns?.teamId !== next.push.apns.teamId || previous?.push?.apns?.keyId !== next.push.apns.keyId)
  const msTeamsBlueprintChanged =
    next.msTeams?.agentBots && previous?.msTeams?.agentBots?.blueprintId !== next.msTeams.agentBots.blueprintId
  return [
    ...(githubAppChanged ? (['github.privateKeyB64'] as const) : []),
    ...(next.github && githubWebhookEnabled && githubAppChanged ? (['github.webhookSecret'] as const) : []),
    ...(githubClientChanged ? (['github.clientSecret'] as const) : []),
    ...(gitlabClientChanged ? (['gitlab.clientSecret'] as const) : []),
    ...(slackIdentityChanged ? (['slack.clientSecret', 'slack.signingSecret'] as const) : []),
    ...(linearIdentityChanged ? (['linear.clientSecret', 'linear.signingSecret'] as const) : []),
    ...(googleChatProjectChanged ? (['googleChat.serviceAccountKey'] as const) : []),
    ...(emailAccountChanged ? (['email.apiToken'] as const) : []),
    ...(turnstileSiteChanged ? (['emailSignIn.turnstileSecretKey'] as const) : []),
    ...(msTeamsBlueprintChanged ? (['msTeams.blueprintClientSecret'] as const) : []),
    ...(pushFcmProjectChanged ? (['push.fcm.serviceAccount'] as const) : []),
    ...(pushApnsKeyChanged ? (['push.apns.p8'] as const) : []),
    ...(feishuIdentityChanged ? (['feishu.loginAppSecret'] as const) : []),
    ...(larkIdentityChanged ? (['lark.loginAppSecret'] as const) : []),
    ...(logtoIdentityChanged ? (['logto.managementAppSecret'] as const) : []),
    ...(logtoGithubConnectorChanged ? (['logto.githubConnectorClientSecret'] as const) : []),
    ...(logtoGoogleConnectorChanged ? (['logto.googleConnectorClientSecret'] as const) : []),
    ...(logtoMattermostConnectorChanged ? (['logto.mattermostConnectorClientSecret'] as const) : []),
    ...(logtoSsoClientChanged ? (['logto.ssoConnectorClientSecret'] as const) : []),
    ...(['telegram', 'discord', 'azuread'] as const).flatMap((provider) => {
      const key = `${provider}Connector` as const
      return next.logto?.[key] && previous?.logto?.[key]?.clientId !== next.logto[key].clientId
        ? ([`logto.${provider}ConnectorClientSecret`] as const)
        : []
    })
  ]
}

function requiredSecrets(values: DeploymentConfigValuesV1): DeploymentSecretKey[] {
  return [
    ...(values.github ? (['github.privateKeyB64'] as const) : []),
    ...(values.github && values.github.webhookEnabled !== false ? (['github.webhookSecret'] as const) : []),
    ...(values.gitlab ? (['gitlab.clientSecret'] as const) : []),
    ...(values.slack ? (['slack.clientSecret', 'slack.signingSecret'] as const) : []),
    ...(values.linear ? (['linear.clientSecret', 'linear.signingSecret'] as const) : []),
    ...(values.googleChat ? (['googleChat.serviceAccountKey'] as const) : []),
    ...(values.email ? (['email.apiToken', 'email.ingressSecret'] as const) : []),
    ...(values.emailSignIn?.turnstileSiteKey ? (['emailSignIn.turnstileSecretKey'] as const) : []),
    ...(values.msTeams ? (['logto.azureadConnectorClientSecret'] as const) : []),
    ...(values.msTeams?.agentBots ? (['msTeams.blueprintClientSecret'] as const) : []),
    ...(values.push?.fcm ? (['push.fcm.serviceAccount'] as const) : []),
    ...(values.push?.apns ? (['push.apns.p8'] as const) : []),
    ...(values.feishu ? (['feishu.loginAppSecret'] as const) : []),
    ...(values.lark ? (['lark.loginAppSecret'] as const) : []),
    ...(values.logto ? (['logto.managementAppSecret'] as const) : []),
    ...(values.logto?.githubConnector ? (['logto.githubConnectorClientSecret'] as const) : []),
    ...(values.logto?.googleConnector ? (['logto.googleConnectorClientSecret'] as const) : []),
    ...(values.logto?.mattermostConnector ? (['logto.mattermostConnectorClientSecret'] as const) : []),
    ...(values.logto?.ssoConnector?.oidc ? (['logto.ssoConnectorClientSecret'] as const) : []),
    ...(['telegram', 'discord', 'azuread'] as const).flatMap((provider) =>
      values.logto?.[`${provider}Connector`] ? ([`logto.${provider}ConnectorClientSecret`] as const) : []
    )
  ]
}

function runtimeSecretKeys(values: DeploymentConfigValuesV1): Set<DeploymentSecretKey> {
  const keys = new Set(requiredSecrets(values))
  // Setup Server may reuse the deployment App for Logto sign-in. Keep this
  // optional for the GitHub runtime, but allow an explicit setup-side read.
  if (values.github) keys.add('github.clientSecret')
  return keys
}

/** Bind a successful ADMIN claim to exactly one startup issuer/browser app pair. */
export function deploymentAdminClaimKey(values: DeploymentConfigValuesV1, issuer: string): string | null {
  if (values.auth.mode !== 'oidc') return null
  return createHash('sha256').update(`${issuer}\0${values.auth.browserClient.appId}`, 'utf8').digest('hex')
}

function toAdmin(row: StoredDeploymentConfigAdmin): DeploymentConfigAdmin {
  const byKey = new Map<DeploymentSecretKey, StoredDeploymentSecretMetadata>()
  for (const secret of row.secrets) {
    const parsed = DeploymentSecretKeySchema.safeParse(secret.key)
    if (parsed.success) byKey.set(parsed.data, secret)
  }
  return {
    schemaVersion: DEPLOYMENT_CONFIG_SCHEMA_VERSION,
    revision: row.revision,
    values: parseDeploymentConfigValues(row.schemaVersion, row.values),
    adminClaimedFor: row.adminClaimedFor,
    secrets: DEPLOYMENT_SECRET_KEYS.map((key) => {
      const secret = byKey.get(key)
      return {
        key,
        configured: secret !== undefined,
        fingerprint: secret?.fingerprint ?? null,
        updatedAt: secret?.updatedAt ?? null
      }
    }),
    updatedAt: row.updatedAt
  }
}

function fingerprint(value: string): string {
  // Short, stable display fingerprint. Persisting it avoids decrypting secrets
  // for ordinary Admin GETs and remains stable when ciphertext is rewrapped.
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)}`
}

export class DeploymentConfigService implements DeploymentConfigStore {
  constructor(
    private readonly persistence: DeploymentConfigPersistence,
    private readonly cipher: SecretCipher
  ) {}

  async getAdmin(): Promise<DeploymentConfigAdmin | null> {
    const row = await this.persistence.readAdmin()
    return row ? toAdmin(row) : null
  }

  async replace(input: DeploymentConfigReplaceInput): Promise<DeploymentConfigAdmin> {
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('expectedRevision must be a non-negative integer')
    }
    const values = DeploymentConfigValuesV1Schema.parse(input.values)
    const secretPatch = DeploymentSecretPatchSchema.parse(input.secrets ?? {})
    const prepared: PreparedDeploymentConfigReplace['secrets'] = {}

    // A real cipher may call Vault. Seal before the repository opens its DB
    // transaction so a configuration write never holds a transaction on I/O.
    for (const [rawKey, value] of Object.entries(secretPatch)) {
      const key = DeploymentSecretKeySchema.parse(rawKey)
      prepared[key] =
        value === null
          ? null
          : {
              // Deployment-owned material: the operator's own credentials, not
              // any tenant's — the one store that binds the deployment scope.
              sealedValue: await this.cipher.seal(value, DEPLOYMENT_SCOPE),
              fingerprint: fingerprint(value)
            }
    }

    return toAdmin(
      await this.persistence.replace({
        expectedRevision: input.expectedRevision,
        schemaVersion: DEPLOYMENT_CONFIG_SCHEMA_VERSION,
        values,
        secrets: prepared,
        requiredSecretKeys: requiredSecrets(values)
      })
    )
  }

  async getRuntime(secretKeys?: readonly DeploymentSecretKey[]): Promise<DeploymentConfigRuntime | null> {
    const row = await this.persistence.readRuntime()
    if (!row) return null

    const values = parseDeploymentConfigValues(row.schemaVersion, row.values)
    const activeKeys = runtimeSecretKeys(values)
    const openedKeys = secretKeys ? new Set(secretKeys.filter((key) => activeKeys.has(key))) : activeKeys
    const secrets: Partial<Record<DeploymentSecretKey, string>> = {}
    for (const secret of row.secrets) {
      const parsed = DeploymentSecretKeySchema.safeParse(secret.key)
      // Unknown rows from a newer binary are ignored by this older runtime.
      if (parsed.success && openedKeys.has(parsed.data)) {
        secrets[parsed.data] = await this.cipher.open(secret.sealedValue, DEPLOYMENT_SCOPE)
      }
    }
    return {
      schemaVersion: DEPLOYMENT_CONFIG_SCHEMA_VERSION,
      revision: row.revision,
      values,
      secrets,
      updatedAt: row.updatedAt
    }
  }

  markAdminClaimed(expectedRevision: number, claimedFor: string): Promise<void> {
    return this.persistence.markAdminClaimed(expectedRevision, claimedFor)
  }
}
