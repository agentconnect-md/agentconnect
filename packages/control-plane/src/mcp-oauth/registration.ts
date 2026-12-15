/** An MCP provider's OAuth client, in the spec's order: pre-registration, metadata document, then DCR. */
import type { AuthServerMetadata, Dial } from './discovery.js'
import type { GuardedFailure } from '../net/guarded-fetch.js'

/** How a client identity was obtained. Recorded so the console can explain what to fix. */
export type ClientSource = 'preregistered' | 'metadata_document' | 'dynamic'

/** Display name on consent screens, for both the metadata document and a registration. */
export const CLIENT_NAME = 'AgentConnect'

export interface OauthClient {
  clientId: string
  /** Present only when the authorization server issued one. Sealed by the caller. */
  clientSecret?: string
  source: ClientSource
}

export type RegistrationFailure =
  /** No operator-supplied client_id and the AS offers no registration endpoint. */
  | 'no_client_registration'
  /** The registration endpoint answered, but refused or returned something unusable. */
  | 'registration_rejected'
  /** The registration endpoint could not be reached. */
  | 'registration_unreachable'

export type RegistrationResult = { ok: true; value: OauthClient } | { ok: false; failure: RegistrationFailure }

export interface RegistrationRequest {
  metadata: AuthServerMetadata
  /** The exact callback this deployment serves. Registered once and never changed after. */
  redirectUri: string
  /** Operator-supplied credentials, when they chose pre-registration. */
  preregistered?: { clientId: string; clientSecret?: string }
  /** Shown on the authorization server's consent screen. */
  clientName?: string
  /** This deployment's {@link clientMetadataDocumentUrl}, only once {@link documentFetchable} passed. */
  metadataDocumentUrl?: string
}

/** Where a deployment serves its client metadata document, relative to the public CP origin. */
export const MCP_OAUTH_CLIENT_METADATA_PATH = '/v1/mcp-providers/oauth/client-metadata.json'

/** The client_id URL for this deployment; the spec requires https, so an http origin falls back to DCR. */
export function clientMetadataDocumentUrl(publicCpUrl: string | undefined): string | undefined {
  const base = publicCpUrl?.replace(/\/+$/, '')
  if (base === undefined || !base.startsWith('https://')) return undefined
  return `${base}${MCP_OAUTH_CLIENT_METADATA_PATH}`
}

/** The fields an authorization server reads from the document; the registration fields match what DCR sends. */
export interface ClientMetadataDocument {
  client_id: string
  client_name: string
  client_uri: string
  redirect_uris: string[]
  grant_types: string[]
  response_types: string[]
  application_type: 'web'
  token_endpoint_auth_method: 'none'
}

/** The document served at `clientId`; `client_uri` shares its origin so domain checks pass. */
export function clientMetadataDocument(clientId: string, redirectUri: string): ClientMetadataDocument {
  return {
    client_id: clientId,
    client_name: CLIENT_NAME,
    client_uri: new URL(clientId).origin,
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    application_type: 'web',
    token_endpoint_auth_method: 'none'
  }
}

/** Whether `url` serves a document naming itself to `publicDial`, which dials as an outside authorization server would. */
export async function documentFetchable(publicDial: Dial, url: string): Promise<boolean> {
  const res = await publicDial(url, { headers: { accept: 'application/json' } })
  if (!res.ok || res.response.status !== 200) return false
  const doc = res.response.json
  return typeof doc === 'object' && doc !== null && (doc as { client_id?: unknown }).client_id === url
}

/**
 * True when credentials held for `storedIssuer` must not be used against `discoveredIssuer`.
 * A client_id is unique to its issuer (RFC 6749 §2.2), so a changed authorization server is
 * a re-registration, not a retry.
 */
export function clientBindingStale(storedIssuer: string | undefined, discoveredIssuer: string): boolean {
  return storedIssuer !== undefined && storedIssuer !== discoveredIssuer
}

const unreachable = new Set<GuardedFailure>(['unreachable', 'address_blocked', 'url_rejected'])

/**
 * Register this deployment as a public client. `application_type: 'web'` is explicit
 * because omitting it defaults to `web` under OIDC anyway while non-OIDC servers ignore
 * it — and the CP genuinely is a web application with one fixed https callback, not a
 * native client with loopback redirects. `refresh_token` is requested because a provider
 * without one dies at first expiry with nothing to repair it.
 */
async function registerDynamically(dial: Dial, req: RegistrationRequest): Promise<RegistrationResult> {
  const endpoint = req.metadata.registrationEndpoint
  if (endpoint === undefined) return { ok: false, failure: 'no_client_registration' }
  const result = await dial(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: req.clientName ?? CLIENT_NAME,
      redirect_uris: [req.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'web',
      token_endpoint_auth_method: 'none'
    })
  })
  if (!result.ok) {
    return {
      ok: false,
      failure: unreachable.has(result.failure) ? 'registration_unreachable' : 'registration_rejected'
    }
  }
  const { status, json } = result.response
  if (status !== 200 && status !== 201) return { ok: false, failure: 'registration_rejected' }
  if (typeof json !== 'object' || json === null) return { ok: false, failure: 'registration_rejected' }
  const doc = json as Record<string, unknown>
  const clientId = typeof doc.client_id === 'string' && doc.client_id.length > 0 ? doc.client_id : undefined
  if (clientId === undefined) return { ok: false, failure: 'registration_rejected' }
  // SECURITY: a client_secret is returned to the caller for sealing and never logged.
  const secret = typeof doc.client_secret === 'string' && doc.client_secret.length > 0 ? doc.client_secret : undefined
  return { ok: true, value: { clientId, ...(secret ? { clientSecret: secret } : {}), source: 'dynamic' } }
}

/** Resolve a client identity by the spec's priority order. */
export function obtainClient(dial: Dial, req: RegistrationRequest): Promise<RegistrationResult> {
  const manual = req.preregistered
  if (manual !== undefined && manual.clientId.length > 0) {
    return Promise.resolve({
      ok: true,
      value: {
        clientId: manual.clientId,
        ...(manual.clientSecret ? { clientSecret: manual.clientSecret } : {}),
        source: 'preregistered'
      }
    })
  }
  if (req.metadata.clientIdMetadataDocumentSupported && req.metadataDocumentUrl !== undefined) {
    return Promise.resolve({ ok: true, value: { clientId: req.metadataDocumentUrl, source: 'metadata_document' } })
  }
  return registerDynamically(dial, req)
}
