/**
 * `http/oauth/routes.ts` — the embedded OAuth AS's protocol endpoints (agent-assistant.md
 * §7.2), served at the ROOT (outside `/api/v1`, unauthenticated — these ARE the auth
 * bootstrap). Plain Fastify (inject-testable); the OAuth logic lives in `OAuthService`.
 *   - `POST /oauth/register`  — RFC 7591 dynamic client registration (public clients).
 *   - `GET  /oauth/authorize` — validates the request, then 302s to the web console's
 *     consent page (where the human logs in — the CP holds no browser session).
 *   - `POST /oauth/token`     — authorization_code + refresh_token grants (PKCE-verified).
 *
 * The consent page (web console) calls back into `/api/v1/oauth/consent` (consent.ts) to
 * mint the code.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { HttpDeps } from '../deps.js'
import { publicBaseUrl } from './base.js'
import { McpRateLimiter } from '../mcp/rate-limit.js'
import { clientSource } from '../../email-sign-in/service.js'
import {
  AHP_SCOPE,
  DEVICE_LINK_GRANT_TYPE,
  REFRESH_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT_TYPE,
  ahpResourceAgent,
  normalizeScopes,
  parseDeviceInfo,
  redirectUriMatches
} from '../../registry/oauthService.js'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

/** Build `redirect_uri?...params` for the browser to bounce back to the client. */
function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v)
  return u.toString()
}

/** Where the browser consent page lives: the web console origin (PUBLIC_WEB_URL), or the
 *  CP origin as a single-origin fallback. */
export function consentOrigin(req: FastifyRequest, deps: Pick<HttpDeps, 'config'>): string {
  return (deps.config.PUBLIC_WEB_URL ?? publicBaseUrl(req, deps.config)).replace(/\/+$/, '')
}

/** The client as the outermost of `hops` trusted proxies saw it: that entry of `x-forwarded-for` from the right, which a client cannot forge; the socket's address with no trusted proxy, or a chain shorter than that. */
export function clientAddress(req: Pick<FastifyRequest, 'headers' | 'ip'>, hops: number): string {
  const fwd = req.headers['x-forwarded-for']
  const entries = (Array.isArray(fwd) ? fwd.join(',') : (fwd ?? ''))
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return (hops > 0 && entries[entries.length - hops]) || req.ip
}

