/** Minimal Logto Management API client for setup reconciliation and ADMIN claim. */
import { isDeepStrictEqual } from 'node:util'
import {
  LOGTO_GITHUB_CONNECTOR_ID,
  LOGTO_GITLAB_CONNECTOR_ID,
  LOGTO_GOOGLE_CONNECTOR_ID,
  LOGTO_MATTERMOST_CONNECTOR_ID,
  LOGTO_SLACK_CONNECTOR_ID,
  LOGTO_LOGIN_APPS
} from '../logto-connectors.js'
import { ADMIN_ROLE } from './auth.js'
import { ACCESS_TOKEN_CLAIMS_SCRIPT } from '@agentconnect.md/control-plane/org-sso-token-claims'

const MANAGED_APP_TAG = 'agentconnectSetup'
const MANAGED_APP_TAG_VALUE = { version: 1, resource: 'browser' } as const

/**
 * Logto Cloud seeds new tenants with demo connectors that sit on real social targets such as
 * `github` and `google`. Logto treats them as read-only fixtures: `GET` and `PATCH
 * /api/connectors/:id` both answer 404, the listing hides their config, and creating the real
 * connector fails with 422 `connector.multiple_target_with_same_platform` while one still holds
 * the target. So a demo connector is never a connector we can adopt — it is an obstacle to remove
 * before the managed one is created. `isDemo` is Logto's own flag; the id list is the fallback for
 * deployments whose Logto predates it.
 */
const DEMO_CONNECTOR_IDS: readonly string[] = ['logto-social-demo', 'logto-sms']

export interface LogtoManagementConfig {
  endpoint: string
  appId: string
  appSecret: string
  resource: string
}

export interface LogtoSetupDesired {
  applicationId?: string
  applicationName: string
  redirectUris: readonly string[]
  postLogoutRedirectUris: readonly string[]
  socialProviders: readonly string[]
  github?: { clientId: string; clientSecret: string }
  gitlab?: { clientId: string; clientSecret: string; baseUrl: string }
  google?: { clientId: string; clientSecret: string }
  slack?: { clientId: string; clientSecret: string; scope: string }
  telegram?: { clientId: string; clientSecret: string }
  discord?: { clientId: string; clientSecret: string }
  azuread?: { clientId: string; clientSecret: string }
  mattermost?: { clientId: string; clientSecret: string; serverUrl: string }
  /** Set once the connector has its IdP details; until then sign-in leaves single sign-on off. */
  sso?: LogtoSsoDesired
  /** Organizations own SSO connectors the Control Plane manages, so single sign-on stays on without a deployment connector. */
  organizationSso?: boolean
  /** Sign-in by an emailed link admits a session by a claim of the access-token script, so the script is Setup's then too. */
  emailSignIn?: boolean
  directoryClaims?: boolean
  /** The document holds no SSO connector, so the managed one must not exist in Logto either. */
  ssoRemoved?: boolean
}

const singleSignOnDesired = (desired: LogtoSetupDesired): boolean =>
  desired.sso !== undefined || desired.organizationSso === true

const tokenClaimsDesired = (desired: LogtoSetupDesired): boolean =>
  desired.organizationSso === true || desired.emailSignIn === true || desired.directoryClaims === true

/** Organization SSO decides who it applies to by the account's address, so members must not be able to edit it themselves. */
const ACCOUNT_CENTER_PATH = '/api/account-center'

/** Organization SSO reads how a session signed in from the access token, so Setup owns the identity service's access-token claims script then. */
const ACCESS_TOKEN_CLAIMS_PATH = '/api/configs/jwt-customizer/access-token'

/** The SSO connector's IdP settings, in Logto's own config shape. */
export interface LogtoSsoDesired {
  connectorId: string
  displayName: string
  providerName: LogtoSsoProviderName
  domains: readonly string[]
  config: Record<string, unknown>
}

export type LogtoSsoProviderName = 'OIDC' | 'SAML'

/** The one connector Setup manages; a fixed internal name lets a retried create find it again. */
export const MANAGED_SSO_CONNECTOR_NAME = 'agentconnect-sso'

interface LogtoSsoConnector {
  id: string
  providerName: string
  connectorName: string
  domains: string[]
  branding: Record<string, unknown>
  config: Record<string, unknown>
}

interface LogtoRole {
  id: string
  name: string
  type: 'User' | 'MachineToMachine'
  isDefault: boolean
}

interface LogtoApplication {
  id: string
  name: string
  type: string
  oidcClientMetadata: Record<string, unknown>
  customData: Record<string, unknown>
}

interface LogtoConnector {
  id: string
  connectorId: string
  /** `Social`, `Email` or `Sms`; null from a Logto that does not say. */
  type: string | null
  target: string
  name: string | null
  isDemo: boolean
  config: Record<string, unknown>
  formItemKeys: string[]
}

interface LogtoSignInExperience {
  signIn: Record<string, unknown>
  signUp: Record<string, unknown>
  socialSignInConnectorTargets: string[]
  singleSignOnEnabled: boolean
  signInMode: unknown
}

export interface DesiredConnector {
  id: string
  connectorId: string
  config: Record<string, unknown>
  metadata?: { target: string; name: { en: string } }
}

export interface LogtoAdminRoleInspection {
  exists: boolean
  type: LogtoRole['type'] | null
  isDefault: boolean | null
}

export interface LogtoNamedConnector {
  id: string
  connectorId: string
  target: string
  name: string
  clientId: string | null
  /** `unsupported` when the installed connector offers no Disable Email Sync setting (Logto before 1.46). */
  emailSync: 'on' | 'off' | 'unsupported'
}

export interface LogtoEmailSignInInspection {
  /** Social connectors that verify no address and that the identity service still copies one from, or cannot stop copying; `sso` is an SSO connector Logto holds that is no organization's and is not OIDC, or trusts an unverified address. */
  copying: Array<{ connector: string; emailSync: 'on' | 'unsupported' | 'sso' }>
  /** The identity service has a mail connector, so it can verify an address without the Control Plane. */
  mailConnector: boolean
}

export interface LogtoConfigurationDiff {
  field: string
  current: unknown
  expected: unknown
}

export interface LogtoSetupInspection {
  application: { id: string | null; exists: boolean; matches: boolean; diff: LogtoConfigurationDiff[] }
  connectors: Array<{
    target: string
    id: string | null
    exists: boolean
    matches: boolean
    diff: LogtoConfigurationDiff[]
  }>
  sso: { id: string; exists: boolean; matches: boolean; diff: LogtoConfigurationDiff[] } | null
  signInExperienceMatches: boolean
  signInExperienceDiff: LogtoConfigurationDiff[]
  /** Null when Setup does not own the access-token claims script. */
  tokenClaims: { matches: boolean; diff: LogtoConfigurationDiff[] } | null
  /** Null unless organization SSO is declared: whether members are kept from editing their own address. */
  accountEmail: { matches: boolean; diff: LogtoConfigurationDiff[] } | null
}

