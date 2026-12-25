// `PUT /internal/artifact-public-access` — the operator closes a public share for good, or lifts the block (artifacts.md §8.5).
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import type { ArtifactShareObject } from '../../persistence/ports.js'
import { ErrorDto } from '../dto/index.js'
import { parseShareLink } from '../../artifacts/shares.js'
import { bearerOf, matchesSecret } from './internal-usage.js'

const Body = z.strictObject({
  target: z.union([
    /** The address as a reader reports it, off or replaced ones included; one opened inside a folder names that artifact or subfolder. */
    z.strictObject({ link: z.string().min(1).max(2048) }),
    z.strictObject({ orgId: z.string().min(1), artifactId: z.uuid() }),
    z.strictObject({ orgId: z.string().min(1), folderId: z.uuid() })
  ]),
  blocked: z.boolean()
})

const Answer = z.object({
  object: z.enum(['artifact', 'folder']),
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  blockedAt: z.string().nullable()
})

export function internalArtifactModerationRoutes(deps: HttpDeps) {
  return async function internalArtifactModerationRoutesPlugin(app: FastifyInstance): Promise<void> {
    const expected = deps.config.ARTIFACTS_MODERATION_TOKEN
    // No credential configured ⇒ the route does not exist, so the path answers 404.
    if (!expected) return
    /** What a reported address showed; an artifact or subfolder it names must still be in the shared folder. */
    const objectOfLink = async (address: string): Promise<ArtifactShareObject | null> => {
      const link = parseShareLink(address)
      const shared = link && (await deps.artifactShares.objectOf(link.token))
      if (!link || !shared || !('folderId' in shared)) return shared
      const { orgId, folderId } = shared
      if (link.artifactId) {
        const artifact = await deps.repos.artifact.get(orgId, link.artifactId)
        return artifact?.folders.some((f) => f.id === folderId) ? { orgId, artifactId: artifact.id } : null
      }
      if (!link.folderId || link.folderId === folderId) return shared
      return (await deps.repos.artifactFolder.isInside(orgId, folderId, link.folderId))
        ? { orgId, folderId: link.folderId }
        : null
    }
    app.withTypeProvider<ZodTypeProvider>().put(
      '/internal/artifact-public-access',
      {
        onRequest: async (req, reply) => {
          const credential = bearerOf(req)
          if (credential && matchesSecret(credential, expected)) return
          return reply.code(401).send({ error: 'Unauthorized', statusCode: 401, message: 'invalid service credential' })
        },
        schema: { hide: true, body: Body, response: { 200: Answer, 401: ErrorDto, 404: ErrorDto } }
      },
      async (req, reply) => {
        const { target, blocked } = req.body
        const named =
          'link' in target
            ? await objectOfLink(target.link)
            : 'artifactId' in target
              ? { orgId: target.orgId, artifactId: target.artifactId }
              : { orgId: target.orgId, folderId: target.folderId }
        const done = named && (await deps.artifactShares.setPublicBlock(named, blocked))
        if (!named || !done) {
          return reply
            .code(404)
            .send({ error: 'Not Found', statusCode: 404, message: 'no such share, artifact or folder' })
        }
        const answer = {
          object: 'artifactId' in named ? ('artifact' as const) : ('folder' as const),
          id: 'artifactId' in named ? named.artifactId : named.folderId,
          orgId: named.orgId,
          name: done.name,
          blockedAt: done.blockedAt?.toISOString() ?? null
        }
        req.log.info(
          { orgId: answer.orgId, object: answer.object, id: answer.id, blocked },
          'artifact public access: operator change'
        )
        return answer
      }
    )
  }
}