export function oauthRoutes(deps: HttpDeps) {
  return async function oauthRoutesPlugin(app: FastifyInstance): Promise<void> {
    // Claims are unauthenticated, so each replica admits 20 per minute per client address (mobile-devices-qr-login.md §4.3).
    const claimLimiter = new McpRateLimiter(deps.clock, { total: 20, write: 20, windowMs: 60_000 })
    // Organization switches: 20 per source grant per hour on each replica (§4.3).
    const exchangeLimiter = new McpRateLimiter(deps.clock, { total: 20, write: 20, windowMs: 3_600_000 })
    // /token is form-urlencoded (OAuth 2.1); the global JSON parser would 415 it.
    // Scoped to this plugin so it doesn't affect the rest of the API.
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body as string)))
      } catch (err) {
        done(err as Error)
      }
    })

    // ── RFC 7591 Dynamic Client Registration ──────────────────────────────────
    app.post('/oauth/register', { schema: { hide: true } }, async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      const result = await deps.oauth.registerClient({
        ...(str(body.client_name) ? { clientName: str(body.client_name)! } : {}),
        redirectUris: body.redirect_uris,
        ...(body.grant_types !== undefined ? { grantTypes: body.grant_types } : {})
      })
      if (!result.ok) {
        req.log.warn({ failure: result.failure, clientName: str(body.client_name) }, 'oauth: register rejected')
        return reply.code(400).send(result.failure)
      }
      const c = result.value
      return reply.code(201).send({
        client_id: c.clientId,
        ...(c.clientName ? { client_name: c.clientName } : {}),
        redirect_uris: c.redirectUris,
        grant_types: c.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        client_id_issued_at: Math.floor(c.createdAt.getTime() / 1000)
      })
    })

    // ── Authorization endpoint → 302 to the console consent page ──────────────
    app.get('/oauth/authorize', { schema: { hide: true } }, async (req, reply) => {
      const q = req.query as Record<string, unknown>
      const clientId = str(q.client_id)
      const redirectUri = str(q.redirect_uri)
      const responseType = str(q.response_type)
      const codeChallenge = str(q.code_challenge)
      const codeChallengeMethod = str(q.code_challenge_method)

      // Without a validated client + redirect_uri we must NOT redirect (open-redirect /
      // credential-phishing guard) — surface a plain 400 instead.
      if (!clientId || !redirectUri) {
        req.log.warn({ clientId }, 'oauth: authorize rejected — client_id/redirect_uri missing')
        return reply
          .code(400)
          .send({ error: 'invalid_request', error_description: 'client_id and redirect_uri required' })
      }
      const client = await deps.oauth.getActiveClient(clientId)
      if (!client) {
        req.log.warn({ clientId }, 'oauth: authorize rejected — unknown or expired client')
        return reply.code(400).send({ error: 'invalid_client', error_description: 'unknown or expired client' })
      }
      if (!redirectUriMatches(client.redirectUris, redirectUri)) {
        req.log.warn({ clientId, redirectUri }, 'oauth: authorize rejected — redirect_uri not registered')
        return reply.code(400).send({ error: 'invalid_request', error_description: 'redirect_uri not registered' })
      }

      // From here the redirect_uri is trusted, so protocol errors bounce back to it.
      const state = str(q.state)
      if (responseType !== 'code') {
        req.log.warn({ clientId, responseType }, 'oauth: authorize bounced — unsupported response_type')
        return reply.redirect(redirectWith(redirectUri, { error: 'unsupported_response_type', state }))
      }
      if (!codeChallenge || codeChallengeMethod !== 'S256') {
        req.log.warn({ clientId, codeChallengeMethod }, 'oauth: authorize bounced — PKCE S256 required')
        return reply.redirect(
          redirectWith(redirectUri, { error: 'invalid_request', error_description: 'PKCE S256 required', state })
        )
      }

      const scopes = normalizeScopes(str(q.scope))
      if (!scopes) {
        req.log.warn({ clientId }, 'oauth: authorize bounced — AHP and MCP scopes mixed')
        return reply.redirect(redirectWith(redirectUri, { error: 'invalid_scope', state }))
      }
      if (scopes.includes(AHP_SCOPE) && !ahpResourceAgent(str(q.resource), deps.config.PUBLIC_RELAY_URL)) {
        req.log.warn({ clientId }, 'oauth: authorize bounced — AHP scope without an agent endpoint resource')
        return reply.redirect(redirectWith(redirectUri, { error: 'invalid_target', state }))
      }

      // Hand the (browser-carried) request to the console consent page. No server-side
      // pending-request row: the params ride the browser and are re-validated at consent.
      const consent = new URL('/oauth/consent', consentOrigin(req, deps))
      consent.searchParams.set('client_id', clientId)
      consent.searchParams.set('redirect_uri', redirectUri)
      consent.searchParams.set('code_challenge', codeChallenge)
      consent.searchParams.set('code_challenge_method', codeChallengeMethod)
      if (str(q.scope)) consent.searchParams.set('scope', str(q.scope)!)
      if (state) consent.searchParams.set('state', state)
      if (str(q.resource)) consent.searchParams.set('resource', str(q.resource)!)
      // The app asks for a device sign-in; the consent page then shows the switching notice (mobile-devices-qr-login.md §5.3).
      if (str(q.agentconnect_device) === '1' && !scopes.includes(AHP_SCOPE))
        consent.searchParams.set('agentconnect_device', '1')
      return reply.redirect(consent.toString())
    })

    // ── Token endpoint ────────────────────────────────────────────────────────
    app.post('/oauth/token', { schema: { hide: true } }, async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>
      void reply.header('cache-control', 'no-store')
      const grantType = str(b.grant_type)

      if (grantType === 'authorization_code') {
        const code = str(b.code)
        const redirectUri = str(b.redirect_uri)
        const clientId = str(b.client_id)
        const codeVerifier = str(b.code_verifier)
        if (!code || !redirectUri || !clientId || !codeVerifier) {
          req.log.warn(
            { clientId, has: { code: !!code, redirectUri: !!redirectUri, codeVerifier: !!codeVerifier } },
            'oauth: token rejected — missing code exchange parameter'
          )
          return reply
            .code(400)
            .send({ error: 'invalid_request', error_description: 'missing code exchange parameter' })
        }
        const device = parseDeviceInfo(b)
        const result = await deps.oauth.exchangeCode({
          code,
          clientId,
          redirectUri,
          codeVerifier,
          ...(device ? { device } : {})
        })
        if (!result.ok) {
          req.log.warn({ clientId, redirectUri, failure: result.failure }, 'oauth: code exchange rejected')
          return reply.code(400).send(result.failure)
        }
        return reply.send(result.value)
      }

      if (grantType === DEVICE_LINK_GRANT_TYPE) {
        const code = str(b.code)
        const clientId = str(b.client_id)
        const codeVerifier = str(b.code_verifier)
        if (!code || !clientId || !codeVerifier)
          return reply
            .code(400)
            .send({ error: 'invalid_request', error_description: 'code, client_id and code_verifier required' })
        const result = await deps.oauth.redeemDeviceLink({ code, clientId, codeVerifier })
        if (!result.ok) {
          // Pending and slow_down are the normal poll; the code itself is never logged.
          if (result.failure.error !== 'authorization_pending' && result.failure.error !== 'slow_down')
            req.log.info({ clientId, failure: result.failure }, 'oauth: device-link redemption refused')
          return reply.code(400).send(result.failure)
        }
        return reply.send(result.value)
      }

      if (grantType === TOKEN_EXCHANGE_GRANT_TYPE) {
        const subjectToken = str(b.subject_token)
        const clientId = str(b.client_id)
        const audience = str(b.audience)
        if (!subjectToken || !clientId || !audience || str(b.subject_token_type) !== REFRESH_TOKEN_TYPE)
          return reply.code(400).send({
            error: 'invalid_request',
            error_description: 'subject_token (a refresh token), client_id and audience required'
          })
        const rule = deps.orgSsoSession
        const result = await deps.oauth.exchangeDeviceGrant({
          subjectToken,
          clientId,
          audience,
          ...(typeof b.scope === 'string' ? { scope: b.scope } : {}),
          admit: (grantId) => exchangeLimiter.check(grantId, true) === null,
          ssoRequired: async (orgId, session) => (rule ? (await rule.requirement(orgId, session)) !== null : false)
        })
        if (!result.ok) {
          req.log.info({ clientId, failure: result.failure }, 'oauth: organization switch refused')
          return reply.code(400).send(result.failure)
        }
        return reply.send(result.value)
      }

      if (grantType === 'refresh_token') {
        const refreshToken = str(b.refresh_token)
        if (!refreshToken) {
          req.log.warn('oauth: token rejected — refresh_token required')
          return reply.code(400).send({ error: 'invalid_request', error_description: 'refresh_token required' })
        }
        const result = await deps.oauth.refresh({ refreshToken })
        if (!result.ok) {
          req.log.warn({ failure: result.failure }, 'oauth: refresh rejected')
          return reply.code(400).send(result.failure)
        }
        return reply.send(result.value)
      }

      req.log.warn({ grantType }, 'oauth: token rejected — unsupported grant_type')
      return reply.code(400).send({ error: 'unsupported_grant_type' })
    })

    // ── QR sign-in claim (mobile-devices-qr-login.md §3.4): the phone binds the scanned code to its PKCE challenge ──
    app.post('/oauth/device-link', { schema: { hide: true } }, async (req, reply) => {
      void reply.header('cache-control', 'no-store')
      const retryAfter = claimLimiter.check(clientSource(clientAddress(req, deps.config.TRUSTED_PROXY_HOPS ?? 0)), true)
      if (retryAfter !== null) {
        void reply.header('retry-after', String(retryAfter))
        return reply.code(429).send({ error: 'slow_down', error_description: 'too many sign-in attempts' })
      }
      const b = (req.body ?? {}) as Record<string, unknown>
      const code = str(b.code)
      const clientId = str(b.client_id)
      const codeChallenge = str(b.code_challenge)
      const device = parseDeviceInfo(b)
      if (!code || !clientId || !codeChallenge || str(b.code_challenge_method) !== 'S256' || !device)
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'code, client_id, an S256 code_challenge and the device fields are required'
        })
      const result = await deps.oauth.claimDeviceLink({ code, clientId, codeChallenge, device })
      if (!result.ok) {
        req.log.info({ clientId, failure: result.failure }, 'oauth: device-link claim refused')
        return reply.code(result.failure.error === 'invalid_client' ? 401 : 400).send(result.failure)
      }
      return reply.send({ ...result.value, console_origin: consentOrigin(req, deps) })
    })

    // ── RFC 7009 revocation (mobile-devices-qr-login.md §7.1): always 200, whatever matched ──
    app.post('/oauth/revoke', { schema: { hide: true } }, async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>
      void reply.header('cache-control', 'no-store')
      const token = str(b.token)
      if (!token) return reply.code(400).send({ error: 'invalid_request', error_description: 'token required' })
      await deps.oauth.revokeToken({
        token,
        clientId: str(b.client_id),
        ...(str(b.token_type_hint) ? { tokenTypeHint: str(b.token_type_hint)! } : {})
      })
      return reply.code(200).send({})
    })
  }
}