export interface LogtoSetupReconcileResult {
  changed: boolean
  application: { id: string; created: boolean; changed: boolean }
  connectors: Array<{ target: string; id: string; created: boolean; changed: boolean }>
  sso: { id: string; changed: boolean } | null
  ssoConnectorsDeleted: string[]
  signInExperienceChanged: boolean
  tokenClaimsChanged: boolean
  accountEmailChanged: boolean
  adminRoleCreated: boolean
}

export interface LogtoSetupReconcileOptions {
  /** Explicit secret replacement cannot be verified through Logto's masked read response. */
  refreshConnectorSecrets?: boolean
  /** Set where sign-in links are on (email-link-sign-in.md §6): no social connector in Logto may copy an unproven address onto an account. */
  noAddressCopying?: boolean
}

export class LogtoManagementError extends Error {
  constructor(
    readonly code:
      | 'LOGTO_UNAVAILABLE'
      | 'ADMIN_ROLE_TYPE_INVALID'
      | 'APPLICATION_TYPE_INVALID'
      | 'MANAGED_APPLICATION_AMBIGUOUS'
      | 'SOCIAL_CONNECTOR_AMBIGUOUS'
      | 'GITHUB_CONNECTOR_CREDENTIALS_REQUIRED'
      | 'GOOGLE_CONNECTOR_CREDENTIALS_REQUIRED'
      | 'SLACK_CONNECTOR_CREDENTIALS_REQUIRED'
      | 'SOCIAL_CONNECTOR_UNSUPPORTED'
      | 'SSO_CONNECTOR_MISSING'
      | 'SSO_CONNECTOR_REJECTED'
      | 'EMAIL_SYNC_ON',
    message: string,
    readonly status?: number,
    /** Logto's own message for a refused request, when it sent one. */
    readonly detail?: string
  ) {
    super(message)
    this.name = 'LogtoManagementError'
  }
}

function parseSsoConnector(value: unknown): LogtoSsoConnector | null {
  const row = asRecord(value)
  if (typeof row.id !== 'string' || typeof row.providerName !== 'string') return null
  return {
    id: row.id,
    providerName: row.providerName,
    connectorName: typeof row.connectorName === 'string' ? row.connectorName : '',
    domains: stringArray(row.domains),
    branding: asRecord(row.branding),
    config: asRecord(row.config)
  }
}

