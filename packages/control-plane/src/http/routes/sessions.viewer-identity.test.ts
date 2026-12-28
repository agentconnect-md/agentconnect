/**
 * Session routes × viewer identity — the wiring, not the policy: an OIDC
 * caller's linked Slack identity must reach BOTH visibility seams
 * (session-visibility.md §5) — the repo list projection's `viewer.identitySet`
 * and the in-app `canViewSession` point read — so a private Slack DM session
 * (`ownerIdentity: slack:T…:U…`) lights up for the console user behind it.
 * The policy truth table lives in authorization/policy.test.ts; this suite pins
 * the request-time plugin wiring.
 */
import Fastify, { type FastifyInstance } from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { classifySession } from '../../domain/session-visibility.js'
import { canViewSession } from '../../authorization/policy.js'
import { encodeConversationKey } from '../conversation-key.js'
import { systemClock } from '../../domain/clock.js'
import type { HttpDeps } from '../deps.js'
import { GoogleChatSessionAccessService } from '../googlechat-session-access.js'
import type { SessionAccessPlugin, SessionAccessViewer } from '../session-access-plugin.js'
import { installZod } from '../plugins/zod.js'
import { sessionRoutes } from './sessions.js'

const ORG_ID = 'org-1'
const SLACK_OWNER = 'slack:T024BE7LD:U0123ABCD'

const agent = {
  id: 'agent-1',
  name: 'hidden-agent',
  orgId: ORG_ID,
  visibility: 'restricted',
  sharedWith: []
}

function slackDmSession() {
  const at = new Date('2026-07-31T00:00:00Z')
  return {
    id: 'sess-1',
    parentSessionId: null,
    agentId: 'agent-1',
    launchId: null,
    platform: 'slack',
    channel: 'D0AAA0AAA',
    thread: '1722384000.000100',
    phase: 'start',
    link: null,
    summary: null,
    title: 'a DM session',
    status: null,
    lastActivityAt: at,
    triggeredBy: 'U0123ABCD',
    channelName: null,
    triggeredByName: null,
    threadUrl: null,
    runtime: null,
    model: null,
    effort: null,
    fastMode: null,
    permissionMode: null,
    outputMode: null,
    daemonId: null,
    workspaceIsolation: null,
    activityState: 'idle',
    orgId: ORG_ID,
    visibility: 'private',
    ownerIdentity: SLACK_OWNER,
    sharedWith: [],
    visibilitySource: 'default',
    visibilityRev: 0,
    visibilityAckedRev: 0,
    externalProvider: null,
    externalScopeId: null,
    externalResolution: null,
    classifiedPolicyRev: null,
    startedAt: at,
    endedAt: null
  }
}

function fakeDeps(overrides: {
  slackIdentityFor?: () => Promise<{ teamId: string; userId: string } | null>
  session?: ReturnType<typeof slackDmSession>
  plugins?: SessionAccessPlugin[]
  /** The caller's stored sign-in subject, for a delegated call that carries none itself. */
  oidcSubjectOf?: string
  syntheticChild?: Omit<ReturnType<typeof slackDmSession>, 'parentSessionId' | 'visibility'> & {
    parentSessionId: string
    visibility: 'private'
  }
}) {
  const listPage = vi.fn(async () => ({ sessions: [], total: 0, hasMore: false }))
  const listConversationPage = vi.fn(async () => ({ conversations: [], total: 0, hasMore: false }))
  const deps = {
    repos: {
      agent: {
        list: vi.fn(async () => [agent]),
        get: vi.fn(async () => agent)
      },
      session: {
        // The repo read is org-fenced now (org-scoped-data-layer.md §3), so the
        // fake enforces the fence instead of the route's deleted comparison.
        get: vi.fn(async (orgId: string) => {
          const row = overrides.session ?? overrides.syntheticChild ?? slackDmSession()
          return row.orgId === orgId ? row : null
        }),
        orgHasAny: vi.fn(async () => true),
        orgHasOwnDaemonReply: vi.fn(async () => false),
        unreadAmong: vi.fn(async () => new Set<string>()),
        pullRequestLinkedAmong: vi.fn(async () => new Set<string>()),
        listExternalScopes: vi.fn(async () => []),
        getExternalScopes: vi.fn(async () => []),
        getExternalAccessPolicy: vi.fn(async () => null),
        listPage,
        listConversationPage,
        listConversationMembers: vi.fn(
          async ({ viewer }: { viewer: { identitySet: string[]; userId: string; role: 'collaborator' } }) =>
            overrides.syntheticChild && canViewSession(overrides.syntheticChild, viewer, new Set(viewer.identitySet))
              ? [overrides.syntheticChild]
              : []
        ),
        listChildren: vi.fn(async () => []),
        listFacets: vi.fn(async () => ({ agents: [], integrations: [], channels: [], triggers: [] }))
      },
      sessionUsage: { get: vi.fn(async () => null) },
      user: {
        getOidcSubject: vi.fn(async () => overrides.oidcSubjectOf ?? null),
        activeMember: vi.fn(async () => null)
      },
      hook: { getMany: vi.fn(async () => []) },
      integrationChannel: { namesForOrg: vi.fn(async () => []) },
      webchatConversation: {
        apiKeyNames: vi.fn(async () => []),
        participants: vi.fn(async () => [])
      }
    },
    clock: { now: () => Date.now() },
    ...(overrides.plugins ? { sessionAccessPlugins: overrides.plugins } : {}),
    ...(overrides.slackIdentityFor
      ? {
          sessionAccessPlugins: [
            {
              provider: 'slack',
              available: true,
              addViewerIdentities: async ({ request, identitySet }: SessionAccessViewer) => {
                if (!request.oidcSubject) return
                const identity = await overrides.slackIdentityFor!()
                if (identity) identitySet.add(`slack:${identity.teamId}:${identity.userId}`)
              },
              resolve: async () => ({ allowedScopes: [], degraded: false })
            }
          ]
        }
      : {})
  } as unknown as HttpDeps
  return { deps, listPage, listConversationPage }
}

