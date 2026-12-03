/**
 * `http/oauth/consent.ts` — the consent-page BACKEND (agent-assistant.md §7.3),
 * mounted under `/api/v1` with interactive human authentication (Logto / devAuth;
 * API keys and OAuth access tokens are rejected). The web console's consent page
 * (which is where the human actually logs in — the CP holds no browser session)
 * calls these:
 *
 *   - `GET  /oauth/consent/context` — the client name, the requested scopes, and the
 *     caller's orgs (the org picker), so the page can render the approval screen.
 *   - `POST /oauth/consent`         — on approve, re-validate everything server-side
 *     (client, redirect_uri, PKCE method, org membership) and mint the one-time code,
 *     returning the redirect URL that bounces the browser back to the MCP client.
 *
 * Plus the Profile "Connected AI tools" surface:
 *   - `GET    /oauth/grants`        — the caller's active grants.
 *   - `DELETE /oauth/grants/:id`    — disconnect (revokes the grant + its access tokens).
 */
import type { FastifyInstance } from 'fastify'
import type { HttpDeps } from '../deps.js'
import { refuseWithoutOrgSso } from '../org-scope.js'
import {
  AHP_SCOPE,
  MCP_SCOPES,
  ahpResourceAgent,
  normalizeScopes,
  redirectUriMatches
} from '../../registry/oauthService.js'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

