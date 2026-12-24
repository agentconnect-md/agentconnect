/**
 * Unit test for the OpenAPI plane (`plugins/openapi.ts`). Builds the WHOLE HTTP
 * server via `buildHttpServer` with stub deps — the spec is generated purely
 * from the routes' zod schemas at registration time, so no repo is ever called
 * (the `/openapi.json` + `/docs` handlers don't touch `deps`). Hence: no Docker,
 * no Postgres — this lives in the fast `unit` project.
 */
import { describe, it, expect } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { buildHttpServer } from '../server.js'
import { installOpenapi } from './openapi.js'
import type { HttpDeps } from '../deps.js'
import { buildCpPlatformRegistry } from '../../platforms/registry.js'
import { createTelegramCpProvider } from '../../platforms/telegram/provider.js'
import { createDiscordCpProvider } from '../../platforms/discord/provider.js'
import { createSlackCpProvider } from '../../platforms/slack/provider.js'
import { createWeChatCpProvider } from '../../platforms/wechat/provider.js'
import { weChatLoginRoutes } from '../../platforms/wechat/routes.js'
import type { WeChatLoginService } from '../../platforms/wechat/login.js'
import { createFeishuCpProvider } from '../../platforms/feishu/provider.js'
import { createWeComCpProvider } from '../../platforms/wecom/provider.js'
import { createWeComScanClient } from '../../platforms/wecom/scan.js'
import { createGoogleChatCpProvider } from '../../platforms/googlechat/provider.js'
import { googleChatRecoveryRoutes } from '../../platforms/googlechat/recovery-routes.js'
import { createMsTeamsCpProvider } from '../../platforms/msteams/provider.js'
import { msTeamsRecoveryRoutes } from '../../platforms/msteams/recovery-routes.js'
import type { MsTeamsConnectSeams } from '../../platforms/msteams/connect-routes.js'
import { weComArchiveRoutes, weComCredentialRoutes, weComScanRoutes } from '../../platforms/wecom/routes.js'
import { weComAppRoutes } from '../../platforms/wecom/app.js'
import { createEmailCpProvider } from '../../platforms/email/provider.js'
import { emailAddressRoutes } from '../../platforms/email/routes.js'
import { createMattermostCpProvider } from '../../platforms/mattermost/provider.js'
import { mattermostCredentialRoutes } from '../../platforms/mattermost/routes.js'

/** Minimal stub deps: `config` plus the platform registry, which the create
 *  route folds into its documented request body at registration time. Repos
 *  stay untouched because the tests hit only the docs/spec routes (no DB-backed
 *  handler), so the providers' offline seams are never called. */
function stubDeps(): HttpDeps {
  return {
    repos: { user: { provisionOidcUser: async () => ({ userId: 'u' }) } },
    config: { NODE_ENV: 'test', DEFAULT_OWNER_ID: '00000000-0000-4000-8000-000000000000' },
    // Mounted only with the service; its handlers are never reached here.
    capabilityRequests: {},
    orgSsoDomains: {},
    orgSsoConnections: {},
    orgSsoLookup: {},
    orgSsoMembership: {},
    // Mounted only with the surface; its handlers are never reached here.
    azureDevOps: {},
    github: {},
    githubApps: {},
    platforms: buildCpPlatformRegistry([
      createTelegramCpProvider({ verifyBot: async () => ({ status: 'unreachable' }) }),
      createDiscordCpProvider({ ensureMessageContentIntent: async () => 'ready' }),
      createSlackCpProvider({}),
      createGoogleChatCpProvider({
        fetch,
        installRoutes: { org: [googleChatRecoveryRoutes({} as HttpDeps, { fetch })], publicCallback: [] }
      }),
      createFeishuCpProvider({}),
      createMsTeamsCpProvider({ installRoutes: [msTeamsRecoveryRoutes({} as HttpDeps, {} as MsTeamsConnectSeams)] }),
      createWeChatCpProvider({ routes: [weChatLoginRoutes({} as HttpDeps, {} as WeChatLoginService)] }),
      createWeComCpProvider({
        installRoutes: [
          weComCredentialRoutes({} as HttpDeps),
          weComArchiveRoutes({} as HttpDeps),
          weComAppRoutes({} as HttpDeps),
          weComScanRoutes({} as HttpDeps, createWeComScanClient())
        ]
      }),
      createEmailCpProvider({ installRoutes: [emailAddressRoutes({ addresses: { taken: async () => false } })] }),
      createMattermostCpProvider({ installRoutes: [mattermostCredentialRoutes({} as HttpDeps)] })
    ])
  } as unknown as HttpDeps
}

