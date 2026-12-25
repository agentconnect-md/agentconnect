/**
 * `OAuthService` — the embedded OAuth 2.1 Authorization Server's business logic
 * (docs/designs/agent-assistant.md §7).
 *
 * The CP issues its OWN tokens so MCP clients (claude.ai / Claude Code) can do the
 * browser login flow: DCR registration, single-use PKCE authorization codes, access
 * tokens (an `api_key` row, principalType='oauth', 1h) and rotating refresh tokens.
 * The human login on /authorize is delegated to the web console (Logto / devAuth);
 * this module never sees a password. Pure logic + repos — no Fastify, so it is unit-
 * and integration-testable in isolation.
 */
import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto'
import { OrgId } from '../domain/ids.js'
import type { Clock } from '../domain/clock.js'
import type { ApiKeyAdmin } from '../ports.js'
import type {
  AppDeviceListing,
  AppDeviceRecord,
  AuditRepo,
  DeviceGrantMethod,
  DeviceInfoInput,
  DeviceLinkGuard,
  DeviceLinkRecord,
  DeviceLinkStatus,
  DeviceSignOutBy,
  OAuthRepo,
  OAuthClientRecord,
  OAuthGrantRecord,
  OrgRepo
} from '../persistence/ports.js'
import { ApiKeyCodec } from './apiKey.js'
import type { NewDeviceNotifier } from './newDeviceEmail.js'

/** base64url(SHA-256(input)) — the PKCE S256 transform (agent-assistant.md §7). */
function s256(input: string): string {
  return createHash('sha256').update(input).digest('base64url')
}

/** The scopes the AgentConnect MCP resource understands (agent-assistant.md §6.2). */
export const MCP_SCOPES = ['mcp:read', 'mcp:write'] as const
/** Use AHP endpoints as the user; it grants nothing on REST or MCP (ahp-client-sign-in.md §3.1). */
export const AHP_SCOPE = 'ahp'
export const OAUTH_SCOPES = [...MCP_SCOPES, AHP_SCOPE] as const

const CLIENT_TTL_MS = 90 * 86_400_000 // DCR registration TTL
const CODE_TTL_MS = 60_000 // authorization code — short (single browser round-trip)
const ACCESS_TTL_SEC = 3600 // access token = 1h
const REFRESH_TTL_MS = 30 * 86_400_000 // refresh inactivity window, slid on each use
const DEFAULT_GRANT_TYPES = ['authorization_code', 'refresh_token']

export interface OAuthTokens {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
  /** The grant's organization, so a client need not probe for it (mobile-devices-qr-login.md §3.5). */
  org_id: string
  org_name: string | null
}

/** RFC 6749 §5.2 error (the `error` code is what clients branch on). */
export interface OAuthFailure {
  error:
    | 'invalid_request'
    | 'invalid_grant'
    | 'invalid_client'
    | 'unauthorized_client'
    | 'unsupported_grant_type'
    | 'invalid_scope'
    | 'invalid_target'
    | 'authorization_pending'
    | 'slow_down'
    | 'access_denied'
    | 'expired_token'
  error_description?: string
}

export type OAuthResult<T> = { ok: true; value: T } | { ok: false; failure: OAuthFailure }

const fail = (error: OAuthFailure['error'], error_description?: string): { ok: false; failure: OAuthFailure } => ({
  ok: false,
  failure: error_description ? { error, error_description } : { error }
})

/** Is this a loopback redirect (RFC 8252) whose port must be ignored on match? */
function isLoopback(u: URL): boolean {
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
}

/** A redirect_uri is registerable if it is https, or an http loopback (native apps). */
export function isRegisterableRedirectUri(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.hash) return false // fragments are never allowed in redirect URIs
  return u.protocol === 'https:' || isLoopback(u)
}

/** Does `requested` match one of the client's registered redirect URIs? Exact match,
 *  except loopback URIs compare scheme+host+path and IGNORE the port (RFC 8252 §7.3 —
 *  native clients bind an ephemeral localhost port per attempt). */
export function redirectUriMatches(registered: string[], requested: string): boolean {
  let req: URL
  try {
    req = new URL(requested)
  } catch {
    return false
  }
  return registered.some((r) => {
    if (r === requested) return true
    let reg: URL
    try {
      reg = new URL(r)
    } catch {
      return false
    }
    if (!isLoopback(reg) || !isLoopback(req)) return false
    return reg.protocol === req.protocol && reg.hostname === req.hostname && reg.pathname === req.pathname
  })
}

/** Supported requested scopes, `mcp:read` when none; null when one request mixes AHP and MCP scopes. */
export function normalizeScopes(raw: string | undefined | null): string[] | null {
  const requested = (raw ?? '').split(/\s+/).filter(Boolean)
  const mcp = MCP_SCOPES.filter((s) => requested.includes(s))
  if (requested.includes(AHP_SCOPE)) return mcp.length > 0 ? null : [AHP_SCOPE]
  return mcp.length > 0 ? mcp : ['mcp:read']
}

