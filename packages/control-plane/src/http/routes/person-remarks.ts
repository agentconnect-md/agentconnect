// Person remarks: a name an organization owner sets for a chat participant, per platform, re-delivered with that platform's integrations.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { PERSON_REMARKS_MAX } from '@agentconnect.md/protocol'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import { denyNonOwner, orgOf } from '../rbac.js'
import { convergeOrgPlatform } from '../../orchestrator/integrationPush.js'
import { ErrorDto, PersonRemarkDto, PersonRemarkParams, SetPersonRemarkBody } from '../dto/index.js'

export function personRemarkRoutes(deps: HttpDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    const unknownPlatform = (platform: string) => ({
      error: 'Bad Request',
      statusCode: 400,
      message: `unknown platform: ${platform}`
    })

    r.put(
      '/person-remarks/:platform/:personId',
      {
        schema: {
          tags: [Tag.Members],
          summary: 'Set a remark for a chat participant',
          description:
            'Owner-only. Sets the name shown in place of the platform’s name for one person on one platform, for every bot of that platform in the organization: on the console, in what the agents read about the person, and in the names the daemons store. The name is trimmed, one line, and at most 64 characters. Returns 400 for an unknown platform, 403 for anyone who is not an organization owner, and 409 when the platform already holds the most remarks an organization may keep and this person has none.',
          operationId: 'setPersonRemark',
          params: PersonRemarkParams,
          body: SetPersonRemarkBody,
          response: { 200: PersonRemarkDto, 400: ErrorDto, 403: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const { platform, personId } = req.params
        if (!deps.platforms.get(platform)) return reply.code(400).send(unknownPlatform(platform))
        const { name } = req.body
        const saved = await deps.repos.personRemark.set(
          { orgId: orgOf(req), platform, personId, name, updatedBy: req.orgCtx!.userId },
          PERSON_REMARKS_MAX
        )
        if (saved === 'full')
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: `an organization keeps at most ${PERSON_REMARKS_MAX} remarks per platform`
          })
        // Every daemon serving this platform's integrations gets the new list with their specs.
        void convergeOrgPlatform(deps, orgOf(req), platform, req.log).catch(() => {})
        return { platform, personId, name }
      }
    )

    r.delete(
      '/person-remarks/:platform/:personId',
      {
        schema: {
          tags: [Tag.Members],
          summary: 'Clear a chat participant’s remark',
          description:
            'Owner-only. Removes the remark for one person on one platform, so the platform’s name for them is shown again. Succeeds when there was none. Returns 400 for an unknown platform and 403 for anyone who is not an organization owner.',
          operationId: 'deletePersonRemark',
          params: PersonRemarkParams,
          response: { 204: z.null(), 400: ErrorDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const { platform, personId } = req.params
        if (!deps.platforms.get(platform)) return reply.code(400).send(unknownPlatform(platform))
        if (await deps.repos.personRemark.remove(orgOf(req), platform, personId))
          void convergeOrgPlatform(deps, orgOf(req), platform, req.log).catch(() => {})
        return reply.code(204).send(null)
      }
    )
  }
}