async function buildReady(): Promise<FastifyInstance> {
  const app = buildHttpServer(stubDeps())
  await app.ready()
  return app
}

describe('openapi plane', () => {
  it('serves an OpenAPI 3.1 document at /api/v1/openapi.json', async () => {
    const app = await buildReady()
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
      expect(res.statusCode).toBe(200)
      const doc = res.json() as Record<string, any>
      expect(doc.openapi).toBe('3.1.0')
      // `info.version` is the API version ("1"), distinct from the spec version.
      expect(doc.info?.version).toBe('1')
      expect(doc.components?.securitySchemes?.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' })
      // A checkout carries the dev manifest version, which names no release.
      expect(doc.info).not.toHaveProperty('x-agentconnect-release')
    } finally {
      await app.close()
    }
  })

  it('keys the paths by the prefix a gateway exposes them under', async () => {
    const deps = stubDeps()
    const app = buildHttpServer({ ...deps, config: { ...deps.config, OPENAPI_PATH_PREFIX: '/v1' } } as HttpDeps)
    await app.ready()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const paths = Object.keys(doc.paths)
      expect(paths.length).toBeGreaterThan(0)
      expect(paths.every((p) => p.startsWith('/v1/'))).toBe(true)
      expect(paths.some((p) => p.startsWith('/api/v1'))).toBe(false)
      // The gateway rewrites the prefix only; the operations behind it are untouched.
      expect(doc.paths['/v1/orgs/{orgId}/agents']?.get?.operationId).toBeDefined()
    } finally {
      await app.close()
    }
  })

  it('names the release it was built from when one is known', async () => {
    const app = Fastify()
    installOpenapi(app, { release: 'v1.2.3' })
    await app.ready()
    try {
      const doc = app.swagger() as Record<string, any>
      expect(doc.info['x-agentconnect-release']).toBe('v1.2.3')
    } finally {
      await app.close()
    }
  })

  it('documents the org-scoped REST surface from the routes’ zod schemas', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const paths = Object.keys(doc.paths ?? {})
      expect(paths.length).toBeGreaterThan(0)
      // Every documented path lives under the versioned prefix.
      expect(paths.every((p) => p.startsWith('/api/v1/'))).toBe(true)

      // A representative operation carries its request body + typed responses,
      // proving the zod DTOs were transformed into JSON Schema (not just listed).
      const agentsPost = doc.paths?.['/api/v1/orgs/{orgId}/agents']?.post
      expect(agentsPost?.requestBody).toBeTruthy()
      expect(agentsPost?.responses?.['201']).toBeTruthy()

      // A discriminated-union response transforms too, and the operation carries
      // the naming a docs UI needs (without these it renders as a bare path).
      const slackIdentity = doc.paths?.['/api/v1/me/social-identities/slack']?.get
      expect(slackIdentity).toMatchObject({ operationId: 'getMySlackIdentity', tags: ['Profile'] })
      expect(slackIdentity?.summary).toBeTruthy()
      expect(slackIdentity?.responses?.['200']?.content?.['application/json']?.schema).toBeTruthy()
    } finally {
      await app.close()
    }
  })

  it('names the git review reads and keeps every operationId unique', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/agents/{id}/workspace'
      const diff = doc.paths?.[`${base}/gitdiff`]?.get
      const log = doc.paths?.[`${base}/gitlog`]?.get
      for (const op of [diff, log]) {
        expect(op).toMatchObject({ tags: ['Agent workspace'] })
        expect(op?.summary).toBeTruthy()
        expect(op?.description).toBeTruthy()
      }
      expect(diff?.operationId).toBe('getAgentWorkspaceGitDiff')
      expect(log?.operationId).toBe('listAgentWorkspaceGitLog')
      // The diff scope is a closed vocabulary in the docs, not a free-form boolean.
      const scope = (diff?.parameters ?? []).find((p: any) => p.name === 'scope')
      expect(scope?.schema?.enum).toEqual(['unstaged', 'staged'])

      // A duplicated operationId makes a docs UI render one route and silently drop
      // the other, so uniqueness is asserted across the WHOLE spec, not just here.
      const ids = Object.values<Record<string, any>>(doc.paths ?? {}).flatMap((item) =>
        Object.values(item)
          .map((op: any) => op?.operationId)
          .filter((id: unknown): id is string => typeof id === 'string')
      )
      expect(ids.length).toBeGreaterThan(0)
      expect([...new Set(ids)].sort()).toEqual([...ids].sort())
    } finally {
      await app.close()
    }
  })

  it('names, tags and describes the thread reads (webchat-threads.md §8)', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/sessions/{id}'
      const roots = doc.paths?.[`${base}/messages`]?.get
      const thread = doc.paths?.[`${base}/threads/{rootId}/messages`]?.get
      expect(roots?.operationId).toBe('getSessionMessages')
      expect((roots?.parameters ?? []).find((p: any) => p.name === 'view')?.schema?.enum).toEqual(['roots'])
      expect(thread).toMatchObject({ operationId: 'getSessionThreadMessages', tags: ['Sessions'] })
      expect(thread?.summary).toBeTruthy()
      expect(thread?.description).toMatch(/may view that task's session/)
      for (const op of [roots, thread])
        expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining(['200', '404', '409', '503']))
    } finally {
      await app.close()
    }
  })

  it('names, tags and describes every assistant Activity route, and documents the editor-only ones as refusable', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/agents/{id}/assistant'
      // `refusal` names who else may be refused with 403: editors only, or those who may continue the session.
      const expected: Array<[string, 'get' | 'post' | 'delete', string, boolean | RegExp]> = [
        ['/items', 'get', 'listAssistantItems', false],
        ['/items/{itemId}', 'get', 'getAssistantItem', false],
        ['/items/{itemId}', 'delete', 'deleteAssistantItem', true],
        ['/subsessions', 'get', 'listAssistantSubsessions', false],
        ['/subsessions/{sessionId}/stop', 'post', 'stopAssistantSubsession', /continue that task’s session/],
        ['/subsessions/{sessionId}', 'get', 'getAssistantSubsession', false],
        ['/follow-ups/{followUpId}/stop', 'post', 'stopAssistantFollowUp', /continue that conversation may end it/],
        ['/drafts', 'get', 'listAssistantDrafts', true],
        ['/drafts/{draftId}/decision', 'post', 'decideAssistantDraft', true],
        [
          '/conversations/{sessionId}/proposals',
          'get',
          'listAssistantConversationProposals',
          /continue that conversation, or who can edit the agent/
        ],
        [
          '/conversations/{sessionId}/proposals/{draftId}/decision',
          'post',
          'decideAssistantConversationProposal',
          /continue that conversation, or who can edit the agent/
        ]
      ]
      for (const [path, method, operationId, editorOnly] of expected) {
        const op = doc.paths?.[`${base}${path}`]?.[method]
        expect(op, `${method} ${path}`).toMatchObject({ tags: ['Agents'], operationId })
        expect(op?.summary, path).toBeTruthy()
        expect(op?.description, path).toBeTruthy()
        const statuses = Object.keys(op?.responses ?? {})
        expect(statuses, path).toEqual(expect.arrayContaining(['200', '404', '409', '503']))
        if (editorOnly) {
          expect(statuses, path).toContain('403')
          expect(op?.description, path).toMatch(editorOnly === true ? /edit the agent/ : editorOnly)
        } else {
          expect(statuses, path).not.toContain('403')
        }
      }
    } finally {
      await app.close()
    }
  })

  it('names, tags and describes a webchat conversation’s approval routes, and who may be refused', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/sessions/{sessionId}/permission-requests'
      const expected: Array<[string, 'get' | 'post', string]> = [
        [base, 'get', 'listSessionPermissionRequests'],
        [`${base}/{requestId}/decision`, 'post', 'decideSessionPermissionRequest']
      ]
      for (const [path, method, operationId] of expected) {
        const op = doc.paths?.[path]?.[method]
        expect(op, `${method} ${path}`).toMatchObject({ tags: ['Sessions'], operationId })
        expect(op?.summary, path).toBeTruthy()
        expect(op?.description, path).toMatch(/edit the agent[\s\S]*conversation’s owner/)
        expect(Object.keys(op?.responses ?? {}), path).toEqual(
          expect.arrayContaining(['200', '403', '404', '409', '503'])
        )
      }
    } finally {
      await app.close()
    }
  })

  it('documents the session file download as raw bytes, not JSON', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const op = doc.paths?.['/api/v1/orgs/{orgId}/agents/{id}/workspace/file/download']?.get
      expect(op).toMatchObject({ tags: ['Agent workspace'], operationId: 'downloadAgentSessionFile' })
      expect(op?.summary).toBeTruthy()
      expect(op?.responses?.['200']?.content?.['application/octet-stream']?.schema).toMatchObject({
        type: 'string',
        format: 'binary'
      })
      expect(op?.responses?.['413']).toBeTruthy()
    } finally {
      await app.close()
    }
  })

  it('names every git write route and documents its body and session scope', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/agents/{id}/workspace'
      const expected: Record<string, string> = {
        gitstage: 'stageAgentWorkspacePaths',
        gitunstage: 'unstageAgentWorkspacePaths',
        gitcommit: 'commitAgentWorkspace',
        gitpush: 'pushAgentWorkspace',
        gitmessage: 'draftAgentWorkspaceCommitMessage'
      }
      for (const [path, operationId] of Object.entries(expected)) {
        const op = doc.paths?.[`${base}/${path}`]?.post
        expect(op, path).toMatchObject({ tags: ['Agent workspace'], operationId })
        expect(op?.summary, path).toBeTruthy()
        expect(op?.description, path).toBeTruthy()
        // Every write is addressable at a session worktree, and every write can be
        // refused by role (403), by staleness (409) or by an offline daemon (503).
        expect(
          (op?.parameters ?? []).map((p: any) => p.name),
          path
        ).toContain('sessionId')
        expect(Object.keys(op?.responses ?? {}), path).toEqual(
          expect.arrayContaining(['200', '400', '403', '404', '409', '503'])
        )
      }

      // The two body-bearing writes document their payload; the other three take none.
      const stageBody = doc.paths?.[`${base}/gitstage`]?.post?.requestBody
      expect(stageBody?.content?.['application/json']?.schema?.properties?.paths?.type).toBe('array')
      const commitBody = doc.paths?.[`${base}/gitcommit`]?.post?.requestBody
      expect(commitBody?.content?.['application/json']?.schema?.properties?.message?.type).toBe('string')
      expect(doc.paths?.[`${base}/gitpush`]?.post?.requestBody).toBeUndefined()
      expect(doc.paths?.[`${base}/gitmessage`]?.post?.requestBody).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('excludes non-public surfaces (/health) from the spec', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      expect(Object.keys(doc.paths ?? {})).not.toContain('/health')
      // …but the probe itself is untouched — still served, unversioned.
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('lifts the read-only OAuth scope only on the routes pinned here', async () => {
    const app = buildHttpServer(stubDeps())
    const marked: string[] = []
    app.addHook('onRoute', (route) => {
      const lifted =
        route.config?.ownStateWrite || (route.config?.permission === 'read' && route.url.includes('/orgs/'))
      if (lifted && route.method !== 'HEAD') marked.push(`${String(route.method)} ${route.url}`)
    })
    await app.ready()
    try {
      expect(marked.sort()).toEqual(
        [
          'DELETE /api/v1/orgs/:orgId/me/push-devices/:installationId',
          'PUT /api/v1/orgs/:orgId/me/push-devices/:installationId',
          'POST /api/v1/orgs/:orgId/artifacts/:artifactId/revisions/:revision/files/sign'
        ].sort()
      )
    } finally {
      await app.close()
    }
  })

  it('leaves every interactiveOnly route out of the spec', async () => {
    const app = buildHttpServer(stubDeps())
    const marked: string[] = []
    app.addHook('onRoute', (route) => {
      if (route.config?.interactiveOnly && route.method !== 'HEAD') marked.push(`${String(route.method)} ${route.url}`)
    })
    await app.ready()
    try {
      expect(marked.sort()).toEqual(
        [
          'DELETE /api/v1/me',
          'DELETE /api/v1/me/keys/:id',
          'GET /api/v1/orgs/:orgId/meetings/:meetingId/approvals',
          'POST /api/v1/orgs/:orgId/meetings/:meetingId/approvals/:approvalId',
          'POST /api/v1/orgs/:orgId/integrations/googlechat/recovery/start',
          'POST /api/v1/orgs/:orgId/integrations/googlechat/recovery/verify',
          'POST /api/v1/orgs/:orgId/integrations/googlechat/recovery/confirm',
          'POST /api/v1/orgs/:orgId/integrations/msteams/recovery/start',
          'POST /api/v1/orgs/:orgId/integrations/msteams/recovery/verify',
          'POST /api/v1/orgs/:orgId/integrations/msteams/recovery/confirm',
          'GET /api/v1/orgs/:orgId/integrations/wechat/login/:id',
          'POST /api/v1/orgs/:orgId/integrations/wechat/login',
          'PUT /api/v1/orgs/:orgId/bots/:id/wecom/credentials',
          'POST /api/v1/orgs/:orgId/integrations/wecom/scan',
          'POST /api/v1/orgs/:orgId/integrations/wecom/scan/claim',
          'PUT /api/v1/orgs/:orgId/bots/:id/wecom/archive',
          'DELETE /api/v1/orgs/:orgId/bots/:id/wecom/archive',
          'GET /api/v1/orgs/:orgId/bots/:id/wecom/app',
          'PUT /api/v1/orgs/:orgId/bots/:id/wecom/app',
          'DELETE /api/v1/orgs/:orgId/bots/:id/wecom/app',
          'PUT /api/v1/orgs/:orgId/bots/:id/mattermost/credentials',
          'DELETE /api/v1/orgs/:orgId/daemons/:id/keys/:keyId',
          'GET /api/v1/orgs/:orgId/daemons/:id/keys',
          'POST /api/v1/orgs/:orgId/daemons/:id/keys',
          'POST /api/v1/orgs/:orgId/daemons/:id/approval',
          'POST /api/v1/orgs/:orgId/daemons/token',
          'POST /api/v1/orgs/:orgId/computers/registrations',
          'POST /api/v1/orgs/:orgId/computers/:id/revoke',
          'POST /api/v1/orgs/:orgId/computers/:id/resume',
          'POST /api/v1/orgs/:orgId/computers/:id/viewer',
          'PUT /api/v1/orgs/:orgId/computers/egress',
          'DELETE /api/v1/orgs/:orgId/computers/:id',
          'DELETE /api/v1/oauth/grants/:id',
          'DELETE /api/v1/orgs/:orgId',
          'GET /api/v1/me/keys',
          'GET /api/v1/me/devices',
          'PATCH /api/v1/me/devices/:id',
          'DELETE /api/v1/me/devices/:id',
          'DELETE /api/v1/me/devices/:id/orgs/:orgId',
          'POST /api/v1/me/device-links',
          'GET /api/v1/me/device-links/:id',
          'POST /api/v1/me/device-links/:id/approve',
          'POST /api/v1/me/device-links/:id/deny',
          'DELETE /api/v1/me/device-links/:id',
          'GET /api/v1/oauth/consent/context',
          'GET /api/v1/oauth/grants',
          'PATCH /api/v1/me/keys/:id',
          'POST /api/v1/me/keys',
          'POST /api/v1/me/keys/:id/regenerate',
          'POST /api/v1/oauth/consent',
          'POST /api/v1/orgs',
          'GET /api/v1/orgs/:orgId/service-accounts',
          'POST /api/v1/orgs/:orgId/service-accounts',
          'PATCH /api/v1/orgs/:orgId/service-accounts/:id',
          'DELETE /api/v1/orgs/:orgId/service-accounts/:id',
          'GET /api/v1/orgs/:orgId/service-accounts/:id/keys',
          'POST /api/v1/orgs/:orgId/service-accounts/:id/keys',
          'PATCH /api/v1/orgs/:orgId/service-accounts/:id/keys/:keyId',
          'POST /api/v1/orgs/:orgId/service-accounts/:id/keys/:keyId/regenerate',
          'DELETE /api/v1/orgs/:orgId/service-accounts/:id/keys/:keyId',
          'GET /api/v1/orgs/:orgId/sso',
          'PUT /api/v1/orgs/:orgId/sso/member-source',
          'POST /api/v1/orgs/:orgId/sso/domains',
          'POST /api/v1/orgs/:orgId/sso/domains/:id/verify',
          'DELETE /api/v1/orgs/:orgId/sso/domains/:id',
          'PUT /api/v1/orgs/:orgId/sso/connection',
          'POST /api/v1/orgs/:orgId/sso/connection/service-provider',
          'POST /api/v1/orgs/:orgId/sso/connection/test',
          'POST /api/v1/orgs/:orgId/sso/connection/activate',
          'POST /api/v1/orgs/:orgId/sso/connection/deactivate',
          'POST /api/v1/orgs/:orgId/sso/connection/enforce',
          'POST /api/v1/orgs/:orgId/sso/connection/stop-enforcing',
          'DELETE /api/v1/orgs/:orgId/sso/connection',
          'POST /api/v1/sso/join',
          'POST /api/v1/sso/test-result',
          'POST /api/v1/admin/orgs/:orgId/sso/connection/deactivate',
          'POST /api/v1/admin/orgs/:orgId/sso/connection/stop-enforcing',
          'DELETE /api/v1/admin/sso/domains/:id',
          'POST /api/v1/orgs/:orgId/capability-requests/:id/settle',
          'POST /api/v1/orgs/:orgId/capability-requests/:id/decline',
          'POST /api/v1/orgs/:orgId/capability-requests/:id/reopen',
          'POST /api/v1/orgs/:orgId/capability-requests/:id/forward',
          'POST /api/v1/orgs/:orgId/azure-devops/connections',
          'POST /api/v1/orgs/:orgId/azure-devops/connections/:id/secret',
          'DELETE /api/v1/orgs/:orgId/azure-devops/connections/:id',
          'POST /api/v1/orgs/:orgId/azure-devops/connect',
          'POST /api/v1/orgs/:orgId/azure-devops/identity/authorization',
          'POST /api/v1/orgs/:orgId/azure-devops/identity/callback',
          'POST /api/v1/orgs/:orgId/azure-devops/connect/callback',
          'GET /api/v1/orgs/:orgId/azure-devops/connect/:flow/organizations',
          'POST /api/v1/orgs/:orgId/azure-devops/connect/:flow/organization',
          'POST /api/v1/orgs/:orgId/azure-devops/connect/:flow/projects',
          'POST /api/v1/orgs/:orgId/azure-devops/connect/:flow/verify',
          'POST /api/v1/orgs/:orgId/agents/:id/github-app/owners/authorize',
          'POST /api/v1/orgs/:orgId/agents/:id/github-app/owners',
          'PUT /api/v1/orgs/:orgId/agents/:agentId/mcp-tool-policies/:providerId',
          'DELETE /api/v1/orgs/:orgId/agents/:agentId/mcp-tool-policies/:providerId'
        ].sort()
      )
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      for (const entry of marked) {
        const [method, url] = entry.split(' ') as [string, string]
        const path = url.replace(/:(\w+)/g, '{$1}')
        expect(doc.paths?.[path]?.[method.toLowerCase()], entry).toBeUndefined()
      }
      expect(doc.paths?.['/api/v1/orgs']?.get?.operationId).toBe('listOrganizations')
      expect(doc.paths?.['/api/v1/orgs/{orgId}/session-access/mattermost']?.get?.operationId).toBe(
        'getMattermostSessionAccess'
      )
      expect(doc.paths?.['/api/v1/orgs/{orgId}/session-access/mattermost']?.put?.operationId).toBe(
        'setMattermostSessionAccess'
      )
      const tags = doc.tags.map((t: { name: string }) => t.name)
      expect(tags).not.toContain('API keys')
      expect(tags).not.toContain('Daemon keys')
    } finally {
      await app.close()
    }
  })

  it('names, tags and describes every Computer route, and keeps the public exchange unauthenticated', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const base = '/api/v1/orgs/{orgId}/computers'
      const expected: Array<[string, 'get' | 'put' | 'post' | 'delete', string]> = [
        [base, 'get', 'listComputers'],
        [`${base}/{id}`, 'get', 'getComputer'],
        [`${base}/{id}/policy`, 'put', 'setComputerPolicy'],
        [`${base}/{id}/sharing`, 'put', 'setComputerSharing'],
        [`${base}/{id}/stop`, 'post', 'stopComputer'],
        [`${base}/quotas`, 'get', 'getComputerQuotas'],
        [`${base}/quotas`, 'put', 'setComputerQuotas'],
        [`${base}/egress`, 'get', 'getComputerEgress'],
        [`${base}/registrations/{id}`, 'get', 'getComputerRegistration'],
        ['/api/v1/computers/register', 'post', 'registerComputer']
      ]
      for (const [path, method, operationId] of expected) {
        const op = doc.paths?.[path]?.[method]
        expect(op, `${method} ${path}`).toMatchObject({ tags: ['Computers'], operationId })
        expect(op?.summary, path).toBeTruthy()
        expect(op?.description, path).toBeTruthy()
      }
      // The desktop daemon presents its registration token in the body, not a bearer.
      expect(doc.paths['/api/v1/computers/register'].post.security).toEqual([])
      // Resume loosens the console Stop, so it is interactive-only and undocumented.
      expect(doc.paths?.[`${base}/{id}/resume`]?.post).toBeUndefined()
      // The `/v1` alias serves the handed-out exchange URL without documenting it twice.
      expect(Object.keys(doc.paths).some((p) => p.startsWith('/v1/'))).toBe(false)
      expect(doc.tags.map((t: { name: string }) => t.name)).toContain('Computers')
    } finally {
      await app.close()
    }
  })

  it('declares every templated path parameter — incl. the `/orgs/:orgId` prefix param', async () => {
    const app = await buildReady()
    try {
      const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Record<string, any>
      const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']
      // Mirror the OpenAPI 3.1 rule a spec validator enforces: every `{token}` in
      // a path template must have a matching `in: path` parameter on the operation
      // (or the shared path-item). Leaf routes (`/agents/:id`) only put `id` in
      // their zod `schema.params`; `orgId` comes from the Fastify prefix and must
      // be backfilled — otherwise "missing path parameter(s) for `{orgId}`".
      const missing: string[] = []
      for (const [path, item] of Object.entries<Record<string, any>>(doc.paths ?? {})) {
        const tokens = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])
        if (tokens.length === 0) continue
        const shared = new Set((item.parameters ?? []).map((p: any) => p.name))
        for (const method of METHODS) {
          const op = item[method]
          if (!op) continue
          const names = new Set([
            ...shared,
            ...(op.parameters ?? []).filter((p: any) => p.in === 'path').map((p: any) => p.name)
          ])
          for (const t of tokens) if (!names.has(t)) missing.push(`${path} [${method}] → {${t}}`)
        }
      }
      expect(missing).toEqual([])

      // Spot-check the exact shape a formerly-broken leaf route now emits:
      // the prefix param leads, in path order.
      const agentGet = doc.paths?.['/api/v1/orgs/{orgId}/agents/{id}']?.get
      expect(agentGet.parameters.filter((p: any) => p.in === 'path').map((p: any) => p.name)).toEqual(['orgId', 'id'])
    } finally {
      await app.close()
    }
  })

  it('serves the interactive Swagger-UI at /docs with resolvable assets', async () => {
    const app = await buildReady()
    try {
      // The entry page renders (200 index or 302 to the trailing-slash index)…
      const entry = await app.inject({ method: 'GET', url: '/docs' })
      expect([200, 302]).toContain(entry.statusCode)

      // …and the assets it references actually resolve. The no-slash page emits
      // absolute `/docs/static/...` refs — probe one so a blank-UI regression
      // (assets 404ing) is caught here, not in a browser.
      const html = (await app.inject({ method: 'GET', url: '/docs' })).body
      const asset = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((m) => m[1]!)
        .find((ref) => ref.includes('swagger-ui-bundle.js'))
      expect(asset).toBeTruthy()
      const assetUrl = new URL(asset!, 'http://example.test/docs').pathname // resolve as a browser would
      expect((await app.inject({ method: 'GET', url: assetUrl })).statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })
})