/** The agent a per-agent AHP endpoint on the configured relay names, if `resource` is one (ahp-client-sign-in.md §3.2). */
export function ahpResourceAgent(
  resource: string | null | undefined,
  relayUrl: string | undefined
): string | undefined {
  if (!resource || !relayUrl) return undefined
  let url: URL
  try {
    url = new URL(resource)
  } catch {
    return undefined
  }
  const match = /^\/ahp\/agents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname)
  if (url.protocol !== 'https:' || url.host !== new URL(relayUrl).host || url.search || url.hash) return undefined
  return match?.[1]
}

/** The QR sign-in's grant type and its windows (mobile-devices-qr-login.md §3.3). */
export const DEVICE_LINK_GRANT_TYPE = 'urn:agentconnect:params:oauth:grant-type:device-link'
/** Organization switching: a device grant's refresh token for a sibling grant in another organization (§6.2). */
export const TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange'
export const REFRESH_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:refresh_token'
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
const LINK_CLAIM_MS = 120_000 // waiting → claimed
const LINK_STEP_MS = 60_000 // claimed → approved, approved → redeemed
const LINK_MAX_AGE_MS = 240_000 // no link outlives creation + the sum of the windows
const LINK_HEARTBEAT_MS = 10_000 // the dialog must have polled this recently
const LINK_POLL_SEC = 2
const LINK_MAX_OPEN = 3
const LINK_MAX_PER_HOUR = 30
const LINK_CODE_RE = /^[A-Za-z0-9_-]{22}$/
const OPEN_LINK: DeviceLinkStatus[] = ['waiting', 'claimed', 'approved']

/** What the console's dialog sees of a link (§3.4); never the matching number itself. */
export interface DeviceLinkView {
  status: DeviceLinkStatus
  expiresAt: Date
  device: DeviceInfoInput | null
  deviceId: string | null
  orgId: string
  /** The three numbers the member picks the phone's from, while the link waits for approval (§4.1). */
  matchChoices: number[]
}

/** A two-digit number for the phone and three distinct shuffled choices that include it (§4.1). */
export function matchingNumbers(pick: (min: number, max: number) => number = randomInt): {
  number: number
  choices: number[]
} {
  const choices: number[] = []
  while (choices.length < 3) {
    const n = pick(10, 100)
    if (!choices.includes(n)) choices.push(n)
  }
  return { number: choices[pick(0, 3)]!, choices }
}

export type DeviceLinkApproval = 'approved' | 'mismatch' | 'conflict'

const DEVICE_PLATFORMS = ['ios', 'android', 'macos'] as const
const PLATFORM_NAMES: Record<(typeof DEVICE_PLATFORMS)[number], string> = {
  ios: 'iPhone',
  android: 'Android phone',
  macos: 'Mac'
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Plain text, control characters dropped, trimmed and capped; empty reads as absent. */
export function deviceText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return clean.length > 0 ? clean.slice(0, max) : undefined
}

/** The device fields of a token request (mobile-devices-qr-login.md §3.4, §5.3); undefined unless they name a device. */
export function parseDeviceInfo(body: Record<string, unknown>): DeviceInfoInput | undefined {
  const installationId = typeof body.installation_id === 'string' ? body.installation_id.toLowerCase() : ''
  const platform = DEVICE_PLATFORMS.find((p) => p === body.device_platform)
  if (!UUID_RE.test(installationId) || !platform) return undefined
  const model = deviceText(body.device_model, 64)
  return {
    installationId,
    platform,
    name: deviceText(body.device_name, 64) ?? model ?? PLATFORM_NAMES[platform],
    model: model ?? null,
    osVersion: deviceText(body.os_version, 32) ?? null,
    appId: deviceText(body.app_id, 255) ?? null,
    appVersion: deviceText(body.app_version, 32) ?? null
  }
}

export class OAuthService {
  constructor(
    private readonly oauth: OAuthRepo,
    private readonly apiKeys: ApiKeyAdmin,
    private readonly codec: ApiKeyCodec,
    private readonly clock: Clock,
    /** A grant acts for a member of its organization, so it stops with the membership. */
    private readonly orgs: Pick<OrgRepo, 'roleOf' | 'displayNameById'>,
    /** Device sign-ins and sign-outs are recorded in the organization's audit log (mobile-devices-qr-login.md §4.4). */
    private readonly audit?: Pick<AuditRepo, 'append'>,
    /** Told about a device's first sign-in, for the new-device email (§4.5). */
    private readonly notifier?: NewDeviceNotifier
  ) {}

  private now(): number {
    return this.clock.now()
  }