/** Logto stores exactly the config it was sent, so a setting left in Logto but cleared here is a mismatch; a masked secret only has to be present. */
function ssoConfigMatches(current: Record<string, unknown>, desired: Record<string, unknown>): boolean {
  return [...new Set([...Object.keys(current), ...Object.keys(desired)])].every((key) =>
    key === 'clientSecret'
      ? (typeof current[key] === 'string') === key in desired
      : isDeepStrictEqual(current[key], desired[key])
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function sameStrings(left: unknown, right: readonly string[]): boolean {
  return JSON.stringify(stringArray(left)) === JSON.stringify(right)
}

function containsStrings(current: unknown, required: readonly string[]): boolean {
  const values = new Set(stringArray(current))
  return required.every((value) => values.has(value))
}

function mergeStrings(current: unknown, required: readonly string[]): string[] {
  return [...new Set([...stringArray(current), ...required])]
}

function addDiff(
  diff: LogtoConfigurationDiff[],
  field: string,
  current: unknown,
  expected: unknown,
  matches: boolean = JSON.stringify(current) === JSON.stringify(expected)
): void {
  if (!matches) diff.push({ field, current: current ?? null, expected: expected ?? null })
}

function hasManagedTag(application: LogtoApplication): boolean {
  const tag = asRecord(application.customData[MANAGED_APP_TAG])
  return tag.version === MANAGED_APP_TAG_VALUE.version && tag.resource === MANAGED_APP_TAG_VALUE.resource
}

function parseApplication(value: unknown): LogtoApplication {
  const row = asRecord(value)
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.type !== 'string') {
    throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned an invalid application')
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    oidcClientMetadata: asRecord(row.oidcClientMetadata),
    customData: asRecord(row.customData)
  }
}

function parseConnector(value: unknown): LogtoConnector | null {
  const row = asRecord(value)
  const metadata = asRecord(row.metadata)
  const target = typeof row.target === 'string' ? row.target : metadata.target
  if (typeof row.id !== 'string' || typeof row.connectorId !== 'string' || typeof target !== 'string') return null
  const name = asRecord(row.name).en ?? asRecord(metadata.name).en
  return {
    id: row.id,
    connectorId: row.connectorId,
    type: typeof row.type === 'string' ? row.type : null,
    target,
    name: typeof name === 'string' ? name : null,
    isDemo: row.isDemo === true || DEMO_CONNECTOR_IDS.includes(row.connectorId),
    config: asRecord(row.config),
    formItemKeys: formItemKeysOf(row.formItems)
  }
}

function formItemKeysOf(formItems: unknown): string[] {
  if (!Array.isArray(formItems)) return []
  return formItems.flatMap((item) => {
    const key = asRecord(item).key
    return typeof key === 'string' ? [key] : []
  })
}

/** A profile key no provider returns, so an OAuth 2.0 connector mapped to it reads no address. */
const UNMAPPED_EMAIL_KEY = '__disabled_unverified_email__'

export function desiredConnector(target: string, desired: LogtoSetupDesired): DesiredConnector | undefined {
  if (target === 'github') {
    if (!desired.github) {
      throw new LogtoManagementError(
        'GITHUB_CONNECTOR_CREDENTIALS_REQUIRED',
        'the Logto GitHub connector needs the deployment GitHub App client id and secret'
      )
    }
    return { id: LOGTO_GITHUB_CONNECTOR_ID, connectorId: 'github-universal', config: desired.github }
  }
  if (target === 'google') {
    if (!desired.google) {
      throw new LogtoManagementError(
        'GOOGLE_CONNECTOR_CREDENTIALS_REQUIRED',
        'the Logto Google connector needs a Google OAuth client id and secret'
      )
    }
    return { id: LOGTO_GOOGLE_CONNECTOR_ID, connectorId: 'google-universal', config: desired.google }
  }
  if (target === 'slack') {
    if (!desired.slack) {
      throw new LogtoManagementError(
        'SLACK_CONNECTOR_CREDENTIALS_REQUIRED',
        'the Logto Slack connector needs the deployment Slack App client id and secret'
      )
    }
    return { id: LOGTO_SLACK_CONNECTOR_ID, connectorId: 'slack-universal', config: desired.slack }
  }
  if (target === 'discord' && desired.discord) {
    return {
      id: LOGTO_LOGIN_APPS.discord.id,
      connectorId: 'discord-universal',
      config: { ...desired.discord, scope: 'identify' }
    }
  }
  // `organizations` refuses personal accounts; email sync stays off because any tenant's admin controls Graph `mail`.
  if (target === 'azuread' && desired.azuread) {
    return {
      id: LOGTO_LOGIN_APPS.azuread.id,
      connectorId: 'azuread-universal',
      config: {
        ...desired.azuread,
        cloudInstance: 'https://login.microsoftonline.com',
        tenantId: 'organizations',
        disableEmailSync: true
      }
    }
  }
  if (target === 'gitlab' && desired.gitlab) {
    const { baseUrl, clientId, clientSecret } = desired.gitlab
    return {
      id: LOGTO_GITLAB_CONNECTOR_ID,
      connectorId: 'oidc',
      metadata: { target: 'gitlab', name: { en: 'GitLab' } },
      config: {
        clientId,
        clientSecret,
        scope: 'openid profile email',
        authorizationEndpoint: `${baseUrl}/oauth/authorize`,
        tokenEndpoint: `${baseUrl}/oauth/token`,
        tokenEndpointAuthMethod: 'client_secret_post',
        idTokenVerificationConfig: {
          issuer: baseUrl,
          jwksUri: `${baseUrl}/oauth/discovery/keys`,
          algorithms: ['RS256']
        },
        customConfig: {},
        authRequestOptionalConfig: {},
        trustUnverifiedEmail: false
      }
    }
  }
  if (target === 'telegram' && desired.telegram) {
    return {
      id: LOGTO_LOGIN_APPS.telegram.id,
      connectorId: 'oidc',
      metadata: { target: 'telegram', name: { en: 'Telegram' } },
      config: {
        ...desired.telegram,
        scope: 'openid profile',
        authorizationEndpoint: 'https://oauth.telegram.org/auth',
        tokenEndpoint: 'https://oauth.telegram.org/token',
        tokenEndpointAuthMethod: 'client_secret_basic',
        idTokenVerificationConfig: {
          issuer: 'https://oauth.telegram.org',
          jwksUri: 'https://oauth.telegram.org/.well-known/jwks.json',
          algorithms: ['RS256']
        },
        customConfig: {},
        authRequestOptionalConfig: {},
        trustUnverifiedEmail: false
      }
    }
  }
  if (target === 'mattermost' && desired.mattermost) {
    const { clientId, clientSecret } = desired.mattermost
    const serverUrl = desired.mattermost.serverUrl.replace(/\/+$/, '')
    return {
      id: LOGTO_MATTERMOST_CONNECTOR_ID,
      connectorId: 'oauth2',
      metadata: { target: 'mattermost', name: { en: 'Mattermost' } },
      config: {
        clientId,
        clientSecret,
        authorizationEndpoint: `${serverUrl}/oauth/authorize`,
        tokenEndpoint: `${serverUrl}/oauth/access_token`,
        userInfoEndpoint: `${serverUrl}/api/v4/users/me`,
        tokenEndpointResponseType: 'json',
        profileMap: { id: 'id', name: 'username', email: UNMAPPED_EMAIL_KEY }
      }
    }
  }
  return undefined
}

function connectorMatches(connector: LogtoConnector, desired: DesiredConnector): boolean {
  return (
    connector.connectorId === desired.connectorId &&
    !(desired.connectorId === 'oauth2' && !('scope' in desired.config) && connector.config.scope !== undefined) &&
    (desired.connectorId !== 'oauth2' || connector.config.userInfoEndpoint === desired.config.userInfoEndpoint) &&
    Object.entries(desired.config).every(([key, value]) => {
      if (key === 'clientSecret') return true
      if (value === undefined) return connector.config[key] === undefined
      return isDeepStrictEqual(connector.config[key] ?? {}, value)
    })
  )
}

// Older Logto stores an unknown `disableEmailSync` key but ignores it, so trust the form, not the config.
function emailSyncOf(connector: Pick<LogtoConnector, 'config' | 'formItemKeys'>): LogtoNamedConnector['emailSync'] {
  if (!connector.formItemKeys.includes('disableEmailSync')) return 'unsupported'
  return connector.config.disableEmailSync === true ? 'off' : 'on'
}

/** Logto's connectors that pass on only an address their provider verified. */
const VERIFYING_CONNECTORS: ReadonlySet<string> = new Set([
  'github-universal',
  'google-universal',
  'slack-universal',
  'discord-universal'
])

// Every other connector is taken to copy whatever address it is given, unless its settings say it reads or keeps none.
function unprovenAddressCopying(
  connector: Pick<LogtoConnector, 'connectorId' | 'config' | 'formItemKeys'>
): 'on' | 'unsupported' | null {
  if (VERIFYING_CONNECTORS.has(connector.connectorId)) return null
  if (connector.connectorId === 'oidc' && connector.config.trustUnverifiedEmail !== true) return null
  if (connector.connectorId === 'oauth2' && asRecord(connector.config.profileMap).email === UNMAPPED_EMAIL_KEY) {
    return null
  }
  const emailSync = emailSyncOf(connector)
  return emailSync === 'off' ? null : emailSync
}

function selectConnector(connectors: readonly LogtoConnector[], target: string): LogtoConnector | undefined {
  const matches = connectors.filter((connector) => !connector.isDemo && connector.target === target)
  if (matches.length <= 1) return matches[0]
  throw new LogtoManagementError(
    'SOCIAL_CONNECTOR_AMBIGUOUS',
    `Logto has more than one social connector for target ${target}`
  )
}

function selectConnectorByName(connectors: readonly LogtoConnector[], name: string): LogtoConnector | undefined {
  const normalized = name.trim().toLocaleLowerCase('en-US')
  const matches = connectors.filter(
    (connector) => !connector.isDemo && connector.name?.trim().toLocaleLowerCase('en-US') === normalized
  )
  if (matches.length <= 1) return matches[0]
  throw new LogtoManagementError('SOCIAL_CONNECTOR_AMBIGUOUS', `Logto has more than one social connector named ${name}`)
}

/** Demo connectors holding a social target we need. They block creation and cannot be patched. */
function selectDemoConnectors(connectors: readonly LogtoConnector[], target: string): LogtoConnector[] {
  return connectors.filter((connector) => connector.isDemo && connector.target === target)
}

export class LogtoAdminClaimClient {
  private readonly base: string
  private readonly resource: string
  private token: { value: string; expiresAt: number } | undefined
  private tokenRequest: Promise<string> | undefined
  private assignmentTail: Promise<void> = Promise.resolve()

  constructor(
    private readonly config: LogtoManagementConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs: number = 5_000
  ) {
    this.base = config.endpoint.replace(/\/+$/, '')
    this.resource = config.resource
  }

  /** Ensure the exact global User role `ADMIN` exists and assign the current subject. */
  assignAdmin(subject: string): Promise<void> {
    const assignment = this.assignmentTail.then(() => this.assign(subject))
    this.assignmentTail = assignment.catch(() => undefined)
    return assignment
  }

  /** Validate only the M2M grant. Never returns the access token. */
  async verifyClientCredentials(): Promise<void> {
    await this.accessToken()
  }

  /** Resolve provider callback IDs from Logto. These are remote identities, not deployment configuration. */
  async resolveConnectorIds(targets: readonly string[]): Promise<Record<string, string>> {
    const connectors = await this.listConnectors()
    return Object.fromEntries(
      targets.flatMap((target) => {
        const connector = selectConnector(connectors, target)
        return connector ? [[target, connector.id]] : []
      })
    )
  }

  /** What sign-in by an emailed link must know of the identity service (email-link-sign-in.md §6): which social connectors can copy an unproven address onto an account, and whether it can send mail on its own. */
  async inspectEmailSignIn(): Promise<LogtoEmailSignInInspection> {
    const all = await this.listConnectors()
    // Read from Logto, not from the document: what was saved there may not have been reconciled yet.
    // Every one but an organization's own (`org-<id>`, held to the organization rule by the Control Plane): one made by hand in Logto signs in like Setup's.
    const sso = (await this.listSsoConnectors()).filter(
      (connector) =>
        !connector.connectorName.startsWith('org-') &&
        (connector.providerName !== 'OIDC' || connector.config.trustUnverifiedEmail === true)
    )
    return {
      // Every connector Logto holds, offered or not and demo or not: Logto signs in through any of them, whatever its sign-in page lists.
      copying: [
        ...all.flatMap((connector) => {
          if (connector.type === 'Email' || connector.type === 'Sms') return []
          const emailSync = unprovenAddressCopying(connector)
          return emailSync ? [{ connector: connector.name ?? connector.target, emailSync }] : []
        }),
        ...sso.map((connector) => ({ connector: connector.connectorName, emailSync: 'sso' as const }))
      ],
      mailConnector: all.some((connector) => connector.type === 'Email' && !connector.isDemo)
    }
  }

  /** Resolve standard OAuth connectors whose targets are not unique. */
  async resolveConnectorsByName(names: readonly string[]): Promise<Record<string, LogtoNamedConnector>> {
    const connectors = await this.listConnectors()
    return Object.fromEntries(
      names.flatMap((name) => {
        const connector = selectConnectorByName(connectors, name)
        if (!connector) return []
        return [
          [
            name,
            {
              id: connector.id,
              connectorId: connector.connectorId,
              target: connector.target,
              name,
              clientId: typeof connector.config.clientId === 'string' ? connector.config.clientId : null,
              emailSync: emailSyncOf(connector)
            }
          ]
        ]
      })
    )
  }

  /** Read roles without mutating Logto and report the exact ADMIN role. */
  async inspectAdminRole(): Promise<LogtoAdminRoleInspection> {
    const role = (await this.listRoles()).find((candidate) => candidate.name === ADMIN_ROLE)
    return role
      ? { exists: true, type: role.type, isDefault: role.isDefault }
      : { exists: false, type: null, isDefault: null }
  }

  async inspectSetup(desired: LogtoSetupDesired): Promise<LogtoSetupInspection> {
    const application = await this.findApplication(desired.applicationId)
    const connectors = await this.listConnectors()
    const signInExperience = await this.getSignInExperience()
    const applicationDiff: LogtoConfigurationDiff[] = []
    if (!application) {
      applicationDiff.push({
        field: 'SPA application',
        current: 'Missing',
        expected: desired.applicationId ?? desired.applicationName
      })
    } else {
      addDiff(
        applicationDiff,
        'Redirect URIs',
        stringArray(application.oidcClientMetadata.redirectUris),
        desired.redirectUris,
        containsStrings(application.oidcClientMetadata.redirectUris, desired.redirectUris)
      )
      addDiff(
        applicationDiff,
        'Post sign-out redirect URIs',
        stringArray(application.oidcClientMetadata.postLogoutRedirectUris),
        desired.postLogoutRedirectUris,
        containsStrings(application.oidcClientMetadata.postLogoutRedirectUris, desired.postLogoutRedirectUris)
      )
    }
    const signInExperienceDiff: LogtoConfigurationDiff[] = []
    addDiff(signInExperienceDiff, 'Sign-in methods', signInExperience.signIn.methods ?? null, [])
    addDiff(signInExperienceDiff, 'Sign-up identifiers', signInExperience.signUp.identifiers ?? null, [])
    addDiff(signInExperienceDiff, 'Secondary identifiers', signInExperience.signUp.secondaryIdentifiers ?? [], [])
    addDiff(signInExperienceDiff, 'Password sign-up', signInExperience.signUp.password ?? null, false)
    addDiff(signInExperienceDiff, 'Sign-up verification', signInExperience.signUp.verify ?? null, false)
    addDiff(
      signInExperienceDiff,
      'Social providers',
      signInExperience.socialSignInConnectorTargets,
      desired.socialProviders,
      sameStrings(signInExperience.socialSignInConnectorTargets, desired.socialProviders)
    )
    addDiff(signInExperienceDiff, 'Sign-in mode', signInExperience.signInMode ?? null, 'SignInAndRegister')
    addDiff(signInExperienceDiff, 'Single sign-on', signInExperience.singleSignOnEnabled, singleSignOnDesired(desired))
    const sso = desired.sso
      ? await this.inspectSsoConnector(desired.sso)
      : desired.ssoRemoved
        ? await this.inspectRemovedSsoConnector()
        : null
    const tokenClaims = tokenClaimsDesired(desired) ? await this.inspectTokenClaims() : null
    const accountEmail = desired.organizationSso === true ? await this.inspectAccountEmail() : null
    return {
      sso,
      tokenClaims,
      accountEmail,
      application: {
        id: application?.id ?? null,
        exists: application !== undefined,
        matches: application ? this.applicationMatches(application, desired) : false,
        diff: applicationDiff
      },
      connectors: desired.socialProviders.map((target) => {
        // Report demo connectors that reconciliation will replace.
        const demos = selectDemoConnectors(connectors, target).map((demo): LogtoConfigurationDiff => ({
          field: `${target} demo connector`,
          current: demo.name ?? demo.connectorId,
          expected: 'Removed'
        }))
        const expected = desiredConnector(target, desired)
        if (!expected) {
          const connector = selectConnector(connectors, target)
          return {
            target,
            id: connector?.id ?? null,
            exists: connector !== undefined,
            matches: connector !== undefined,
            diff: connector
              ? demos
              : [...demos, { field: `${target} connector`, current: 'Missing', expected: 'Configured' }]
          }
        }
        const connector = selectConnector(connectors, target)
        const diff: LogtoConfigurationDiff[] = [...demos]
        if (!connector) {
          diff.push({ field: `${target} connector`, current: 'Missing', expected: expected.id })
        } else {
          addDiff(diff, `${target} connector type`, connector.connectorId, expected.connectorId)
          addDiff(diff, `${target} client ID`, connector.config.clientId ?? null, expected.config.clientId ?? null)
          if (target === 'slack') {
            addDiff(diff, 'Slack OIDC scope', connector.config.scope ?? null, expected.config.scope ?? null)
          }
          if (!connectorMatches(connector, expected) && diff.length === demos.length) {
            diff.push({ field: `${target} OAuth client settings`, current: '*** (different)', expected: '***' })
          }
        }
        return {
          target,
          id: connector?.id ?? null,
          exists: connector !== undefined,
          matches: connector ? connectorMatches(connector, expected) : false,
          diff
        }
      }),
      signInExperienceMatches: this.signInExperienceMatches(
        signInExperience,
        desired.socialProviders,
        singleSignOnDesired(desired)
      ),
      signInExperienceDiff
    }
  }

  async reconcileSetup(
    desired: LogtoSetupDesired,
    options: LogtoSetupReconcileOptions = {}
  ): Promise<LogtoSetupReconcileResult> {
    const application = await this.ensureApplication(desired)
    if (options.noAddressCopying) await this.refuseCopyingCreation(desired)
    const created: Array<{ id: string; target: string; lost?: boolean }> = []
    let connectors: LogtoSetupReconcileResult['connectors']
    let sso: LogtoSetupReconcileResult['sso']
    let ssoConnectorsDeleted: string[]
    try {
      connectors = await this.ensureConnectors(desired, options.refreshConnectorSecrets ?? false, created)
      sso = desired.sso ? await this.ensureSsoConnector(desired.sso, options.refreshConnectorSecrets ?? false) : null
      ssoConnectorsDeleted = !desired.sso && desired.ssoRemoved ? await this.deleteManagedSsoConnectors() : []
      // Checked on the connectors as they now are, before the sign-in page offers them: an old Logto stores the setting and still copies.
      if (options.noAddressCopying) {
        const { copying } = await this.inspectEmailSignIn()
        if (copying.length > 0) {
          throw new LogtoManagementError(
            'EMAIL_SYNC_ON',
            `email sign-in is on, so Logto cannot hold these connectors while it copies their address onto accounts: ${copying.map(({ connector }) => connector).join(', ')}`
          )
        }
      }
    } catch (error) {
      if (!options.noAddressCopying) throw error
      // Whatever stopped the run before the check passed, what it created is deleted: Logto signs in through a connector it holds, offered or not.
      const left: string[] = []
      // A create that got no answer is deleted only where Logto now holds it under that id for that target.
      const held = created.some(({ lost }) => lost) ? await this.listConnectors().catch(() => null) : []
      for (const { id, target, lost } of created) {
        if (lost && !held) left.push(target)
        if (lost && !held?.some((connector) => connector.id === id && connector.target === target)) continue
        await this.request(`/api/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch((failure) => {
          // Not there is what was wanted: a create that never took effect is noted too.
          if (!(failure instanceof LogtoManagementError && failure.status === 404)) left.push(target)
        })
      }
      if (left.length > 0 && error instanceof Error) {
        error.message += `. Setup created and could not delete: ${left.join(', ')}; delete them in Logto`
      }
      throw error
    }
    const signInExperienceChanged = await this.ensureSignInExperience(
      desired.socialProviders,
      singleSignOnDesired(desired)
    )
    const tokenClaimsChanged = tokenClaimsDesired(desired) ? await this.ensureTokenClaims() : false
    const accountEmailChanged = desired.organizationSso === true ? await this.ensureAccountEmailNotEditable() : false
    const adminRoleCreated = (await this.ensureAdminRole()).created
    return {
      changed:
        application.changed ||
        connectors.some((connector) => connector.changed) ||
        (sso?.changed ?? false) ||
        ssoConnectorsDeleted.length > 0 ||
        signInExperienceChanged ||
        tokenClaimsChanged ||
        accountEmailChanged ||
        adminRoleCreated,
      application,
      connectors,
      sso,
      ssoConnectorsDeleted,
      signInExperienceChanged,
      tokenClaimsChanged,
      accountEmailChanged,
      adminRoleCreated
    }
  }

  /** Create the managed SSO connector without IdP settings, or find the one a retried create left; Logto mints its id. */
  async createSsoConnector(input: { providerName: LogtoSsoProviderName; displayName: string }): Promise<{
    id: string
    created: boolean
  }> {
    const existing = (await this.listSsoConnectors()).find(
      (connector) => connector.connectorName === MANAGED_SSO_CONNECTOR_NAME
    )
    if (existing?.providerName === input.providerName) return { id: existing.id, created: false }
    // A protocol switch replaces the managed connector: its URLs were registered for the old protocol anyway.
    if (existing) {
      await this.request(`/api/sso-connectors/${encodeURIComponent(existing.id)}`, { method: 'DELETE' })
    }
    const response = await this.ssoRequest('/api/sso-connectors', 'POST', {
      providerName: input.providerName,
      connectorName: MANAGED_SSO_CONNECTOR_NAME,
      branding: { displayName: input.displayName }
    })
    const created = parseSsoConnector(await response.json().catch(() => null))
    if (!created) throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned an invalid SSO connector')
    return { id: created.id, created: true }
  }

  /** Delete the managed SSO connector and the sign-in identities it holds; organization connectors are left alone. */
  async deleteManagedSsoConnectors(): Promise<string[]> {
    const managed = (await this.listSsoConnectors()).filter(
      (connector) => connector.connectorName === MANAGED_SSO_CONNECTOR_NAME
    )
    for (const connector of managed) {
      try {
        await this.request(`/api/sso-connectors/${encodeURIComponent(connector.id)}`, { method: 'DELETE' })
      } catch (error) {
        if (!(error instanceof LogtoManagementError && error.status === 404)) throw error
      }
    }
    return managed.map((connector) => connector.id)
  }

  private async inspectRemovedSsoConnector(): Promise<LogtoSetupInspection['sso']> {
    const managed = (await this.listSsoConnectors()).find(
      (connector) => connector.connectorName === MANAGED_SSO_CONNECTOR_NAME
    )
    if (!managed) return null
    return {
      id: managed.id,
      exists: true,
      matches: false,
      diff: [{ field: 'SSO connector', current: managed.id, expected: 'Removed' }]
    }
  }

  private async inspectSsoConnector(
    desired: LogtoSsoDesired
  ): Promise<{ id: string; exists: boolean; matches: boolean; diff: LogtoConfigurationDiff[] }> {
    const connector = await this.getSsoConnector(desired.connectorId)
    if (!connector) {
      return {
        id: desired.connectorId,
        exists: false,
        matches: false,
        diff: [{ field: 'SSO connector', current: 'Missing', expected: desired.connectorId }]
      }
    }
    const diff: LogtoConfigurationDiff[] = []
    addDiff(diff, 'SSO protocol', connector.providerName, desired.providerName)
    addDiff(diff, 'SSO display name', connector.branding.displayName ?? null, desired.displayName)
    addDiff(
      diff,
      'SSO email domains',
      connector.domains,
      desired.domains,
      sameStrings(connector.domains, desired.domains)
    )
    if (!ssoConfigMatches(connector.config, desired.config)) {
      diff.push({ field: 'SSO identity provider settings', current: 'Different', expected: 'Configured' })
    }
    return { id: connector.id, exists: true, matches: diff.length === 0, diff }
  }

  private async ensureSsoConnector(
    desired: LogtoSsoDesired,
    refreshSecret: boolean
  ): Promise<{ id: string; changed: boolean }> {
    const connector = await this.getSsoConnector(desired.connectorId)
    if (!connector) {
      throw new LogtoManagementError(
        'SSO_CONNECTOR_MISSING',
        'the SSO connector no longer exists in Logto; create it again and give the identity provider its new URLs'
      )
    }
    if (connector.providerName !== desired.providerName) {
      throw new LogtoManagementError(
        'SSO_CONNECTOR_REJECTED',
        `the Logto SSO connector uses ${connector.providerName}, not ${desired.providerName}`
      )
    }
    const matches =
      !refreshSecret &&
      connector.branding.displayName === desired.displayName &&
      sameStrings(connector.domains, desired.domains) &&
      ssoConfigMatches(connector.config, desired.config)
    if (matches) return { id: connector.id, changed: false }
    await this.ssoRequest(`/api/sso-connectors/${encodeURIComponent(connector.id)}`, 'PATCH', {
      config: desired.config,
      domains: desired.domains,
      branding: { ...connector.branding, displayName: desired.displayName }
    })
    return { id: connector.id, changed: true }
  }

  private async listSsoConnectors(): Promise<LogtoSsoConnector[]> {
    const rows = await this.getJson<unknown>('/api/sso-connectors')
    if (!Array.isArray(rows))
      throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned invalid SSO connectors')
    return rows.map(parseSsoConnector).filter((connector): connector is LogtoSsoConnector => connector !== null)
  }

  private async getSsoConnector(id: string): Promise<LogtoSsoConnector | undefined> {
    try {
      return parseSsoConnector(await this.getJson(`/api/sso-connectors/${encodeURIComponent(id)}`)) ?? undefined
    } catch (error) {
      if (error instanceof LogtoManagementError && error.status === 404) return undefined
      throw error
    }
  }

  /** Logto validates SSO settings against the IdP itself, so its refusal carries the reason the operator needs. */
  private async ssoRequest(path: string, method: 'POST' | 'PATCH', body: Record<string, unknown>): Promise<Response> {
    try {
      return await this.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    } catch (error) {
      if (!(error instanceof LogtoManagementError) || !error.status || error.status >= 500) throw error
      throw new LogtoManagementError(
        'SSO_CONNECTOR_REJECTED',
        `Logto rejected the SSO connector settings${error.detail ? `: ${error.detail.replace(/\.+$/, '')}` : ''}. An identity provider on a private network also needs its address in Logto's SSRF_ALLOWED_ADDRESSES.`,
        error.status
      )
    }
  }

  private async assign(subject: string): Promise<void> {
    const { role } = await this.ensureAdminRole()
    await this.request(`/api/users/${encodeURIComponent(subject)}/roles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roleIds: [role.id] })
    })
  }

  private async ensureAdminRole(): Promise<{ role: LogtoRole; created: boolean }> {
    const roles = await this.listRoles()
    const existing = roles.find((role) => role.name === ADMIN_ROLE)
    if (existing) {
      if (existing.type !== 'User' || existing.isDefault) {
        throw new LogtoManagementError(
          'ADMIN_ROLE_TYPE_INVALID',
          'the existing Logto ADMIN role must be a non-default User role'
        )
      }
      return { role: existing, created: false }
    }

    const response = await this.request('/api/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: ADMIN_ROLE,
        description: 'AgentConnect deployment administrators',
        type: 'User',
        isDefault: false
      })
    })
    const created = (await response.json().catch(() => null)) as Partial<LogtoRole> | null
    if (
      !created ||
      typeof created.id !== 'string' ||
      created.name !== ADMIN_ROLE ||
      created.type !== 'User' ||
      created.isDefault !== false
    ) {
      throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned an invalid ADMIN role', response.status)
    }
    return { role: created as LogtoRole, created: true }
  }

  private async ensureApplication(
    desired: LogtoSetupDesired
  ): Promise<{ id: string; created: boolean; changed: boolean }> {
    const existing = await this.findApplication(desired.applicationId)
    if (!existing) {
      const response = await this.request('/api/applications', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: desired.applicationName,
          description: 'AgentConnect browser application',
          type: 'SPA',
          oidcClientMetadata: {
            redirectUris: desired.redirectUris,
            postLogoutRedirectUris: desired.postLogoutRedirectUris
          },
          customData: { [MANAGED_APP_TAG]: MANAGED_APP_TAG_VALUE }
        })
      })
      return { id: parseApplication(await response.json().catch(() => null)).id, created: true, changed: true }
    }
    this.requireSpa(existing)
    if (this.applicationMatches(existing, desired)) {
      return { id: existing.id, created: false, changed: false }
    }
    const response = await this.request(`/api/applications/${encodeURIComponent(existing.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        oidcClientMetadata: {
          ...existing.oidcClientMetadata,
          redirectUris: mergeStrings(existing.oidcClientMetadata.redirectUris, desired.redirectUris),
          postLogoutRedirectUris: mergeStrings(
            existing.oidcClientMetadata.postLogoutRedirectUris,
            desired.postLogoutRedirectUris
          )
        },
        customData: { ...existing.customData, [MANAGED_APP_TAG]: MANAGED_APP_TAG_VALUE }
      })
    })
    return { id: parseApplication(await response.json().catch(() => null)).id, created: false, changed: true }
  }

  private async findApplication(applicationId: string | undefined): Promise<LogtoApplication | undefined> {
    if (applicationId) {
      try {
        const application = parseApplication(
          await this.getJson(`/api/applications/${encodeURIComponent(applicationId)}`)
        )
        this.requireSpa(application)
        return application
      } catch (error) {
        if (!(error instanceof LogtoManagementError) || error.status !== 404) throw error
      }
    }
    const tagged = (await this.listApplications()).filter(hasManagedTag)
    if (tagged.length > 1) {
      throw new LogtoManagementError(
        'MANAGED_APPLICATION_AMBIGUOUS',
        'Logto has more than one AgentConnect-managed browser application'
      )
    }
    if (tagged[0]) this.requireSpa(tagged[0])
    return tagged[0]
  }

  private requireSpa(application: LogtoApplication): void {
    if (application.type !== 'SPA') {
      throw new LogtoManagementError(
        'APPLICATION_TYPE_INVALID',
        `the selected Logto application ${application.id} must be a SPA`
      )
    }
  }

  private applicationMatches(application: LogtoApplication, desired: LogtoSetupDesired): boolean {
    return (
      application.type === 'SPA' &&
      (application.id === desired.applicationId || hasManagedTag(application)) &&
      containsStrings(application.oidcClientMetadata.redirectUris, desired.redirectUris) &&
      containsStrings(application.oidcClientMetadata.postLogoutRedirectUris, desired.postLogoutRedirectUris)
    )
  }

  private async listApplications(): Promise<LogtoApplication[]> {
    const result: LogtoApplication[] = []
    for (let page = 1; ; page += 1) {
      const rows = await this.getJson<unknown>(`/api/applications?page=${page}&page_size=100`)
      if (!Array.isArray(rows)) {
        throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned invalid applications')
      }
      result.push(...rows.map(parseApplication))
      if (rows.length < 100) return result
    }
  }

  // Asked of the connector's description before it is created; with no description it counts as one that cannot keep its address off accounts.
  private async refuseCopyingCreation(desired: LogtoSetupDesired): Promise<void> {
    const existing = await this.listConnectors()
    const copying: string[] = []
    for (const target of desired.socialProviders) {
      const expected = desiredConnector(target, desired)
      if (!expected || selectConnector(existing, target)) continue
      const factory = await this.request(`/api/connector-factories/${encodeURIComponent(expected.connectorId)}`)
        .then((response) => response.json())
        .catch(() => null)
      const formItemKeys = formItemKeysOf(asRecord(factory).formItems)
      if (unprovenAddressCopying({ connectorId: expected.connectorId, config: expected.config, formItemKeys })) {
        copying.push(target)
      }
    }
    if (copying.length > 0) {
      throw new LogtoManagementError(
        'EMAIL_SYNC_ON',
        `email sign-in is on, so Logto cannot hold these connectors while it copies their address onto accounts: ${copying.join(', ')}`
      )
    }
  }

  private async ensureConnectors(
    desired: LogtoSetupDesired,
    refreshSecrets: boolean,
    created: Array<{ id: string; target: string; lost?: boolean }>
  ): Promise<Array<{ target: string; id: string; created: boolean; changed: boolean }>> {
    const existing = await this.listConnectors()
    const result: Array<{ target: string; id: string; created: boolean; changed: boolean }> = []
    for (const target of desired.socialProviders) {
      const expected = desiredConnector(target, desired)
      if (!expected) {
        const connector = selectConnector(existing, target)
        if (!connector) {
          // Never delete a demo connector we cannot replace — name it so the operator can.
          throw new LogtoManagementError(
            'SOCIAL_CONNECTOR_UNSUPPORTED',
            selectDemoConnectors(existing, target).length > 0
              ? `a Logto demo connector occupies the ${target} social target; delete it in Logto, then create the real ${target} connector`
              : `automatic creation is not supported for the missing Logto social connector ${target}`
          )
        }
        result.push({ target, id: connector.id, created: false, changed: false })
        continue
      }
      const connector = selectConnector(existing, target)
      if (connector && connector.connectorId !== expected.connectorId) {
        throw new LogtoManagementError(
          'SOCIAL_CONNECTOR_UNSUPPORTED',
          `the existing ${target} connector must use ${expected.connectorId}`
        )
      }
      // OIDC subjects are issuer-local; reusing a target for another issuer could attach someone else's identity.
      if (
        connector &&
        expected.connectorId === 'oidc' &&
        asRecord(connector.config.idTokenVerificationConfig).issuer !==
          asRecord(expected.config.idTokenVerificationConfig).issuer
      ) {
        throw new LogtoManagementError(
          'SOCIAL_CONNECTOR_UNSUPPORTED',
          `the existing ${target} sign-in issuer cannot be changed; migrate linked identities before switching instances`
        )
      }
      await this.deleteDemoConnectors(existing, target)
      if (connector && connectorMatches(connector, expected) && !refreshSecrets) {
        result.push({ target, id: connector.id, created: false, changed: false })
        continue
      }
      if (connector) {
        const response = await this.request(`/api/connectors/${encodeURIComponent(connector.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            config: expected.config,
            ...(expected.metadata ? { metadata: expected.metadata } : {}),
            syncProfile: true
          })
        })
        const updated = parseConnector(await response.json().catch(() => null))
        if (!updated || updated.target !== target) {
          throw new LogtoManagementError('LOGTO_UNAVAILABLE', `Logto returned an invalid ${target} connector`)
        }
        existing.splice(existing.indexOf(connector), 1, updated)
        result.push({ target, id: updated.id, created: false, changed: true })
        continue
      }
      // An id Logto already uses is another connector's: asking for it could only fail, and it is never this run's to delete.
      if (existing.some((held) => held.id === expected.id)) {
        throw new LogtoManagementError(
          'SOCIAL_CONNECTOR_UNSUPPORTED',
          `another Logto connector already has the id ${expected.id}; delete it in Logto, then create the ${target} connector`
        )
      }
      const response = await this.request('/api/connectors', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: expected.id,
          connectorId: expected.connectorId,
          config: expected.config,
          ...(expected.metadata ? { metadata: expected.metadata } : {}),
          syncProfile: true
        })
      }).catch((failure: unknown) => {
        // A refusal created nothing; no answer at all leaves it unknown whether Logto created it.
        if (!(failure instanceof LogtoManagementError && failure.status !== undefined)) {
          created.push({ id: expected.id, target, lost: true })
        }
        throw failure
      })
      const made = parseConnector(await response.json().catch(() => null))
      // Under the id Logto answered with, should it not be the one asked for.
      created.push({ id: made?.id ?? expected.id, target })
      if (!made || made.target !== target) {
        throw new LogtoManagementError(
          'LOGTO_UNAVAILABLE',
          `Logto returned an invalid ${target} connector`,
          response.status
        )
      }
      existing.push(made)
      result.push({ target, id: made.id, created: true, changed: true })
    }
    return result
  }

  /**
   * Drop the Logto Cloud demo connectors parked on a managed target. Logto rejects creating the
   * real connector while one holds the same target and platform, and rejects patching the demo one.
   */
  private async deleteDemoConnectors(existing: LogtoConnector[], target: string): Promise<void> {
    for (const demo of selectDemoConnectors(existing, target)) {
      await this.request(`/api/connectors/${encodeURIComponent(demo.id)}`, { method: 'DELETE' })
      existing.splice(existing.indexOf(demo), 1)
    }
  }

  private async listConnectors(): Promise<LogtoConnector[]> {
    const rows = await this.getJson<unknown>('/api/connectors')
    if (!Array.isArray(rows)) throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned invalid connectors')
    return rows.map(parseConnector).filter((connector): connector is LogtoConnector => connector !== null)
  }

  private async getSignInExperience(): Promise<LogtoSignInExperience> {
    const value = asRecord(await this.getJson('/api/sign-in-exp'))
    if (!Array.isArray(value.socialSignInConnectorTargets) || !value.signIn || !value.signUp) {
      throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned an invalid sign-in experience')
    }
    return {
      signIn: asRecord(value.signIn),
      signUp: asRecord(value.signUp),
      socialSignInConnectorTargets: stringArray(value.socialSignInConnectorTargets),
      singleSignOnEnabled: value.singleSignOnEnabled === true,
      signInMode: value.signInMode
    }
  }

  private signInExperienceMatches(current: LogtoSignInExperience, targets: readonly string[], sso: boolean): boolean {
    const methods = current.signIn.methods
    const identifiers = current.signUp.identifiers
    const secondaryIdentifiers = current.signUp.secondaryIdentifiers
    return (
      Array.isArray(methods) &&
      methods.length === 0 &&
      Array.isArray(identifiers) &&
      identifiers.length === 0 &&
      current.signUp.password === false &&
      current.signUp.verify === false &&
      (secondaryIdentifiers === undefined ||
        (Array.isArray(secondaryIdentifiers) && secondaryIdentifiers.length === 0)) &&
      current.signInMode === 'SignInAndRegister' &&
      sameStrings(current.socialSignInConnectorTargets, targets) &&
      current.singleSignOnEnabled === sso
    )
  }

  private async ensureSignInExperience(targets: readonly string[], sso: boolean): Promise<boolean> {
    const current = await this.getSignInExperience()
    if (this.signInExperienceMatches(current, targets, sso)) return false
    await this.request('/api/sign-in-exp', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        signIn: { methods: [] },
        signUp: { identifiers: [], password: false, verify: false, secondaryIdentifiers: [] },
        socialSignInConnectorTargets: targets,
        singleSignOnEnabled: sso,
        signInMode: 'SignInAndRegister'
      })
    })
    return true
  }

  /** The installed access-token claims script, or null when none is set. */
  private async accessTokenClaimsScript(): Promise<string | null> {
    try {
      const script = asRecord(await this.getJson(ACCESS_TOKEN_CLAIMS_PATH)).script
      return typeof script === 'string' ? script : null
    } catch (error) {
      if (error instanceof LogtoManagementError && error.status === 404) return null
      throw error
    }
  }

  private async inspectTokenClaims(): Promise<{ matches: boolean; diff: LogtoConfigurationDiff[] }> {
    const current = await this.accessTokenClaimsScript()
    const matches = current === ACCESS_TOKEN_CLAIMS_SCRIPT
    return {
      matches,
      diff: matches
        ? []
        : [
            {
              field: 'Access token claims',
              current: current === null ? 'Missing' : 'Different script',
              expected: 'Managed script'
            }
          ]
    }
  }

  private async ensureTokenClaims(): Promise<boolean> {
    if ((await this.accessTokenClaimsScript()) === ACCESS_TOKEN_CLAIMS_SCRIPT) return false
    await this.request(ACCESS_TOKEN_CLAIMS_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ script: ACCESS_TOKEN_CLAIMS_SCRIPT })
    })
    return true
  }

  /** The account center's per-field permissions; an unset field is off. */
  private async accountCenterFields(): Promise<Record<string, unknown>> {
    return asRecord(asRecord(await this.getJson(ACCOUNT_CENTER_PATH)).fields)
  }

  private async inspectAccountEmail(): Promise<{ matches: boolean; diff: LogtoConfigurationDiff[] }> {
    const email = (await this.accountCenterFields()).email ?? 'Off'
    const matches = email !== 'Edit'
    return {
      matches,
      diff: matches ? [] : [{ field: 'Account center email', current: email, expected: 'ReadOnly or Off' }]
    }
  }

  private async ensureAccountEmailNotEditable(): Promise<boolean> {
    const fields = await this.accountCenterFields()
    if (fields.email !== 'Edit') return false
    // The whole field list is written back, so the other permissions stay as they are.
    await this.request(ACCOUNT_CENTER_PATH, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { ...fields, email: 'ReadOnly' } })
    })
    return true
  }

  private async listRoles(): Promise<LogtoRole[]> {
    const result: LogtoRole[] = []
    for (let page = 1; ; page += 1) {
      const rows = await this.getJson<unknown[]>(`/api/roles?page=${page}&page_size=100`)
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const candidate = row as Partial<LogtoRole>
        if (
          typeof candidate.id === 'string' &&
          typeof candidate.name === 'string' &&
          (candidate.type === 'User' || candidate.type === 'MachineToMachine') &&
          typeof candidate.isDefault === 'boolean'
        ) {
          result.push(candidate as LogtoRole)
        }
      }
      if (rows.length < 100) return result
    }
  }

  private async getJson<T>(path: string): Promise<T> {
    const response = await this.request(path)
    try {
      return (await response.json()) as T
    } catch {
      throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned malformed JSON', response.status)
    }
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const send = (token: string) =>
      this.fetchImpl(`${this.base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    let response: Response
    try {
      const token = await this.accessToken()
      response = await send(token)
      // A rotated signing key invalidates the cached token before it expires, so a 401 drops it and retries once on a new one.
      if (response.status === 401) {
        if (this.token?.value === token) this.token = undefined
        response = await send(await this.accessToken())
      }
    } catch (error) {
      throw new LogtoManagementError(
        'LOGTO_UNAVAILABLE',
        `Logto request failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (!response.ok) {
      const body = asRecord(await response.json().catch(() => null))
      throw new LogtoManagementError(
        'LOGTO_UNAVAILABLE',
        `Logto request failed: HTTP ${response.status}`,
        response.status,
        typeof body.message === 'string' ? body.message : undefined
      )
    }
    return response
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt) return this.token.value
    this.tokenRequest ??= this.fetchAccessToken().finally(() => {
      this.tokenRequest = undefined
    })
    return this.tokenRequest
  }

  private async fetchAccessToken(): Promise<string> {
    let response: Response
    try {
      response = await this.fetchImpl(`${this.base}/oidc/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.config.appId}:${this.config.appSecret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          resource: this.resource,
          scope: 'all'
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch (error) {
      throw new LogtoManagementError(
        'LOGTO_UNAVAILABLE',
        `Logto token request failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (!response.ok) {
      throw new LogtoManagementError(
        'LOGTO_UNAVAILABLE',
        `Logto token request failed: HTTP ${response.status}`,
        response.status
      )
    }
    const payload = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null
    if (!payload || typeof payload.access_token !== 'string' || typeof payload.expires_in !== 'number') {
      throw new LogtoManagementError('LOGTO_UNAVAILABLE', 'Logto returned a malformed token response')
    }
    this.token = {
      value: payload.access_token,
      expiresAt: this.now() + Math.max(0, payload.expires_in * 1000 - 60_000)
    }
    return this.token.value
  }
}