export function oauthConsentRoutes(deps: HttpDeps) {
  return async function oauthConsentPlugin(app: FastifyInstance): Promise<void> {
    app.addHook('preHandler', app.humanAuth)
    // Derived credentials may exercise their existing authority, but must not mint, enumerate, or revoke OAuth grants.
    const interactive = { config: { interactiveOnly: true } }

    // Approval-screen data: who's asking, for what, and which org to bind.
    app.get('/oauth/consent/context', interactive, async (req, reply) => {
      const q = req.query as Record<string, unknown>
      const clientId = str(q.client_id)
      if (!clientId)
        return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'client_id required' })
      const client = await deps.oauth.getActiveClient(clientId)
      if (!client)
        return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'unknown or expired client' })
      // The page shows this redirect_uri's host as the code's destination, so refuse one the client never registered.
      const redirectUri = str(q.redirect_uri)
      if (redirectUri && !redirectUriMatches(client.redirectUris, redirectUri))
        return reply
          .code(400)
          .send({ error: 'Bad Request', statusCode: 400, message: 'invalid client or redirect_uri' })
      const scopes = normalizeScopes(str(q.scope))
      if (!scopes) return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid scope' })
      const orgs = await deps.repos.org.listForUser(req.principal!.userId)
      return {
        clientId: client.clientId,
        clientName: client.clientName,
        // A device sign-in can later switch organizations without asking, so the page says so (mobile-devices-qr-login.md §5.3).
        device: str(q.agentconnect_device) === '1' && !scopes.includes(AHP_SCOPE),
        scopes,
        organizations: orgs.map((o) => ({ id: o.id, slug: o.slug, name: o.name, role: o.role }))
      }
    })

    // Approve/deny. On approve, mint a single-use code bound to the consenting user+org.
    app.post('/oauth/consent', interactive, async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>
      const clientId = str(b.clientId)
      const redirectUri = str(b.redirectUri)
      const codeChallenge = str(b.codeChallenge)
      const codeChallengeMethod = str(b.codeChallengeMethod)
      const state = str(b.state)
      if (!clientId || !redirectUri) {
        return reply
          .code(400)
          .send({ error: 'Bad Request', statusCode: 400, message: 'clientId and redirectUri required' })
      }
      // Re-validate the client + redirect_uri server-side — the browser-carried params
      // are not trusted (an open redirect / phishing guard).
      const client = await deps.oauth.getActiveClient(clientId)
      if (!client || !redirectUriMatches(client.redirectUris, redirectUri)) {
        req.log.warn({ clientId, redirectUri, knownClient: !!client }, 'oauth: consent rejected — client/redirect')
        return reply
          .code(400)
          .send({ error: 'Bad Request', statusCode: 400, message: 'invalid client or redirect_uri' })
      }

      if (str(b.decision) === 'deny') {
        return { redirectUrl: buildRedirect(redirectUri, { error: 'access_denied', state }) }
      }
      if (codeChallengeMethod !== 'S256' || !codeChallenge) {
        return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'PKCE S256 required' })
      }

      const orgId = str(b.orgId)
      if (!orgId) return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'orgId required' })
      // The consenting user must actually belong to the org they bind the grant to.
      const role = await deps.repos.org.roleOf(orgId, req.principal!.userId)
      if (!role) {
        req.log.warn({ clientId, orgId, userId: req.principal!.userId }, 'oauth: consent rejected — not a member')
        return reply
          .code(403)
          .send({ error: 'Forbidden', statusCode: 403, message: 'not a member of that organization' })
      }
      // The grant reaches the organization later without a browser session, so it needs the session the organization requires.
      if (await refuseWithoutOrgSso(deps.orgSsoSession, req, reply, orgId)) return reply

      // Granted scopes = what the user approved, clamped to what we support.
      const requested = normalizeScopes(str(b.scope))
      if (!requested) return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid scope' })
      // An AHP grant is all-or-nothing and bound to one agent endpoint on the configured relay.
      const ahp = requested.includes(AHP_SCOPE)
      if (ahp && !ahpResourceAgent(str(b.resource), deps.config.PUBLIC_RELAY_URL))
        return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid resource' })
      const approved = Array.isArray(b.grantedScopes)
        ? b.grantedScopes.filter((s): s is string => typeof s === 'string')
        : requested
      const scopes = ahp ? [AHP_SCOPE] : MCP_SCOPES.filter((s) => requested.includes(s) && approved.includes(s))
      if (scopes.length === 0) scopes.push('mcp:read')

      const code = await deps.oauth.issueCode({
        clientId,
        redirectUri,
        userId: req.principal!.userId,
        orgId,
        scopes,
        codeChallenge,
        codeChallengeMethod,
        ...(str(b.resource) ? { resource: str(b.resource)! } : {}),
        // Only a page that showed the device notice makes a device grant; its session's sign-in bounds later switching.
        ...(b.device === true && !ahp
          ? {
              device: {
                signInSubject: req.oidcSubject ?? null,
                signInSsoConnector: req.signInSsoConnectorId ?? null
              }
            }
          : {})
      })
      return { redirectUrl: buildRedirect(redirectUri, { code, state }) }
    })

    // Profile "Connected AI tools": list the caller's active grants.
    app.get('/oauth/grants', interactive, async (req) => {
      const grants = await deps.oauth.listGrants(req.principal!.userId)
      const named = await Promise.all(
        grants.map(async (g) => {
          const client = await deps.oauth.getActiveClient(g.clientId)
          return {
            id: g.id,
            clientId: g.clientId,
            clientName: client?.clientName ?? null,
            orgId: g.orgId,
            orgName: await deps.repos.org.displayNameById(g.orgId),
            // Device grants are listed under Devices; the rest are connected apps (mobile-devices-qr-login.md §5.5).
            deviceId: g.deviceId,
            scopes: g.scopes,
            createdAt: g.createdAt.toISOString(),
            lastUsedAt: g.lastUsedAt ? g.lastUsedAt.toISOString() : null
          }
        })
      )
      return { grants: named }
    })

    // Disconnect: revoke the grant + cascade-revoke its access tokens.
    app.delete('/oauth/grants/:id', interactive, async (req, reply) => {
      const { id } = req.params as { id: string }
      const ok = await deps.oauth.revokeGrant(req.principal!.userId, id)
      if (!ok) return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'grant not found' })
      return reply.code(204).send(null)
    })
  }
}

function buildRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v)
  return u.toString()
}