  /** RFC 7591 dynamic client registration. Public clients only (no secret); PKCE is the
   *  proof. We generate the opaque `client_id` (`mcp-<uuid>`). Returns the created record
   *  or a validation failure. */
  async registerClient(input: {
    clientName?: string
    redirectUris: unknown
    grantTypes?: unknown
  }): Promise<OAuthResult<OAuthClientRecord>> {
    const uris = Array.isArray(input.redirectUris)
      ? input.redirectUris.filter((u): u is string => typeof u === 'string')
      : []
    if (uris.length === 0) return fail('invalid_request', 'redirect_uris is required')
    if (!uris.every(isRegisterableRedirectUri)) {
      return fail('invalid_request', 'redirect_uris must be https or http loopback, without a fragment')
    }
    const grantTypes =
      Array.isArray(input.grantTypes) && input.grantTypes.every((g): g is string => typeof g === 'string')
        ? input.grantTypes
        : DEFAULT_GRANT_TYPES
    const client = await this.oauth.createClient({
      clientId: `mcp-${randomUUID()}`,
      ...(input.clientName ? { clientName: input.clientName } : {}),
      redirectUris: uris,
      grantTypes,
      expiresAt: new Date(this.now() + CLIENT_TTL_MS)
    })
    return { ok: true, value: client }
  }

  async getActiveClient(clientId: string): Promise<OAuthClientRecord | null> {
    const client = await this.oauth.getClient(clientId)
    if (!client) return null
    return client.expiresAt.getTime() > this.now() ? client : null
  }

  /** Issue a single-use authorization code after the user has consented (the console
   *  route has already authenticated the user + verified org membership + redirect_uri).
   *  Returns the plaintext code (hash-only at rest). */
  async issueCode(input: {
    clientId: string
    redirectUri: string
    userId: string
    orgId: string
    scopes: string[]
    codeChallenge: string
    codeChallengeMethod: string
    resource?: string | null
    /** The consent page showed the device notice; the approving session's sign-in is kept for later switching (§5.3). */
    device?: { signInSubject: string | null; signInSsoConnector: string | null }
  }): Promise<string> {
    const minted = this.codec.mint()
    await this.oauth.createCode({
      codeHash: minted.hash,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      userId: input.userId,
      orgId: OrgId(input.orgId),
      scopes: input.scopes,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: input.codeChallengeMethod,
      resource: input.resource ?? null,
      expiresAt: new Date(this.now() + CODE_TTL_MS),
      ...(input.device
        ? {
            device: true,
            signInSubject: input.device.signInSubject,
            signInSsoConnector: input.device.signInSsoConnector
          }
        : {})
    })
    return minted.token
  }

  /** Exchange an authorization code + PKCE verifier for tokens (grant_type=authorization_code).
   *  Atomically consumes the single-use code, verifies PKCE S256, then mints the grant. */
  async exchangeCode(input: {
    ipAddress?: string
    code: string
    clientId: string
    redirectUri: string
    codeVerifier: string
    /** What the app says about itself; it makes a device grant only when the consent page showed the notice (§5.3). */
    device?: DeviceInfoInput
  }): Promise<OAuthResult<OAuthTokens>> {
    const parsed = this.codec.parse(input.code)
    if (!parsed) return fail('invalid_grant', 'malformed code')
    // Atomic single-use consume — a replayed/concurrent exchange loses the race → null.
    const code = await this.oauth.consumeCode(this.codec.hash(parsed.secret), new Date(this.now()))
    if (!code) return fail('invalid_grant', 'code is invalid, expired, or already used')
    if (code.clientId !== input.clientId) return fail('invalid_grant', 'client mismatch')
    if (code.redirectUri !== input.redirectUri) return fail('invalid_grant', 'redirect_uri mismatch')
    // PKCE: the verifier must hash to the challenge bound at authorize time (S256 only).
    if (code.codeChallengeMethod !== 'S256' || s256(input.codeVerifier) !== code.codeChallenge) {
      return fail('invalid_grant', 'PKCE verification failed')
    }
    // Consent checked the membership; it may have ended since.
    if ((await this.orgs.roleOf(code.orgId, code.userId)) === null) {
      return fail('invalid_grant', 'no longer a member of the organization')
    }
    if (code.device && input.device && !code.scopes.includes(AHP_SCOPE)) {
      return this.mintDeviceGrantTokens({
        ipAddress: input.ipAddress,
        userId: code.userId,
        orgId: code.orgId,
        clientId: code.clientId,
        scopes: code.scopes,
        resource: code.resource,
        device: input.device,
        method: 'browser',
        canSwitch: true,
        signInSubject: code.signInSubject,
        signInSsoConnector: code.signInSsoConnector
      })
    }
    return this.mintGrantTokens({
      userId: code.userId,
      orgId: code.orgId,
      clientId: code.clientId,
      scopes: code.scopes,
      resource: code.resource
    })
  }

