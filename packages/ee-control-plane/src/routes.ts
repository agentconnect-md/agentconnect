import { Tag, type ControlPlaneExtension } from '@agentconnect.md/control-plane/extension-api'
import { z } from 'zod'
import { auditFilter, auditPage } from './audit.js'
import { authenticate, type DirectoryContext, failure, manage } from './directory.js'
import { messages, discovery, sync } from './scim.js'

function schema(operationId: string, summary: string) {
  return { response: {}, hide: true, tags: [Tag.Organizations], operationId, summary, description: summary }
}

export function enterpriseRoutes(ctx: DirectoryContext): ControlPlaneExtension {
  const run = authenticate(ctx)
  const rootRoutes: NonNullable<ControlPlaneExtension['rootRoutes']> = async (app) => {
    app.addContentTypeParser('application/scim+json', { parseAs: 'string' }, app.getDefaultJsonParser('error', 'error'))
    app.setErrorHandler((error, req, reply) => {
      const status = typeof error === 'object' && error && 'statusCode' in error ? Number(error.statusCode) : 0
      const reason =
        status >= 400 && status < 500
          ? { status, message: 'Invalid directory request.', scimType: 'invalidSyntax' }
          : failure(error)
      if (reason.status === 401) reply.header('www-authenticate', 'Bearer')
      if (reason.status === 429) reply.header('retry-after', '60')
      reply
        .code(reason.status)
        .type('application/scim+json')
        .header('cache-control', 'no-store')
        .send({
          schemas: [messages + 'Error'],
          status: String(reason.status),
          detail: reason.message,
          scimType: reason.scimType
        })
    })
    const resources = ['Users', 'Groups'] as const
    const readable = ['Schemas', 'ResourceTypes', ...resources] as const
    const routes = [
      ...[...readable, 'ServiceProviderConfig' as const].map((kind) => ({ kind, method: 'GET' as const, item: false })),
      ...readable.map((kind) => ({ kind, method: 'GET' as const, item: true })),
      ...resources.flatMap((kind) =>
        (['POST', 'PUT', 'PATCH', 'DELETE'] as const).map((method) => ({ kind, method, item: method !== 'POST' }))
      )
    ]
    for (const { kind, method, item } of routes) {
      const operationId = 'scim' + method + kind + (item ? 'ById' : '')
      app.route({
        method,
        url: '/scim/v2/' + kind + (item ? '/:id' : ''),
        exposeHeadRoute: false,
        schema: schema(operationId, method + ' SCIM ' + kind + (item ? ' by ID' : '')),
        async handler(req, reply) {
          reply.type('application/scim+json').header('cache-control', 'no-store')
          const result = await run<unknown>(req.headers.authorization, method, operationId, async (scope) => {
            const id = item ? z.object({ id: z.string().min(1).max(128) }).parse(req.params).id : undefined
            if (kind !== 'Users' && kind !== 'Groups') return discovery(kind, id)
            return sync(scope, { method, id, kind, body: req.body, query: req.query })
          })
          if (method === 'DELETE') return reply.code(204).send()
          if (method === 'POST')
            reply.code(201).header('location', (result as { meta: { location: string } }).meta.location)
          return reply.send(result)
        }
      })
    }
  }
  return {
    rootRoutes,
    async orgRoutes(app) {
      app.addHook('preHandler', async (req, reply) => {
        reply.header('cache-control', 'no-store')
        if (!req.oidcSubject || req.orgCtx?.role !== 'owner')
          return reply.code(403).send({ message: 'An interactive owner session is required.' })
      })
      app.get(
        '/audit-logs',
        {
          config: { interactiveOnly: true },
          schema: schema('listOrganizationAuditEvents', 'Read filtered organization audit events')
        },
        async (req, reply) => {
          const org = req.orgCtx!
          if (!(await ctx.capabilities(org.orgId)).auditLog)
            return reply.code(403).send({ message: 'Audit logs are unavailable.' })
          const parsed = auditFilter.safeParse(req.query)
          if (!parsed.success) return reply.code(400).send({ message: 'Invalid audit filter.' })
          return auditPage(ctx.prisma, org.orgId, parsed.data)
        }
      )
      for (const method of ['GET', 'POST'] as const) {
        if (ctx.source === 'deployment' && method === 'POST') continue
        app.route({
          method,
          url: '/directory',
          config: { interactiveOnly: true },
          schema: schema(
            method === 'GET' ? 'getDirectory' : 'manageDirectory',
            method === 'GET'
              ? 'Read directory token metadata'
              : 'Issue or revoke a directory token or transfer a member'
          ),
          async handler(req, reply) {
            const org = req.orgCtx!
            try {
              if (ctx.source === 'deployment')
                return reply.send({ source: ctx.source, canManage: false, tokens: [], ready: false })
              return reply.send(
                await manage(ctx, org.orgId, method === 'POST' ? (req.body ?? null) : undefined, org.userId)
              )
            } catch (err) {
              const reason = failure(err)
              return reply.code(reason.status).send({ message: reason.message })
            }
          }
        })
      }
    }
  }
}