async function appAs(
  deps: HttpDeps,
  caller: { userId: string; oidcSubject?: string; delegated?: boolean }
): Promise<FastifyInstance> {
  const app = Fastify()
  installZod(app)
  // Stand-ins for humanAuth + the org-scope guard, which run before these
  // routes in the real server (http/server.ts).
  app.addHook('onRequest', async (req) => {
    req.principal = { userId: caller.userId }
    req.orgCtx = { orgId: ORG_ID, role: 'collaborator', userId: caller.userId } as never
    if (caller.oidcSubject) req.oidcSubject = caller.oidcSubject
    // An agent's console tool call made for `caller`: the projection internal-invocation-auth.ts sets.
    if (caller.delegated) {
      req.delegatedInvocation = { invocationId: 'inv-1', grantId: 'grant-1', agentId: 'agent-1', conversationId: 'c-1' }
    }
  })
  await app.register(sessionRoutes(deps))
  return app
}

describe('session routes × viewer identity', () => {
  it('resolves a synthetic webchat child by key only for its private owner', async () => {
    const child = {
      ...slackDmSession(),
      id: 'sess-child',
      parentSessionId: 'sess-parent',
      platform: 'webchat',
      channel: 'a2a:agent-lead',
      thread: 'agentcall:child',
      visibility: 'private' as const,
      ownerIdentity: 'user:u-1'
    }
    const { deps } = fakeDeps({ syntheticChild: child })
    const owner = await appAs(deps, { userId: 'u-1' })
    const stranger = await appAs(deps, { userId: 'u-2' })
    const key = encodeConversationKey({
      platform: 'webchat',
      tenantScope: null,
      channel: child.channel,
      thread: child.thread
    })!
    try {
      const url = `/sessions?conversationKey=${encodeURIComponent(key)}`
      const allowed = await owner.inject({ method: 'GET', url })
      expect(allowed.statusCode).toBe(200)
      expect(allowed.json().conversations[0].sessions[0].sessionId).toBe(child.id)
      const denied = await stranger.inject({ method: 'GET', url })
      expect(denied.statusCode).toBe(200)
      expect(denied.json().conversations).toEqual([])
      expect((await stranger.inject({ method: 'GET', url: `/sessions/${child.id}` })).statusCode).toBe(404)
      expect(
        (await owner.inject({ method: 'GET', url: '/sessions?conversationKey=a2a%3Aagent-lead' })).statusCode
      ).toBe(400)
    } finally {
      await owner.close()
      await stranger.close()
    }
  })

  it('feeds the linked Slack identity into the list projection viewer', async () => {
    const { deps, listPage, listConversationPage } = fakeDeps({
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' })
    })
    const app = await appAs(deps, { userId: 'u-1', oidcSubject: 'logto-sub' })
    try {
      // Default (grouped) view and the flat escape hatch feed the SAME viewer.
      const res = await app.inject({ method: 'GET', url: '/sessions' })
      expect(res.statusCode).toBe(200)
      expect(listConversationPage).toHaveBeenCalledWith(
        expect.objectContaining({
          viewer: expect.objectContaining({
            role: 'collaborator',
            identitySet: expect.arrayContaining(['user:u-1', SLACK_OWNER])
          })
        })
      )
      const flat = await app.inject({ method: 'GET', url: '/sessions?view=flat' })
      expect(flat.statusCode).toBe(200)
      expect(listPage).toHaveBeenCalledWith(
        expect.objectContaining({
          viewer: expect.objectContaining({
            role: 'collaborator',
            identitySet: expect.arrayContaining(['user:u-1', SLACK_OWNER])
          })
        })
      )
    } finally {
      await app.close()
    }
  })

  it('serves the detail of a private Slack DM session to its linked owner even when the Agent is hidden', async () => {
    const { deps } = fakeDeps({
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' })
    })
    const app = await appAs(deps, { userId: 'u-1', oidcSubject: 'logto-sub' })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as {
        agentName: string
        visibility: string
        canChangeVisibility: boolean
        ownerUserId: string | null
      }
      expect(body.agentName).toBe('hidden-agent')
      expect(body.visibility).toBe('private')
      // Identity match also grants §4.3 re-classification, exactly like a `user:<id>`-owned row.
      expect(body.canChangeVisibility).toBe(true)
      // An owner known only by a chat account names no console member.
      expect(body.ownerUserId).toBeNull()
    } finally {
      await app.close()
    }
  })

  it('names the console member behind the session’s trigger by the chat account they linked', async () => {
    const { deps } = fakeDeps({
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' })
    })
    // What the sender resolver reads: the workspace's bot, the members, and each member's linked accounts.
    Object.assign(deps.repos, {
      bot: { listForOrg: async () => [{ id: 'bot-1', platform: 'slack', teamId: 'T024BE7LD', revokedAt: null }] },
      integration: { listForOrg: async () => [] },
      user: {
        activeMember: async () => null,
        getOidcSubject: async (userId: string) => (userId === 'u-1' ? 'logto-sub' : null),
        listMembers: async () => [{ userId: 'u-1', email: null, displayName: 'Morgan', role: 'collaborator' }]
      }
    })
    Object.assign(deps, {
      platforms: { get: () => ({ chatMemberTenant: (bot: { teamId: string | null }) => bot.teamId }) },
      logtoIdentity: {
        chatIdentitiesFor: async () => [{ platform: 'slack', tenant: 'T024BE7LD', memberId: 'U0123ABCD' }]
      }
    })
    const app = await appAs(deps, { userId: 'u-1', oidcSubject: 'logto-sub' })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { triggeredBy: string; triggeredByUserId?: string }
      // The platform's own id stays; the console member it belongs to rides beside it.
      expect(body.triggeredBy).toBe('U0123ABCD')
      expect(body.triggeredByUserId).toBe('u-1')
    } finally {
      await app.close()
    }
  })

  it('names the console member behind a mail session’s trigger by the platform’s own evidence', async () => {
    const mail = {
      ...slackDmSession(),
      platform: 'email',
      channel: 'dm:helper@mail.example.test',
      triggeredBy: 'morgan@corp.example.test',
      ownerIdentity: 'user:u-1'
    }
    const { deps } = fakeDeps({ session: mail })
    Object.assign(deps.repos, {
      bot: { listForOrg: async () => [] },
      integration: { listForOrg: async () => [] }
    })
    const senderMember = vi.fn(async (orgId: string, sender: string) =>
      orgId === ORG_ID && sender === 'morgan@corp.example.test' ? 'u-1' : null
    )
    Object.assign(deps, { platforms: { get: (id: string) => (id === 'email' ? { senderMember } : undefined) } })
    const app = await appAs(deps, { userId: 'u-1' })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { triggeredBy: string; triggeredByUserId?: string }
      expect(body.triggeredBy).toBe('morgan@corp.example.test')
      expect(body.triggeredByUserId).toBe('u-1')
      expect(senderMember).toHaveBeenCalledWith(ORG_ID, 'morgan@corp.example.test')
    } finally {
      await app.close()
    }
  })

  it('names the member a session’s trigger names, unless the row has a name of its own', async () => {
    const named = async (triggeredByName: string | null) => {
      const mail = {
        ...slackDmSession(),
        platform: 'email',
        channel: 'dm:morgan@corp.example.test',
        triggeredBy: 'user:u-1',
        triggeredByName,
        ownerIdentity: 'user:u-1'
      }
      const { deps } = fakeDeps({ session: mail as unknown as ReturnType<typeof slackDmSession> })
      Object.assign(deps.repos, {
        bot: { listForOrg: async () => [] },
        integration: { listForOrg: async () => [] },
        user: {
          ...deps.repos.user,
          activeMember: async (orgId: string, userId: string) =>
            orgId === ORG_ID && userId === 'u-1' ? { userId, displayName: 'Morgan Example', email: null } : null
        }
      })
      const senderMember = async (_org: string, sender: string) => (sender === 'user:u-1' ? 'u-1' : null)
      Object.assign(deps, { platforms: { get: (id: string) => (id === 'email' ? { senderMember } : undefined) } })
      const app = await appAs(deps, { userId: 'u-1' })
      try {
        const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
        expect(res.statusCode).toBe(200)
        return res.json() as { triggeredByName: string | null; triggeredByUserId?: string }
      } finally {
        await app.close()
      }
    }
    expect(await named(null)).toMatchObject({ triggeredByName: 'Morgan Example', triggeredByUserId: 'u-1' })
    expect(await named('Morgan')).toMatchObject({ triggeredByName: 'Morgan', triggeredByUserId: 'u-1' })
  })

  it('still 404s that session for a caller whose Slack identity differs', async () => {
    const { deps } = fakeDeps({
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U9OTHER' })
    })
    const app = await appAs(deps, { userId: 'u-2', oidcSubject: 'logto-sub-2' })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('still 404s a matching Session audience from another organization', async () => {
    const session = slackDmSession()
    session.orgId = 'org-2'
    const { deps } = fakeDeps({
      session,
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' })
    })
    const app = await appAs(deps, { userId: 'u-1', oidcSubject: 'logto-sub' })
    try {
      expect((await app.inject({ method: 'GET', url: '/sessions/sess-1' })).statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('serves a private Google Chat DM only to the console user whose Google account sent it', async () => {
    const classified = classifySession({
      platform: 'googlechat',
      conversationKind: 'dm',
      transportScope: '123456789012',
      triggeredBy: 'users/100000000000000000001'
    })
    const session = {
      ...slackDmSession(),
      platform: 'googlechat',
      channel: 'spaces/AAAAAAAAAAA',
      thread: 'spaces/AAAAAAAAAAA',
      triggeredBy: 'users/100000000000000000001',
      ownerIdentity: classified.inherit ? '' : (classified.ownerIdentity ?? '')
    }
    const googleChat = (account: string) =>
      new GoogleChatSessionAccessService({
        bots: {
          listForOrg: async () => [{ platform: 'googlechat', externalAppId: '123456789012' }] as never,
          getUnscoped: async () => null
        },
        botSecrets: { get: async () => null },
        clock: systemClock,
        configured: true,
        users: { getGoogleAccountId: async () => account, setGoogleAccountId: async () => {} },
        identity: { googleAccountIdFor: async () => account, chatIdentitiesFor: async () => [] }
      })
    const owner = await appAs(fakeDeps({ session, plugins: [googleChat('100000000000000000001')] }).deps, {
      userId: 'u-1',
      oidcSubject: 'logto-sub'
    })
    const other = await appAs(fakeDeps({ session, plugins: [googleChat('100000000000000000002')] }).deps, {
      userId: 'u-2',
      oidcSubject: 'logto-sub-2'
    })
    try {
      expect((await owner.inject({ method: 'GET', url: '/sessions/sess-1' })).statusCode).toBe(200)
      expect((await other.inject({ method: 'GET', url: '/sessions/sess-1' })).statusCode).toBe(404)
    } finally {
      await owner.close()
      await other.close()
    }
  })

  it('404s for a non-OIDC caller even when a Slack identity exists upstream', async () => {
    // devAuth / API-key callers carry no verified subject — the provider is
    // never consulted, so the DM stays hidden (fail closed).
    const slackIdentityFor = vi.fn(async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' }))
    const { deps } = fakeDeps({ slackIdentityFor })
    const app = await appAs(deps, { userId: 'u-1' })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(404)
      expect(slackIdentityFor).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('serves that session to an agent calling for its linked owner, judged by who is asking', async () => {
    // A delegated call carries the asker's user id and no sign-in; the stored
    // subject stands in, so the agent sees what the asker sees in the console.
    const { deps } = fakeDeps({
      slackIdentityFor: async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' }),
      oidcSubjectOf: 'logto-sub'
    })
    const app = await appAs(deps, { userId: 'u-1', delegated: true })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('still 404s for an agent calling for a user who never signed in', async () => {
    const slackIdentityFor = vi.fn(async () => ({ teamId: 'T024BE7LD', userId: 'U0123ABCD' }))
    const { deps } = fakeDeps({ slackIdentityFor })
    const app = await appAs(deps, { userId: 'u-1', delegated: true })
    try {
      const res = await app.inject({ method: 'GET', url: '/sessions/sess-1' })
      expect(res.statusCode).toBe(404)
      expect(slackIdentityFor).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })
})