  /** Rotate a refresh token for a fresh access token (grant_type=refresh_token). */
  async refresh(input: { refreshToken: string }): Promise<OAuthResult<OAuthTokens>> {
    const parsed = this.codec.parse(input.refreshToken)
    if (!parsed) return fail('invalid_grant', 'malformed refresh token')
    const presentedHash = this.codec.hash(parsed.secret)
    const grant = await this.oauth.findGrantByRefreshHash(presentedHash)
    if (!grant) return fail('invalid_grant', 'unknown refresh token')
    if (grant.revokedAt) return fail('invalid_grant', 'grant revoked')
    if (grant.rtExpiresAt && grant.rtExpiresAt.getTime() <= this.now()) return fail('invalid_grant', 'refresh expired')
    // A grant does not outlive the membership it was given under, and does not come back with it: the client asks again.
    if ((await this.orgs.roleOf(grant.orgId, grant.userId)) === null) {
      await this.oauth.revokeGrant(grant.id, new Date(this.now()))
      await this.apiKeys.revokeOauthGrantTokens(grant.id)
      return fail('invalid_grant', 'no longer a member of the organization')
    }

    const newRt = this.codec.mint()
    const rotated = await this.oauth.rotateGrant(grant.id, grant.rtHash, {
      rtHash: newRt.hash,
      prevRtHash: grant.rtHash, // the just-superseded token stays valid for one more use
      rtExpiresAt: new Date(this.now() + REFRESH_TTL_MS),
      lastUsedAt: new Date(this.now())
    })
    // Lost a concurrent rotation race — reject rather than fork the token chain; the
    // client re-auths. (Sequential lost-response retries succeed via the prev-hash window.)
    if (!rotated) return fail('invalid_grant', 'refresh token superseded')

    const access = await this.apiKeys.mintOauthAccess({
      userId: rotated.userId,
      orgId: rotated.orgId,
      scopes: rotated.scopes,
      oauthGrantId: rotated.id,
      ttlSeconds: ACCESS_TTL_SEC
    })
    // Close the disconnect↔refresh race: a concurrent revokeGrant may have set
    // revokedAt AND run its cascade sweep between our rotate and this mint, leaving
    // the freshly-minted token alive under a revoked grant. Re-check and re-sweep so
    // "disconnect" reliably kills active access (the sweep now sees the new token).
    const check = await this.oauth.getGrant(rotated.id)
    if (!check || check.revokedAt) {
      await this.apiKeys.revokeOauthGrantTokens(rotated.id)
      return fail('invalid_grant', 'grant revoked')
    }
    return {
      ok: true,
      value: {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SEC,
        refresh_token: newRt.token,
        scope: rotated.scopes.join(' '),
        ...(await this.orgFields(rotated.orgId))
      }
    }
  }

  private async orgFields(orgId: string): Promise<{ org_id: string; org_name: string | null }> {
    return { org_id: orgId, org_name: await this.orgs.displayNameById(orgId) }
  }

  /** Create or join the device, replace its grant in the organization, and mint the first access token (§5.3). */
  async mintDeviceGrantTokens(input: {
    ipAddress?: string
    userId: string
    orgId: string
    clientId: string
    scopes: string[]
    resource: string | null
    device: DeviceInfoInput
    method: DeviceGrantMethod
    canSwitch: boolean
    signInSubject: string | null
    signInSsoConnector: string | null
    onDevice?: (deviceId: string) => Promise<void>
  }): Promise<OAuthResult<OAuthTokens>> {
    const rt = this.codec.mint()
    const now = new Date(this.now())
    const { grant, device, created } = await this.oauth.createDeviceGrant({
      userId: input.userId,
      orgId: OrgId(input.orgId),
      clientId: input.clientId,
      scopes: input.scopes,
      resource: input.resource,
      rtHash: rt.hash,
      rtExpiresAt: new Date(this.now() + REFRESH_TTL_MS),
      device: input.device,
      method: input.method,
      canSwitch: input.canSwitch,
      signInSubject: input.signInSubject,
      signInSsoConnector: input.signInSsoConnector,
      now
    })
    const access = await this.apiKeys.mintOauthAccess({
      userId: input.userId,
      orgId: input.orgId,
      scopes: input.scopes,
      oauthGrantId: grant.id,
      ttlSeconds: ACCESS_TTL_SEC
    })
    await input.onDevice?.(device.id)
    // Off the request path: the phone gets its tokens whether or not the mail goes out.
    if (created && this.notifier)
      void this.notifier
        .newDevice({
          userId: input.userId,
          orgId: input.orgId,
          device: {
            name: device.name,
            platform: device.platform,
            osVersion: device.osVersion,
            appVersion: device.appVersion
          },
          method: input.method,
          canSwitch: input.canSwitch,
          at: now
        })
        .catch(() => undefined)
    await this.audit?.append({
      kind: 'device_sign_in',
      ipAddress: input.ipAddress,
      orgId: OrgId(input.orgId),
      actorUserId: input.userId,
      details: {
        deviceId: device.id,
        method: input.method,
        platform: device.platform,
        appVersion: device.appVersion,
        scopes: input.scopes
      }
    })
    return {
      ok: true,
      value: {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SEC,
        refresh_token: rt.token,
        scope: input.scopes.join(' '),
        ...(await this.orgFields(input.orgId))
      }
    }
  }

