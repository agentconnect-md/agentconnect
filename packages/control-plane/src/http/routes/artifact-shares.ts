// Share-link reads (artifacts.md §8.3, §15), outside `/orgs/:orgId` because a `public` link admits people who are no member.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { Tag } from '../plugins/openapi.js'
import { refuseWithoutOrgSso } from '../org-scope.js'
import { clientAddress } from '../client-address.js'
import { refuseRateLimited } from '../artifact-rate-limits.js'
import { clientSource } from '../../email-sign-in/service.js'
import type {
  ArtifactFolderRecord,
  ArtifactFolderShareRecord,
  ArtifactRecord,
  ArtifactRevisionRecord,
  ArtifactShareRecord
} from '../../persistence/ports.js'
import { signFiles } from '../../artifacts/sign-files.js'
import { artifactKind } from '../../artifacts/kind.js'
import {
  ArtifactFileUrlDto,
  ArtifactFileUrlListDto,
  ErrorDto,
  SharedArtifactBody,
  SharedArtifactDto,
  SharedArtifactFileBody,
  SharedArtifactFilesBody,
  SharedArtifactFolderBody,
  SharedArtifactFolderDto,
  SharedFolderArtifactBody,
  SharedFolderArtifactDto,
  SharedFolderArtifactFileBody,
  SharedFolderArtifactFilesBody
} from '../dto/index.js'

/** Items one folder page holds: subfolders first, then artifacts. */
const FOLDER_PAGE = 50

/** A folder page's position: in its subfolders by name and id, or in its artifacts by update time and id (none: their start). */
type FolderPageCursor =
  { phase: 'folders'; name: string; id: string } | { phase: 'artifacts'; at?: { updatedAt: Date; id: string } }

function encodeFolderPageCursor(cursor: FolderPageCursor): string {
  const row =
    cursor.phase === 'folders'
      ? ['f', cursor.name, cursor.id]
      : cursor.at
        ? ['a', cursor.at.updatedAt.toISOString(), cursor.at.id]
        : ['a']
  return Buffer.from(JSON.stringify(row), 'utf8').toString('base64url')
}

function decodeFolderPageCursor(cursor: string): FolderPageCursor | null {
  try {
    const row = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(row)) return null
    const [phase, a, b] = row as unknown[]
    const uuid = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
    if (phase === 'f' && typeof a === 'string' && uuid(b)) return { phase: 'folders', name: a, id: b }
    if (phase === 'a' && row.length === 1) return { phase: 'artifacts' }
    if (phase === 'a' && typeof a === 'string' && uuid(b) && !Number.isNaN(Date.parse(a))) {
      return { phase: 'artifacts', at: { updatedAt: new Date(a), id: b } }
    }
    return null
  } catch {
    return null
  }
}

const notEnabled = {
  error: 'Conflict',
  statusCode: 409,
  code: 'ARTIFACTS_NOT_ENABLED',
  message: 'artifacts are not enabled on this deployment'
}
const notFound = {
  error: 'Not Found',
  statusCode: 404,
  code: 'ARTIFACT_SHARE_NOT_FOUND',
  message: 'this link does not exist'
}
// An off link, and an address a reset replaced, answer alike (artifacts.md §8.3).
const revoked = {
  error: 'Gone',
  statusCode: 410,
  code: 'ARTIFACT_SHARE_REVOKED',
  message: 'this link has been turned off or replaced'
}
// Only someone already holding the token learns that it is an `org` link they are not a member for.
const membersOnly = {
  error: 'Not Found',
  statusCode: 404,
  code: 'ARTIFACT_SHARE_MEMBERS_ONLY',
  message: 'this link is open to members of its organization only'
}

// A `latest` link moved on since the page read its revision; the page reloads rather than mix revisions.
const revisionChanged = {
  error: 'Conflict',
  statusCode: 409,
  code: 'ARTIFACT_SHARE_REVISION_CHANGED',
  message: 'this link now shows a newer revision; open it again'
}

const READ_ROUTE_RESPONSES = {
  401: ErrorDto,
  403: ErrorDto,
  404: ErrorDto,
  409: ErrorDto,
  410: ErrorDto,
  429: ErrorDto
}

