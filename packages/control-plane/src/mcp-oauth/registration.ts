/**
 * Obtaining an OAuth client identity for one MCP provider
 * (https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration).
 *
 * The spec lists three mechanisms and a priority order, and this follows it:
 *
 *  - PRE-REGISTRATION wins whenever the operator supplied a `client_id`. Someone who
 *    registered an app themselves means it, and it is the only mechanism every
 *    authorization server supports.
 *  - CLIENT ID METADATA DOCUMENTS (draft-ietf-oauth-client-id-metadata-document) come next,
 *    when the AS advertises `client_id_metadata_document_supported` and this deployment has
 *    an https public origin to host the document on. The client_id IS the document's URL,
 *    so nothing is registered and nothing is stored but the URL. An authorization server
 *    can tie the client's name to the domain that serves it, which an anonymous
 *    registration cannot offer: consent screens show such a client as identified rather
 *    than self-reported.
 *  - DYNAMIC CLIENT REGISTRATION (RFC 7591) is the fallback when the AS advertises a
 *    `registration_endpoint`. The spec keeps it for backwards compatibility.
 *
 * AUTHORIZATION SERVER BINDING: a client_id is only meaningful to the authorization server
 * that issued it. When a provider's protected-resource metadata later names a different
 * issuer, the stored credentials MUST NOT be reused — `clientBindingStale` is that check,
 * and its answer is "re-register", never "try it and see".
 *
 * SECURITY: a registration response may carry a `client_secret`. It is returned to the
 * caller for sealing and is never logged.
 */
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
  /**
   * The URL this deployment serves its client metadata document at
   * ({@link clientMetadataDocumentUrl}). Absent when the deployment cannot host one.
   */
  metadataDocumentUrl?: string
}

/** Where a deployment serves its client metadata document, relative to the public CP origin. */
export const MCP_OAUTH_CLIENT_METADATA_PATH = '/v1/mcp-providers/oauth/client-metadata.json'

/**
 * The client_id URL for this deployment, or undefined when it cannot be one. The spec
 * requires an https URL with a path; an http origin (local development) falls back to DCR.
 */
export function clientMetadataDocumentUrl(publicCpUrl: string | undefined): string | undefined {
  const base = publicCpUrl?.replace(/\/+$/, '')
  if (base === undefined || !base.startsWith('https://')) return undefined
  return `${base}${MCP_OAUTH_CLIENT_METADATA_PATH}`
}

/**
 * The document served at {@link clientMetadataDocumentUrl}. `client_id` must equal the URL
 * the authorization server fetched it from, byte for byte. `client_uri` is the same origin,
 * so a server that compares the client's home page with the document's domain finds them
 * equal. The registration fields match what DCR sends, so either path yields the same client.
 */
export function clientMetadataDocument(publicCpUrl: string, redirectUri: string): Record<string, unknown> | undefined {
  const clientId = clientMetadataDocumentUrl(publicCpUrl)
  if (clientId === undefined) return undefined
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