  /** Create the grant (with a fresh refresh token) + mint the first access token. */
  private async mintGrantTokens(input: {
    userId: string
    orgId: string
    clientId: string
    scopes: string[]
    resource: string | null
  }): Promise<OAuthResult<OAuthTokens>> {
    const rt = this.codec.mint()
    const grant = await this.oauth.createGrant({
      userId: input.userId,
      orgId: OrgId(input.orgId),
      clientId: input.clientId,
      scopes: input.scopes,
      resource: input.resource,
      rtHash: rt.hash,
      rtExpiresAt: new Date(this.now() + REFRESH_TTL_MS)
    })
    const access = await this.apiKeys.mintOauthAccess({
      userId: input.userId,
      orgId: input.orgId,
      scopes: input.scopes,
      oauthGrantId: grant.id,
      ttlSeconds: ACCESS_TTL_SEC
    })
    return {
      ok: true,
      value: {
        access_token: access.token,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SEC,
        refresh_token: rt.token,
        scope: input.scopes.join(' '),
        ...(await this.orgFields(input.orgId))
      }
    }
  }

  listGrants(userId: string): Promise<OAuthGrantRecord[]> {
    return this.oauth.listGrantsForUser(userId)
  }

  /** Revoke a grant the caller owns (idempotent) + cascade-revoke its access tokens.
   *  Returns false when the grant isn't the user's / doesn't exist. */
  async revokeGrant(userId: string, grantId: string): Promise<boolean> {
    const grant = await this.oauth.getGrant(grantId)
    if (!grant || grant.userId !== userId) return false
    await this.endGrant(grant, 'console')
    return true
  }

  /** Revoke a grant and its access tokens; a device grant's end is audited (mobile-devices-qr-login.md §4.4). */
  private async endGrant(grant: OAuthGrantRecord, by: DeviceSignOutBy): Promise<void> {
    const wasLive = grant.revokedAt === null
    await this.oauth.revokeGrant(grant.id, new Date(this.now()), { farewell: by !== 'app' })
    await this.apiKeys.revokeOauthGrantTokens(grant.id)
    if (wasLive && grant.deviceId)
      await this.audit?.append({
        kind: 'device_sign_out',
        orgId: OrgId(grant.orgId),
        actorUserId: grant.userId,
        details: { deviceId: grant.deviceId, by }
      })
  }

  /** RFC 7009: either refresh generation or an access token revokes the whole grant for its own client; silent on misses (§7.1). */
  async revokeToken(input: { token: string; clientId: string | undefined; tokenTypeHint?: string }): Promise<void> {
    const parsed = this.codec.parse(input.token)
    if (!parsed) return
    const hash = this.codec.hash(parsed.secret)
    let grant: OAuthGrantRecord | null = null
    if (input.tokenTypeHint !== 'access_token') grant = await this.oauth.findGrantByRefreshHash(hash)
    if (!grant) {
      const grantId = await this.oauth.grantIdForAccessHash(hash)
      grant = grantId ? await this.oauth.getGrant(grantId) : null
    }
    if (!grant && input.tokenTypeHint === 'access_token') grant = await this.oauth.findGrantByRefreshHash(hash)
    if (!grant || grant.revokedAt || grant.clientId !== input.clientId) return
    await this.endGrant(grant, 'app')
  }

  // ── QR sign-in (mobile-devices-qr-login.md §3) ─────────────────────────────

  /** The deadlines a transition holds; a link opened on the phone itself has no heartbeat rule (§3.3). */
  private linkAlive(now: number, link: Pick<DeviceLinkRecord, 'sameDevice'>): DeviceLinkGuard['alive'] {
    return {
      now: new Date(now),
      createdAfter: new Date(now - LINK_MAX_AGE_MS),
      ...(link.sameDevice ? {} : { heartbeatAfter: new Date(now - LINK_HEARTBEAT_MS) })
    }
  }

  private isAlive(link: DeviceLinkRecord, now: number): boolean {
    return (
      link.expiresAt.getTime() > now &&
      link.createdAt.getTime() > now - LINK_MAX_AGE_MS &&
      (link.sameDevice || link.heartbeatAt.getTime() > now - LINK_HEARTBEAT_MS)
    )
  }