export function artifactShareReadRoutes(deps: HttpDeps) {
  return async function artifactShareReadRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const authenticate = app.humanAuth as (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>

    // Every answer, errors included: never indexed, never cached past a revocation.
    app.addHook('onSend', async (_req, reply, payload) => {
      void reply.header('x-robots-tag', 'noindex').header('cache-control', 'no-store')
      return payload
    })

    // Before the token is looked up: these answer anyone, so what bounds them is the client source (§10.2).
    app.addHook('onRequest', async (req, reply) => {
      const source = clientSource(clientAddress(req, deps.config.TRUSTED_PROXY_HOPS ?? 0))
      const signsMany = req.routeOptions.url?.endsWith('/files') ?? false
      const wait = deps.artifactRateLimits.shares.check(source, signsMany)
      if (wait !== null) return refuseRateLimited(reply, wait)
    })

    /** An `org` link admits a signed-in member of the artifact's organization, as the `/orgs/:orgId` guard would; false once it replied. */
    const admitMember = async (req: FastifyRequest, reply: FastifyReply, orgId: string): Promise<boolean> => {
      await authenticate(req, reply)
      if (reply.sent) return false
      if (!req.principal) {
        void reply.code(401).send({ error: 'Unauthorized', statusCode: 401, message: 'sign in to open this link' })
        return false
      }
      // A key bound to another organization reaches nothing here, as under `/orgs/:orgId`.
      const role =
        req.apiKeyOrgId && req.apiKeyOrgId !== orgId ? null : await deps.repos.org.roleOf(orgId, req.principal.userId)
      if (!role) {
        void reply.code(404).send(membersOnly)
        return false
      }
      return !(await refuseWithoutOrgSso(deps.orgSsoSession, req, reply, orgId))
    }

    /** The live link a token names and the ready revision it opens now, once the caller is admitted; null once it replied. */
    const open = async (
      req: FastifyRequest,
      reply: FastifyReply,
      token: string
    ): Promise<{
      share: ArtifactShareRecord
      title: string
      notes: boolean
      revision: ArtifactRevisionRecord
    } | null> => {
      if (!deps.artifacts) {
        void reply.code(409).send(notEnabled)
        return null
      }
      const resolved = await deps.artifactShares.resolve(token)
      if (!resolved) {
        void reply.code(404).send(notFound)
        return null
      }
      if (resolved.state === 'replaced') {
        void reply.code(410).send(revoked)
        return null
      }
      // A folder's address opens through its own routes.
      if (resolved.object !== 'artifact') {
        void reply.code(404).send(notFound)
        return null
      }
      const { share, artifact } = resolved
      // D45: a revision link is off for good, even one an older control plane turned on after the migration.
      if (
        share.revokedAt ||
        share.kind !== 'latest' ||
        artifact.generalAccessOverride === false ||
        (share.audience === 'public' && deps.artifactShares.publicClosed(artifact) !== null) ||
        (share.audience === 'public' ? artifact.generalAccess !== 'link' : artifact.generalAccess !== 'organization')
      ) {
        void reply.code(410).send(revoked)
        return null
      }
      // A `public` link never reads the caller's credentials, so a missing or stale bearer cannot refuse it.
      if (share.audience === 'org' && !(await admitMember(req, reply, share.orgId))) return null
      // The link opens the newest ready revision at this request.
      const revision = await deps.repos.artifact.getRevision(share.orgId, share.artifactId, artifact.latestRevision)
      if (revision?.state !== 'ready') {
        void reply.code(404).send(notFound)
        return null
      }
      return { share, title: artifact.title, notes: artifact.notesSource != null, revision }
    }

    /** The live folder address a token names and its folder; null once it replied (§15). */
    const openFolder = async (
      reply: FastifyReply,
      token: string
    ): Promise<{ share: ArtifactFolderShareRecord; root: ArtifactFolderRecord } | null> => {
      if (!deps.artifacts) {
        void reply.code(409).send(notEnabled)
        return null
      }
      const resolved = await deps.artifactShares.resolve(token)
      if (!resolved || (resolved.state === 'found' && resolved.object !== 'folder')) {
        void reply.code(404).send(notFound)
        return null
      }
      // Off, replaced, or a folder no longer Anyone with the link: the address stops at once.
      if (
        resolved.state === 'replaced' ||
        resolved.share.revokedAt ||
        resolved.folder.generalAccess !== 'link' ||
        deps.artifactShares.publicClosed(resolved.folder) !== null ||
        resolved.folder.generalAccessOverride === false
      ) {
        void reply.code(410).send(revoked)
        return null
      }
      return { share: resolved.share, root: resolved.folder }
    }

    /** A descendant with its own current public source and an entirely public path, with its newest ready revision. */
    const openFolderArtifact = async (
      reply: FastifyReply,
      token: string,
      artifactId: string
    ): Promise<{
      share: ArtifactFolderShareRecord
      artifact: ArtifactRecord
      revision: ArtifactRevisionRecord
    } | null> => {
      const opened = await openFolder(reply, token)
      if (!opened) return null
      const artifact = await deps.repos.artifact.getPublicInFolder(opened.share.orgId, opened.root.id, artifactId)
      const revision = artifact
        ? await deps.repos.artifact.getRevision(opened.share.orgId, artifact.id, artifact.latestRevision)
        : null
      if (!artifact || revision?.state !== 'ready') {
        void reply.code(404).send(notFound)
        return null
      }
      return { share: opened.share, artifact, revision }
    }

    r.post(
      '/artifact-folder-shares/read',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Open a shared folder',
          description:
            'Returns what a folder’s public link shows: the shared folder (or, with `folderId`, a subfolder inside it), its path from the shared folder down, the organization’s display name, and one page of contents — subfolders by name first, then artifacts most recently updated first, each with its newest ready revision. Descendants open only through a current live public source, inherited or explicitly their own, with every intermediate folder also public. Restricted or member-only overrides block traversal. Owners, access lists, sessions and conversations are not exposed. Requires no credentials; the token is sent in the request body. Pass `nextCursor` back as `cursor` with the same `folderId` for additional pages. Returns 404 `ARTIFACT_SHARE_NOT_FOUND` for an unknown token, an artifact link, or a folder outside the shared folder; 410 `ARTIFACT_SHARE_REVOKED` once the link is turned off, replaced by a reset, or the folder is no longer Anyone with the link; 400 for an invalid cursor; and 409 `ARTIFACTS_NOT_ENABLED` when artifacts are disabled. 429 `ARTIFACT_RATE_LIMITED` with `retry-after` when one client reads share links too fast, as on every share read. Every response carries `X-Robots-Tag: noindex` and `Cache-Control: no-store`.',
          operationId: 'readSharedArtifactFolder',
          body: SharedArtifactFolderBody,
          response: { 200: SharedArtifactFolderDto, 400: ErrorDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await openFolder(reply, req.body.token)
        if (!opened) return reply
        const { share, root } = opened
        const orgId = share.orgId
        const folder = req.body.folderId
          ? await deps.repos.artifactFolder.getPublicDescendant(orgId, root.id, req.body.folderId)
          : root
        if (!folder) return reply.code(404).send(notFound)
        const cursor = req.body.cursor ? decodeFolderPageCursor(req.body.cursor) : undefined
        if (cursor === null) {
          return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: 'invalid cursor' })
        }
        const organization = await deps.repos.org.displayNameById(orgId)
        if (organization === null) return reply.code(404).send(notFound)
        let folders: ArtifactFolderRecord[] = []
        let artifacts: ArtifactRecord[] = []
        let next: FolderPageCursor | null = null
        if (!cursor || cursor.phase === 'folders') {
          const rows = await deps.repos.artifactFolder.listChildren(
            orgId,
            folder.id,
            {
              limit: FOLDER_PAGE + 1,
              ...(cursor ? { cursor: { name: cursor.name, id: cursor.id } } : {})
            },
            root.id
          )
          folders = rows.slice(0, FOLDER_PAGE)
          const last = folders.at(-1)
          if (rows.length > FOLDER_PAGE && last) next = { phase: 'folders', name: last.name, id: last.id }
        }
        if (next === null) {
          const room = FOLDER_PAGE - folders.length
          if (room === 0) next = { phase: 'artifacts' }
          else {
            const at = cursor?.phase === 'artifacts' ? cursor.at : undefined
            const rows = await deps.repos.artifact.listInFolder(
              orgId,
              folder.id,
              {
                limit: room + 1,
                ...(at ? { cursor: at } : {})
              },
              root.id
            )
            artifacts = rows.slice(0, room)
            const last = artifacts.at(-1)
            if (rows.length > room && last)
              next = { phase: 'artifacts', at: { updatedAt: last.updatedAt, id: last.id } }
          }
        }
        const revisions = new Map(
          (await deps.repos.artifact.latestRevisions(orgId, artifacts)).map((revision) => [
            revision.artifactId,
            revision
          ])
        )
        const ref = (f: { id: string; name: string }) => ({ id: f.id, name: f.name })
        const above = folder.folders.findIndex((f) => f.id === root.id)
        const path =
          folder.id === root.id ? [ref(root)] : [...folder.folders.slice(0, above + 1).reverse(), folder].map(ref)
        return {
          root: ref(root),
          folder: ref(folder),
          path,
          organization: { name: organization },
          sharedAt: share.createdAt.toISOString(),
          folders: folders.map((f) => ({ ...ref(f), updatedAt: f.updatedAt.toISOString() })),
          artifacts: artifacts.flatMap((artifact) => {
            const revision = revisions.get(artifact.id)
            if (!revision) return []
            const entry = revision.manifest.files.find((f) => f.path === revision.manifest.entry)
            const entryMediaType = entry?.mediaType ?? 'application/octet-stream'
            return [
              {
                id: artifact.id,
                title: artifact.title,
                kind: artifactKind(entryMediaType, revision.manifest.entry),
                updatedAt: artifact.updatedAt.toISOString(),
                revision: { number: revision.number, entry: revision.manifest.entry, entryMediaType }
              }
            ]
          }),
          nextCursor: next ? encodeFolderPageCursor(next) : null
        }
      }
    )

    r.post(
      '/artifact-folder-shares/artifact',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Open an artifact in a shared folder',
          description:
            'Returns the shared artifact details (as `readSharedArtifact` does) for an artifact inside a publicly shared folder: its title, the organization’s display name, its newest ready revision and manifest, and the folder directly containing it. Access rules and status codes match `readSharedArtifactFolder`, with 404 `ARTIFACT_SHARE_NOT_FOUND` also returned if the artifact is not inside the shared folder.',
          operationId: 'readSharedFolderArtifact',
          body: SharedFolderArtifactBody,
          response: { 200: SharedFolderArtifactDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await openFolderArtifact(reply, req.body.token, req.body.artifactId)
        if (!opened) return reply
        const { share, artifact, revision } = opened
        const organization = await deps.repos.org.displayNameById(share.orgId)
        const folder = artifact.folders[0]
        if (organization === null || !folder) return reply.code(404).send(notFound)
        const entry = revision.manifest.files.find((f) => f.path === revision.manifest.entry)
        return {
          artifactId: artifact.id,
          title: artifact.title,
          kind: 'latest' as const,
          audience: 'public' as const,
          organization: { name: organization },
          sharedAt: share.createdAt.toISOString(),
          notes: artifact.notesSource != null,
          folder: { id: folder.id, name: folder.name },
          revision: {
            number: revision.number,
            entry: revision.manifest.entry,
            entryMediaType: entry?.mediaType ?? 'application/octet-stream',
            fileCount: revision.fileCount,
            totalBytes: revision.totalBytes,
            createdAt: revision.createdAt.toISOString(),
            manifest: revision.manifest
          }
        }
      }
    )

    r.post(
      '/artifact-folder-shares/file',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get a signed download for a file in a shared folder',
          description:
            'Returns a short-lived signed download URL (as `getSharedArtifactFileUrl` does) for one file of the newest ready revision of an artifact inside a shared folder, authorized by the folder’s token. When `revision` is provided, returns 409 `ARTIFACT_SHARE_REVISION_CHANGED` once a newer revision is ready. Access rules and status codes match `readSharedFolderArtifact`, with 404 `ARTIFACT_SHARE_NOT_FOUND` also returned when the path is not in the manifest.',
          operationId: 'getSharedFolderArtifactFileUrl',
          body: SharedFolderArtifactFileBody,
          response: { 200: ArtifactFileUrlDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await openFolderArtifact(reply, req.body.token, req.body.artifactId)
        if (!opened) return reply
        if (req.body.revision !== undefined && req.body.revision !== opened.revision.number) {
          return reply.code(409).send(revisionChanged)
        }
        const file = opened.revision.manifest.files.find((f) => f.path === req.body.path)
        const get = file ? await deps.artifacts!.fileDownload(opened.revision, file.path) : null
        if (!file || !get) return reply.code(404).send(notFound)
        return { ...file, url: get.url, expiresAt: new Date(get.expiresAt).toISOString() }
      }
    )

    r.post(
      '/artifact-folder-shares/files',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get signed downloads for several files in a shared folder',
          description:
            'Batch form of `getSharedFolderArtifactFileUrl`, signed like `signSharedArtifactFileUrls`: returns signed URLs for 1 to 200 distinct manifest paths in request order. Returns 404 `ARTIFACT_SHARE_NOT_FOUND` for the entire request if any path is not in the manifest, and 400 for an empty, oversized, or duplicate path list.',
          operationId: 'signSharedFolderArtifactFileUrls',
          body: SharedFolderArtifactFilesBody,
          response: { 200: ArtifactFileUrlListDto, 400: ErrorDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await openFolderArtifact(reply, req.body.token, req.body.artifactId)
        if (!opened) return reply
        if (req.body.revision !== undefined && req.body.revision !== opened.revision.number) {
          return reply.code(409).send(revisionChanged)
        }
        const files = await signFiles(deps.artifacts!, opened.revision, req.body.paths)
        return files ? { files } : reply.code(404).send(notFound)
      }
    )

    r.post(
      '/artifact-shares/read',
      {
        // A read-only credential may open an `org` link; the POST only keeps the token out of the URL.
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Open a shared artifact',
          description:
            'Returns what an artifact share link shows: the artifact’s title, the source organization’s display name, the link’s `kind` (always `latest`), and the newest ready revision at the time of the request with its manifest — never the session, owner, or conversation. The token is sent in the request body to keep it out of URLs. A `public` link requires no credentials. An `org` link requires a signed-in member of the artifact’s organization (401 without sign-in; 404 `ARTIFACT_SHARE_MEMBERS_ONLY` for non-members). Returns 404 `ARTIFACT_SHARE_NOT_FOUND` for an unknown token or unavailable revision; 410 `ARTIFACT_SHARE_REVOKED` once the link is turned off, replaced by a reset, or fixed to a single revision (which are permanently disabled); and 409 `ARTIFACTS_NOT_ENABLED` when artifacts are disabled. 429 `ARTIFACT_RATE_LIMITED` with `retry-after` when one client reads share links too fast, as on every share read. Every response carries `X-Robots-Tag: noindex` and `Cache-Control: no-store`.',
          operationId: 'readSharedArtifact',
          body: SharedArtifactBody,
          response: { 200: SharedArtifactDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await open(req, reply, req.body.token)
        if (!opened) return reply
        const { share, title, notes, revision } = opened
        const organization = await deps.repos.org.displayNameById(share.orgId)
        if (organization === null) return reply.code(404).send(notFound)
        const entry = revision.manifest.files.find((f) => f.path === revision.manifest.entry)
        return {
          artifactId: share.artifactId,
          title,
          kind: share.kind,
          audience: share.audience,
          organization: { name: organization },
          sharedAt: share.createdAt.toISOString(),
          notes,
          revision: {
            number: revision.number,
            entry: revision.manifest.entry,
            entryMediaType: entry?.mediaType ?? 'application/octet-stream',
            fileCount: revision.fileCount,
            totalBytes: revision.totalBytes,
            createdAt: revision.createdAt.toISOString(),
            manifest: revision.manifest
          }
        }
      }
    )

    r.post(
      '/artifact-shares/file',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get a signed download for a shared artifact file',
          description:
            'A short-lived signed URL for one file of the revision the link shows, named by its manifest path, served by the object store as an `application/octet-stream` attachment exactly as `getArtifactFileUrl`. Admission and status codes are those of `readSharedArtifact`; 404 `ARTIFACT_SHARE_NOT_FOUND` also when the path is not in the manifest. With `revision`, the revision the page read, 409 `ARTIFACT_SHARE_REVISION_CHANGED` once a `latest` link shows a newer one, so the page reloads instead of mixing revisions.',
          operationId: 'getSharedArtifactFileUrl',
          body: SharedArtifactFileBody,
          response: { 200: ArtifactFileUrlDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await open(req, reply, req.body.token)
        if (!opened) return reply
        if (req.body.revision !== undefined && req.body.revision !== opened.revision.number) {
          return reply.code(409).send(revisionChanged)
        }
        const file = opened.revision.manifest.files.find((f) => f.path === req.body.path)
        const get = file ? await deps.artifacts!.fileDownload(opened.revision, file.path) : null
        if (!file || !get) return reply.code(404).send(notFound)
        return { ...file, url: get.url, expiresAt: new Date(get.expiresAt).toISOString() }
      }
    )

    r.post(
      '/artifact-shares/files',
      {
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get signed downloads for several shared artifact files',
          description:
            'The batch form of `getSharedArtifactFileUrl`: one signed URL for each of 1 to 200 distinct manifest paths of the revision the link shows, in request order, each signed exactly as the single route signs it. Admission, `revision` and status codes are those of `getSharedArtifactFileUrl`; 404 `ARTIFACT_SHARE_NOT_FOUND` for the whole request when any path is not in the manifest, and 400 for an empty, oversized or repeated path list.',
          operationId: 'signSharedArtifactFileUrls',
          body: SharedArtifactFilesBody,
          response: { 200: ArtifactFileUrlListDto, 400: ErrorDto, ...READ_ROUTE_RESPONSES }
        }
      },
      async (req, reply) => {
        const opened = await open(req, reply, req.body.token)
        if (!opened) return reply
        if (req.body.revision !== undefined && req.body.revision !== opened.revision.number) {
          return reply.code(409).send(revisionChanged)
        }
        const files = await signFiles(deps.artifacts!, opened.revision, req.body.paths)
        return files ? { files } : reply.code(404).send(notFound)
      }
    )
  }
}