  /** The status the dialog and the phone act on: an open link past any deadline reads as expired. */
  private effectiveStatus(link: DeviceLinkRecord, now: number): DeviceLinkStatus {
    return OPEN_LINK.includes(link.status) && !this.isAlive(link, now) ? 'expired' : link.status
  }

  private linkHash(code: string): string | null {
    return LINK_CODE_RE.test(code) ? this.codec.hash(code) : null
  }

  /** A new link for the console dialog; null when the member has too many open or made too many this hour (§4.3). */
  async createDeviceLink(input: {
    userId: string
    orgId: string
    scopes: string[]
    /** The phone-width console opens the link on the phone itself, so the dialog cannot keep a heartbeat (§3.3). */
    sameDevice?: boolean
  }): Promise<{ id: string; code: string; expiresAt: Date } | null> {
    const now = this.now()
    const counts = await this.oauth.countDeviceLinks(input.userId, new Date(now - 3_600_000), new Date(now))
    if (counts.open >= LINK_MAX_OPEN || counts.created >= LINK_MAX_PER_HOUR) return null
    const code = randomBytes(16).toString('base64url')
    const link = await this.oauth.createDeviceLink({
      codeHash: this.codec.hash(code),
      userId: input.userId,
      orgId: input.orgId,
      scopes: input.scopes,
      sameDevice: input.sameDevice ?? false,
      expiresAt: new Date(now + LINK_CLAIM_MS),
      now: new Date(now)
    })
    return { id: link.id, code, expiresAt: link.expiresAt }
  }

  /** The dialog's poll, which is also its heartbeat; null when the link is not the caller's. */
  async pollDeviceLink(userId: string, id: string): Promise<DeviceLinkView | null> {
    const now = this.now()
    let link = await this.oauth.getDeviceLink(id)
    if (!link || link.userId !== userId) return null
    if (OPEN_LINK.includes(link.status) && this.isAlive(link, now)) {
      await this.oauth.transitionDeviceLink(
        id,
        { from: OPEN_LINK, userId, alive: this.linkAlive(now, link) },
        { heartbeatAt: new Date(now) }
      )
      link = (await this.oauth.getDeviceLink(id)) ?? link
    }
    return {
      status: this.effectiveStatus(link, now),
      expiresAt: link.expiresAt,
      device: link.device,
      deviceId: link.deviceId,
      orgId: link.orgId,
      matchChoices: link.status === 'claimed' ? link.matchChoices : []
    }
  }

  /** The member picks the phone's number in the open dialog (§3.3, §4.1); a wrong pick refuses the phone. */
  async approveDeviceLink(
    userId: string,
    id: string,
    number: number,
    signIn: { signInSubject: string | null; signInSsoConnector: string | null }
  ): Promise<DeviceLinkApproval> {
    const now = this.now()
    const link = await this.oauth.getDeviceLink(id)
    if (!link || link.userId !== userId || link.status !== 'claimed') return 'conflict'
    if (link.matchNumber !== null && link.matchNumber !== number) {
      // One guess only: whoever claimed would otherwise get to try the other choices.
      const refused = await this.oauth.transitionDeviceLink(id, { from: ['claimed'], userId }, { status: 'denied' })
      return refused ? 'mismatch' : 'conflict'
    }
    const ok = await this.oauth.transitionDeviceLink(
      id,
      { from: ['claimed'], userId, alive: this.linkAlive(now, link) },
      { status: 'approved', expiresAt: new Date(now + LINK_STEP_MS), ...signIn }
    )
    return ok ? 'approved' : 'conflict'
  }

  async denyDeviceLink(userId: string, id: string): Promise<boolean> {
    const link = await this.oauth.getDeviceLink(id)
    if (!link || link.userId !== userId) return false
    await this.oauth.transitionDeviceLink(id, { from: ['waiting', 'claimed'], userId }, { status: 'denied' })
    return true
  }

  /** Closing the dialog ends the link (idempotent); false when it is not the caller's. */
  async cancelDeviceLink(userId: string, id: string): Promise<boolean> {
    const link = await this.oauth.getDeviceLink(id)
    if (!link || link.userId !== userId) return false
    await this.oauth.transitionDeviceLink(id, { from: OPEN_LINK, userId }, { status: 'cancelled' })
    return true
  }

  /** The phone claims a scanned code with its PKCE challenge and device (§3.4). */
  async claimDeviceLink(input: {
    code: string
    clientId: string
    codeChallenge: string
    device: DeviceInfoInput
  }): Promise<OAuthResult<{ interval: number; expires_in: number; match_number: number }>> {
    const hash = this.linkHash(input.code)
    const link = hash ? await this.oauth.getDeviceLinkByCode(hash) : null
    if (!link) return fail('invalid_grant', 'unknown code')
    if (!(await this.getActiveClient(input.clientId))) return fail('invalid_client', 'unknown or expired client')
    const now = this.now()
    if (link.status !== 'waiting') {
      return this.effectiveStatus(link, now) === 'expired' || link.status === 'cancelled'
        ? fail('expired_token', 'the code expired or its dialog was closed')
        : fail('invalid_grant', 'the code was already used')
    }
    const expiresAt = new Date(now + LINK_STEP_MS)
    const match = matchingNumbers()
    const claimed = await this.oauth.transitionDeviceLink(
      link.id,
      { from: ['waiting'], alive: this.linkAlive(now, link) },
      {
        status: 'claimed',
        expiresAt,
        clientId: input.clientId,
        codeChallenge: input.codeChallenge,
        device: input.device,
        matchNumber: match.number,
        matchChoices: match.choices
      }
    )
    if (claimed)
      return {
        ok: true,
        value: { interval: LINK_POLL_SEC, expires_in: LINK_STEP_MS / 1000, match_number: match.number }
      }
    const again = await this.oauth.getDeviceLink(link.id)
    return again && again.status !== 'waiting'
      ? fail('invalid_grant', 'the code was already used')
      : fail('expired_token', 'the code expired or its dialog was closed')
  }

  /** The phone's token poll for a claimed link (§3.3, RFC 8628 §3.5 errors). */
  async redeemDeviceLink(input: {
    ipAddress?: string
    code: string
    clientId: string
    codeVerifier: string
  }): Promise<OAuthResult<OAuthTokens>> {
    const hash = this.linkHash(input.code)
    const link = hash ? await this.oauth.getDeviceLinkByCode(hash) : null
    if (!link || !link.codeChallenge || link.clientId !== input.clientId || !link.device)
      return fail('invalid_grant', 'unknown code')
    if (s256(input.codeVerifier) !== link.codeChallenge) return fail('invalid_grant', 'PKCE verification failed')
    const now = this.now()
    const status = this.effectiveStatus(link, now)
    if (status === 'redeemed') return fail('invalid_grant', 'the code was already used')
    if (status === 'denied') return fail('access_denied', 'sign-in was cancelled on the console')
    if (status !== 'claimed' && status !== 'approved')
      return fail('expired_token', 'the code expired or its dialog was closed')
    // Polling faster than the interval earns slow_down and a longer interval, judged from the row so it holds across replicas.
    if (link.lastPolledAt && now - link.lastPolledAt.getTime() < link.pollInterval * 1000 - 500) {
      await this.oauth.transitionDeviceLink(
        link.id,
        { from: ['claimed', 'approved'] },
        { pollInterval: link.pollInterval + 2, lastPolledAt: new Date(now) }
      )
      return fail('slow_down')
    }
    await this.oauth.transitionDeviceLink(link.id, { from: ['claimed', 'approved'] }, { lastPolledAt: new Date(now) })
    if (status === 'claimed') return fail('authorization_pending')
    const won = await this.oauth.transitionDeviceLink(
      link.id,
      { from: ['approved'], alive: this.linkAlive(now, link) },
      { status: 'redeemed' }
    )
    if (!won) return fail('invalid_grant', 'the code was already used')
    if ((await this.orgs.roleOf(link.orgId, link.userId)) === null)
      return fail('invalid_grant', 'no longer a member of the organization')
    const result = await this.mintDeviceGrantTokens({
      ipAddress: input.ipAddress,
      userId: link.userId,
      orgId: link.orgId,
      clientId: input.clientId,
      scopes: link.scopes,
      resource: null,
      device: link.device,
      method: 'qr',
      canSwitch: true,
      signInSubject: link.signInSubject,
      signInSsoConnector: link.signInSsoConnector,
      // The dialog shows the new device's row once it sees the id.
      onDevice: async (deviceId) => {
        await this.oauth.transitionDeviceLink(link.id, { from: ['redeemed'] }, { deviceId })
      }
    })
    return result
  }

  // ── Organization switching (mobile-devices-qr-login.md §6) ────────────────

  /** RFC 8693 exchange of a device grant's current refresh token for its sibling in `audience`; the source is not rotated. */
  async exchangeDeviceGrant(input: {
    ipAddress?: string
    subjectToken: string
    clientId: string
    audience: string
    scope?: string
    /** The per-grant hourly budget (§4.3); false refuses. */
    admit: (grantId: string) => boolean
    /** Whether the target organization's SSO rule refuses the session that approved the source grant. */
    ssoRequired: (orgId: string, session: { subject: string; ssoConnectorId: string | null }) => Promise<boolean>
  }): Promise<OAuthResult<OAuthTokens & { issued_token_type: string }>> {
    const parsed = this.codec.parse(input.subjectToken)
    if (!parsed) return fail('invalid_grant', 'malformed subject token')
    const hash = this.codec.hash(parsed.secret)
    const grant = await this.oauth.findGrantByRefreshHash(hash)
    const now = this.now()
    // Only the current generation of a live grant the member approved as a device, presented by its own client.
    if (
      !grant ||
      grant.rtHash !== hash ||
      grant.revokedAt ||
      (grant.rtExpiresAt && grant.rtExpiresAt.getTime() <= now) ||
      !grant.canSwitch ||
      !grant.deviceId ||
      grant.clientId !== input.clientId
    )
      return fail('invalid_grant', 'the subject token cannot switch organizations')
    if (input.audience === grant.orgId) return fail('invalid_target', 'already signed in to that organization')
    if ((await this.orgs.roleOf(grant.orgId, grant.userId)) === null)
      return fail('invalid_grant', 'no longer a member of the organization')
    if ((await this.orgs.roleOf(input.audience, grant.userId)) === null)
      return fail('invalid_target', 'not a member of that organization')
    let scopes = grant.scopes
    if (input.scope !== undefined) {
      const asked = input.scope.split(/\s+/).filter(Boolean)
      // Scope never widens: a view-only device stays view-only in every organization it switches into.
      if (asked.length === 0 || !asked.every((s) => grant.scopes.includes(s)))
        return fail('invalid_scope', 'scope exceeds the subject grant')
      scopes = MCP_SCOPES.filter((s) => asked.includes(s))
    }
    if (
      await input.ssoRequired(input.audience, {
        subject: grant.signInSubject ?? '',
        ssoConnectorId: grant.signInSsoConnector
      })
    )
      return {
        ok: false,
        failure: { error: 'invalid_target', error_description: 'organization requires single sign-on' }
      }
    if (!input.admit(grant.id)) return fail('invalid_request', 'too many organization switches; try again later')
    const device = await this.oauth.getDevice(grant.deviceId)
    if (!device) return fail('invalid_grant', 'the device is gone')
    const result = await this.mintDeviceGrantTokens({
      ipAddress: input.ipAddress,
      userId: grant.userId,
      orgId: input.audience,
      clientId: grant.clientId,
      scopes,
      resource: null,
      device: {
        installationId: device.installationId,
        name: device.name,
        platform: device.platform,
        model: device.model,
        osVersion: device.osVersion,
        appId: device.appId,
        appVersion: device.appVersion
      },
      method: 'switch',
      canSwitch: true,
      signInSubject: grant.signInSubject,
      signInSsoConnector: grant.signInSsoConnector
    })
    return result.ok ? { ok: true, value: { ...result.value, issued_token_type: ACCESS_TOKEN_TYPE } } : result
  }

  // ── Devices (mobile-devices-qr-login.md §5.4) ──────────────────────────────

  listDevices(userId: string): Promise<AppDeviceListing[]> {
    return this.oauth.listDevicesForUser(userId, new Date(this.now()))
  }

  /** The caller's device, or null when it is not theirs or no longer listed. */
  async ownedDevice(userId: string, deviceId: string): Promise<AppDeviceListing | null> {
    const devices = await this.listDevices(userId)
    return devices.find((d) => d.id === deviceId) ?? null
  }

  async renameDevice(userId: string, deviceId: string, name: string): Promise<AppDeviceListing | null> {
    if (!(await this.ownedDevice(userId, deviceId))) return null
    await this.oauth.updateDevice(deviceId, { name })
    return this.ownedDevice(userId, deviceId)
  }

  /** Sign a device out of one organization, or of all of them; false when there was nothing of the caller's to end. */
  async signOutDevice(input: {
    userId: string
    deviceId: string
    orgId?: string
    by: DeviceSignOutBy
  }): Promise<boolean> {
    const device = await this.oauth.getDevice(input.deviceId)
    if (!device || device.userId !== input.userId) return false
    const grants = (await this.oauth.liveDeviceGrants(input.deviceId, new Date(this.now()))).filter(
      (g) => input.orgId === undefined || g.orgId === input.orgId
    )
    if (grants.length === 0) return false
    for (const grant of grants) await this.endGrant(grant, input.by)
    return true
  }

  /** The device the calling OAuth access token belongs to, through `apiKeyId → grant → deviceId` (§5.4). */
  async currentDevice(apiKeyId: string): Promise<{ device: AppDeviceRecord; grant: OAuthGrantRecord } | null> {
    const grantId = await this.oauth.grantIdForApiKey(apiKeyId)
    const grant = grantId ? await this.oauth.getGrant(grantId) : null
    if (!grant || grant.revokedAt || !grant.deviceId) return null
    const device = await this.oauth.getDevice(grant.deviceId)
    return device ? { device, grant } : null
  }

  async touchCurrentDevice(
    apiKeyId: string,
    patch: { name?: string; appVersion?: string; osVersion?: string }
  ): Promise<AppDeviceRecord | null> {
    const current = await this.currentDevice(apiKeyId)
    if (!current) return null
    return this.oauth.updateDevice(current.device.id, { ...patch, seenAt: new Date(this.now()) })
  }
}
