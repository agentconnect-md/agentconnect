/**
 * `http/routes/skill-sources.ts` (design docs/designs/shared-skills.md §4, source-cache.md §11).
 *
 * CRUD for org-level shared-skills sources. A source records only WHERE skills
 * come from (a bounded GitHub repository/tree path, a repository address on the
 * deployment's GitLab or Gitea instance, or an anonymous HTTPS address on any other host)
 * plus its identity, optional ref, and skill filter — skill CONTENT never touches
 * the CP, which never contacts an other-host address. A GitHub source's numeric
 * identity is the CP's to resolve, not the client's: projection drops a source
 * without one, so a write that cannot bind it is refused here (issue #935).
 *
 * There is NO secret side-table (unlike MCP providers): a credentialed source
 * records only a provider-qualified repository reference. A private GitHub
 * repository needs the org GitHub App installation on its owner; a private or
 * internal GitLab project, or a private Gitea repository, needs a managed binding. The gitcred brokers
 * treat an agent's enabled credentialed sources as its read-only, repository-scoped
 * grant set, so the daemon acquires with a short-lived token rather than
 * anonymously. The definition rides INLINE on each enabling agent's
 * AgentSpec.skills, so a source change fans out to `agent/upsert` for every agent
 * that references it (§4 trade-off).
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import { Tag } from '../plugins/openapi.js'
import type { HttpDeps } from '../deps.js'
import type { AgentRecord, SkillSourceCredentialRef, SkillSourceRecord } from '../../persistence/ports.js'
import type { OrgId } from '../../domain/ids.js'
import { isGitHubSkillSource } from '@agentconnect.md/protocol'
import { NoConnection } from '../../orchestrator/outbound.js'
import { orgOf, denyViewerWrite, ctxOf } from '../rbac.js'
import { canView, canEdit, canManageSharing, type ViewCtx } from '../../authorization/policy.js'
import { resolveShareSet } from '../sharing.js'
import {
  otherHostSkillSource,
  parseSkillRef,
  parseGithubSkillRepo as parseGithubRepo
} from '../../orchestrator/skillSource.js'
import type { InstanceSkillHost, InstanceSkillRefusal, InstanceSkillResolution } from '../../codehost/skill-source.js'
import { giteaSkillHost } from '../../gitea/skill-source.js'
import { gitlabSkillHost } from '../../gitlab/skill-source.js'
import { CodeHostBindingUnavailable } from '../../persistence/errors.js'
import {
  CreateSkillSourceBody,
  UpdateSkillSourceBody,
  PreviewSkillSourceBody,
  SkillSourcePreviewDto,
  SkillSourceSkillsDto,
  SkillRegistrySearchQuery,
  SkillRegistrySearchDto,
  SkillSourceDto,
  SkillSourceListDto,
  SetSharingBody,
  ErrorDto,
  IdParam,
  type SkillSourceDtoT
} from '../dto/index.js'

/*
 * Reference-sensitive skill-source lifecycle operations serialize on the
 * (orgId, name) ADVISORY LOCK SCOPE (persistence/skill-source-lock.ts), taken
 * inside the repository transactions: the DELETE's reference scan → row drop,
 * the create-side name-capture guard, sharing flips, and every agent write
 * whose submitted enable-list references the source (the skillSources fence in
 * routes/agents.ts) each hold the scope for their check-then-write pair, so a
 * reference can neither appear under a dying source nor bind to an invisible
 * replacement — across control-plane instances (rolling updates included),
 * where the per-process promise chain this replaced could not reach.
 */

/**
 * Rewrite the owner/repo half of a source to GitHub's canonical `full_name`,
 * preserving whatever else the string carries (`.git`, `/tree/<ref>/<subdir>`).
 *
 * GitHub follows rename and transfer REDIRECTS: `GET /repos/docker/docker` answers
 * 200 with `full_name: moby/moby`. Persisting the typed slug next to the resolved
 * numeric id would then fail on the daemon, whose identity check requires
 * `full_name` to equal the configured source — the same visible-but-uninstallable
 * state this binding exists to remove, just louder. Null ⇒ the slug is not a
 * substring we can rewrite (percent-encoded owner/repo); the caller refuses the
 * write rather than store a mismatch.
 */
function canonicalizeSource(source: string, parsed: { owner: string; repo: string }, fullName: string): string | null {
  const slug = `${parsed.owner}/${parsed.repo}`
  if (slug.toLowerCase() === fullName.toLowerCase()) return source
  const at = source.toLowerCase().indexOf(slug.toLowerCase())
  return at < 0 ? null : source.slice(0, at) + fullName + source.slice(at + slug.length)
}

/** What one repo lookup can conclude. `unreachable` (GitHub down, rate limited) is
 *  retryable and must not be confused with `not-found`, which is a verdict. */
type RepoBinding =
  | {
      status: 'ok'
      repoId: bigint
      fullName: string
      /** The stored source rewritten to `fullName`; null ⇒ it names a repo that has
       *  since been renamed and the slug cannot be rewritten in place. */
      canonicalSource: string | null
      private: boolean
      defaultBranch: string
      /** Which read answered. A private repo is only ever seen through the org
       *  installation, and only that path gives the daemon a credential later. */
      via: 'installation' | 'public'
    }
  | { status: 'not-found' | 'unreachable' | 'unparseable' }

function toDto(s: SkillSourceRecord, ctx: ViewCtx): SkillSourceDtoT {
  return {
    id: s.id,
    name: s.name,
    source: s.source,
    githubRepoId: s.githubRepoId !== null ? s.githubRepoId.toString() : null,
    ref: s.ref,
    subDir: s.subDir,
    skills: s.skills,
    private: s.private,
    credential: s.credential ? { provider: s.credential.provider, repoId: s.credential.repoId.toString() } : null,
    visibility: s.visibility,
    sharedWith: s.sharedWith,
    createdBy: s.createdByUserId,
    canEdit: canEdit(s, ctx),
    canManageSharing: canManageSharing(s, ctx),
    createdAt: s.createdAt.toISOString()
  }
}

/** Parse the optional numeric github repo id carried as a string on the wire. */
function parseRepoId(raw: string | null | undefined): bigint | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  try {
    return BigInt(raw)
  } catch {
    return undefined
  }
}

export function skillSourceRoutes(deps: HttpDeps) {
  return async function skillSourceRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    // ONE lookup per write, answering everything a source write needs about the repo:
    // its rename-proof NUMERIC id (without which the row never projects onto an
    // AgentSpec — issue #935), whether it is private (then only installable through
    // the org GitHub App), and its default branch (a subdir source must pin a ref;
    // the daemon must not assume `main`). The org installation answers first when it
    // covers the owner; otherwise the anonymous public read does, which is the only
    // path for a skills.sh source.
    const resolveRepoBinding = async (orgId: OrgId, source: string): Promise<RepoBinding> => {
      const parsed = parseGithubRepo(source)
      if (!parsed) return { status: 'unparseable' }
      type Hit = { repoId: bigint; fullName: string; private: boolean; defaultBranch: string }
      const found = async (): Promise<(Hit & { via: 'installation' | 'public' }) | 'not-found' | 'unreachable'> => {
        const gh = deps.github
        if (gh) {
          const ins = await deps.repos.githubInstallation.liveByOrgAndAccount(orgId, parsed.owner)
          // An installation failure is not a verdict on a PUBLIC repo — fall through
          // to the anonymous read rather than treat the source as unbindable.
          const ref = ins ? await gh.repoRefFor(ins, parsed.owner, parsed.repo).catch(() => null) : null
          if (ref) return { ...ref, via: 'installation' }
        }
        const resolve = deps.resolvePublicRepo
        const hit = resolve ? await resolve(parsed.owner, parsed.repo) : 'unreachable'
        return typeof hit === 'string' ? hit : { ...hit, via: 'public' }
      }
      const hit = await found()
      if (typeof hit === 'string') return { status: hit }
      // Carry the CANONICAL source alongside the id: the two must agree, or the
      // daemon refuses the entry (see canonicalizeSource).
      return { status: 'ok', ...hit, canonicalSource: canonicalizeSource(source, parsed, hit.fullName) }
    }

    // A credentialed source references its CodeHostRepository (source-cache.md §5), so the catalog row converges on bind.
    const convergeCatalog = (orgId: OrgId, binding: Extract<RepoBinding, { status: 'ok' }>) =>
      deps.repos.codeHostRepository.upsert({
        orgId,
        provider: 'github',
        externalId: binding.repoId,
        displayPath: binding.fullName,
        cloneUrl: `https://github.com/${binding.fullName}`,
        defaultBranch: binding.defaultBranch
      })

    // The deployment's configured GitLab and Gitea instances; an address on any other host is admitted on syntax alone.
    const instanceHosts: InstanceSkillHost[] = [
      ...(deps.gitlab
        ? [
            gitlabSkillHost({
              api: deps.gitlab.api,
              oauth: deps.gitlab.oauth,
              bindings: deps.repos.gitlabProjectBinding
            })
          ]
        : []),
      ...(deps.gitea
        ? [
            giteaSkillHost({
              api: deps.gitea.api,
              connections: deps.gitea.connections,
              bindings: deps.repos.giteaRepositoryBinding
            })
          ]
        : [])
    ]
    const instanceHostOf = (source: string): InstanceSkillHost | undefined =>
      instanceHosts.find((host) => host.owns(source))

    // A credentialed instance source references its CodeHostRepository row like a GitHub one.
    const admitInstance = async (
      orgId: OrgId,
      host: InstanceSkillHost,
      repository: Extract<InstanceSkillResolution, { status: 'ok' }>
    ): Promise<{ source: string; githubRepoId: null; credential: SkillSourceCredentialRef | null }> => {
      const { credential } = repository
      if (credential) {
        await deps.repos.codeHostRepository.upsert({
          orgId,
          provider: host.provider,
          externalId: credential.repoId,
          displayPath: repository.path,
          ...(credential.cloneUrl ? { cloneUrl: credential.cloneUrl } : {}),
          ...(repository.defaultBranch ? { defaultBranch: repository.defaultBranch } : {})
        })
      }
      return {
        source: repository.source,
        githubRepoId: null,
        credential: credential ? { provider: host.provider, repoId: credential.repoId } : null
      }
    }

    // Enabling a credentialed GitLab source makes each referrer a project consumer (§7.2), so a changed reference re-converges both projects.
    const convergeGitlabConsumers = (
      orgId: OrgId,
      before: SkillSourceCredentialRef | null,
      after: SkillSourceCredentialRef | null
    ): void => {
      const gitlab = deps.gitlab
      if (!gitlab) return
      if (before?.provider === 'gitlab' && after?.provider === 'gitlab' && before.repoId === after.repoId) return
      // Destination first, then source, so a shared account keeps a live membership and is never retired mid-move.
      const ids = [after, before].flatMap((ref) => (ref?.provider === 'gitlab' ? [ref.repoId] : []))
      void (async () => {
        for (const id of ids) {
          await gitlab.provisioner
            .convergeProject(orgId, id)
            .catch((err: unknown) =>
              app.log.warn({ err, projectId: String(id) }, 'skill source: gitlab converge failed')
            )
        }
      })()
    }

    const rejectInstance = (reply: FastifyReply, host: InstanceSkillHost, status: InstanceSkillRefusal) =>
      status === 'unreachable'
        ? reply.code(503).send({ error: 'Service Unavailable', statusCode: 503, message: host.refusals[status] })
        : reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: host.refusals[status] })

    // The removal fence refused the write: its managed repository was unbound while it was in flight.
    const bindingGone = (e: unknown): { error: string; statusCode: number; message: string } => {
      if (!(e instanceof CodeHostBindingUnavailable)) throw e
      return { error: 'Conflict', statusCode: 409, message: e.message }
    }

    // A private repository is installable only through the org GitHub App: that
    // installation is what the gitcred broker mints the daemon's read token from.
    // Seeing `private: true` from any other read (a test double, or a future
    // anonymous path) would persist a row the daemon can never acquire.
    const privateWithoutInstallation = (binding: RepoBinding): boolean =>
      binding.status === 'ok' && binding.private && binding.via !== 'installation'

    // Reject rather than persist a source whose identity we could not establish: an
    // unbound row looks enabled in the console but is silently dropped from every
    // projection, so it can never install anything (#935).
    const rejectUnbound = (reply: FastifyReply, binding: RepoBinding) =>
      binding.status === 'unreachable'
        ? reply.code(503).send(bindingUnavailable)
        : reply.code(400).send(binding.status === 'not-found' ? repoNotFound : unsupportedSource)

    // Re-inline a source's definition onto every agent that enables it and push
    // the refreshed spec. Best-effort per agent (the register/ok roster is the
    // reconnect backstop), mirroring the agents route's replicateUpsert.
    const fanOutToReferrers = async (orgId: OrgId, sourceName: string): Promise<void> => {
      const agents = await deps.repos.agent.list(orgId)
      const referrers = agents.filter((a) => a.skills.some((ref) => parseSkillRef(ref).source === sourceName))
      for (const a of referrers) await replicate(a)
    }

    const replicate = (agent: AgentRecord): Promise<void> =>
      deps.agentDelivery.upsert(agent, (err, daemonId) => {
        if (err instanceof NoConnection) {
          app.log.debug({ agentId: agent.id, daemonId }, 'skill fan-out: daemon offline')
        } else {
          app.log.warn(
            { err, agentId: agent.id, daemonId },
            'skill fan-out agent/upsert failed (backstop: reconnect roster)'
          )
        }
      })

    r.get(
      '/skill-sources',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'List skill sources',
          description:
            'Every shared-skills source in the active organization (metadata only; content stays daemon-side).',
          operationId: 'listSkillSources',
          response: { 200: SkillSourceListDto }
        }
      },
      async (req) => {
        const ctx = ctxOf(req)
        const rows = await deps.repos.skillSource.listForOrg(orgOf(req), ctx)
        return rows.map((s) => toDto(s, ctx))
      }
    )

    // Search the public skills.sh index (the same index `npx skills find` reads) so
    // the console can install a skill BY NAME instead of hand-typing a repo. Pure
    // discovery: nothing is persisted here and the picked hit still goes through
    // POST /skill-sources. Declared before `/:id` for reading order only — the
    // static `registry` segment already outranks the parametric one in the router,
    // and no source id is ever the literal "registry".
    r.get(
      '/skill-sources/registry/search',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Search the skills.sh registry',
          description:
            'Look up installable skills by name in the public skills.sh index. Each hit carries the `owner/repo` source plus the skill directory name, ready to be registered with POST /skill-sources. Discovery only — nothing is persisted, and `reachable:false` (empty list) means the index could not be read rather than that nothing matched.',
          operationId: 'searchSkillRegistry',
          querystring: SkillRegistrySearchQuery,
          response: { 200: SkillRegistrySearchDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        // Registering a source is a write, so the discovery that feeds it follows the
        // same gate as the GitHub import preview: viewers don't get the search.
        if (denyViewerWrite(req, reply)) return
        const search = deps.searchSkillRegistry
        if (!search) return { reachable: false, skills: [] }
        const result = await search(req.query.q, {
          ...(req.query.owner ? { owner: req.query.owner } : {}),
          limit: req.query.limit
        })
        return result.status === 'ok' ? { reachable: true, skills: result.skills } : { reachable: false, skills: [] }
      }
    )

    r.get(
      '/skill-sources/:id',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Get a skill source',
          description: "Fetch a single skill source by id (scoped to the caller's org; a cross-org id reads as 404).",
          operationId: 'getSkillSource',
          params: IdParam,
          response: { 200: SkillSourceDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const s = await deps.repos.skillSource.get(orgOf(req), req.params.id)
        if (!s || !canView(s, ctxOf(req))) return notFound(reply)
        return toDto(s, ctxOf(req))
      }
    )

    r.get(
      '/skill-sources/:id/skills',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'List a skill source’s skills',
          description:
            'Best-effort scan of the source repo for its SKILL.md manifest, for the per-agent skill picker. GitHub sources are scanned through an App installation; sources on the deployment’s GitLab or Gitea instance through its API (anonymously for a public repository, through the managed binding’s connection for a private one). A source on any other host is never read by the control plane and always answers resolvable:false. Returns resolvable:false + an empty list when the source cannot be scanned (the UI then offers whole-source enablement only).',
          operationId: 'listSkillSourceSkills',
          params: IdParam,
          response: { 200: SkillSourceSkillsDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const s = await deps.repos.skillSource.get(orgOf(req), req.params.id)
        if (!s || !canView(s, ctxOf(req))) return notFound(reply)
        // Never offer skills the resolver would later drop (`resolveAgentSkillEntries` intersects with s.skills).
        const allowed = s.skills.length > 0 ? new Set(s.skills) : null
        const filtered = (skills: Array<{ name: string; dirPath: string }>) =>
          allowed ? skills.filter((sk) => allowed.has(sk.name)) : skills
        const host = instanceHostOf(s.source)
        if (host) {
          const repoId = s.credential?.provider === host.provider ? s.credential.repoId : null
          return host.scan(orgOf(req), { source: s.source, repoId }, s.ref ?? undefined, s.subDir ?? undefined).then(
            (scan) => ({ resolvable: true, skills: filtered(scan.skills) }),
            () => ({ resolvable: false, skills: [] })
          )
        }
        const gh = deps.github
        const parsed = parseGithubRepo(s.source)
        if (!gh || !parsed) return { resolvable: false, skills: [] }
        const ins = await deps.repos.githubInstallation.liveByOrgAndAccount(orgOf(req), parsed.owner)
        if (!ins) return { resolvable: false, skills: [] }
        try {
          // Scan the SAME ref/subdir composeSource installs from, so the manifest
          // reflects the source's actual scope.
          const scan = await gh.scanSkillSource(
            ins,
            parsed.owner,
            parsed.repo,
            s.ref ?? parsed.ref,
            s.subDir ?? parsed.subDir
          )
          return { resolvable: true, skills: filtered(scan.skills) }
        } catch {
          return { resolvable: false, skills: [] }
        }
      }
    )

    r.post(
      '/skill-sources/preview',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Preview a skill source',
          description:
            'Best-effort scan of a repo for the import dialog: branch + tag choices and the SKILL.md manifest, with `resolvable` saying whether the control plane read the repository at all. A GitHub repo is named by installation, owner, and repo and needs a GitHub App installation reachable by the caller; a repository on the deployment’s GitLab or Gitea instance is named by its `source` address and is read anonymously when public, or through its managed binding when private (400 when it is private and unmanaged, 503 while the host is unreachable). A `source` on any other HTTPS host is never contacted: it answers `resolvable:false` with empty branch, tag and skill lists, so the client offers whole-source enablement or a manually typed skill filter. A failed GitLab or Gitea scan also answers `resolvable:false`; an empty skill list from a successful scan means install all.',
          operationId: 'previewSkillSource',
          body: PreviewSkillSourceBody,
          response: { 200: SkillSourcePreviewDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const body = req.body
        if ('source' in body) {
          const host = instanceHostOf(body.source)
          // Another host is never contacted (source-cache.md §11): the client enables the whole source or types a filter.
          if (!host) return otherHostSkillSource(body.source) !== null ? unresolvablePreview() : notFound(reply)
          const repository = await host.resolve(orgOf(req), body.source)
          if (repository.status !== 'ok') return rejectInstance(reply, host, repository.status)
          const target = { source: repository.source, repoId: repository.credential?.repoId ?? null }
          return host.scan(orgOf(req), target, body.ref, body.subDir).then(
            (scan) => ({ resolvable: true, ...scan }),
            () => unresolvablePreview()
          )
        }
        const gh = deps.github
        if (!gh) return notFound(reply) // github-app feature off — no scan possible
        const ins = await deps.repos.githubInstallation.get(orgOf(req), body.installationId)
        if (!ins || ins.revokedAt) return notFound(reply)
        const [branches, scan] = await Promise.all([
          gh.listBranches(ins, body.owner, body.repo).catch(() => [] as string[]),
          gh.scanSkillSource(ins, body.owner, body.repo, body.ref)
        ])
        return { resolvable: true, branches, tags: scan.tags, skills: scan.skills }
      }
    )

    r.post(
      '/skill-sources',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Register a skill source',
          description:
            'Register an org-level skill source: a GitHub repository, a repository on the deployment’s GitLab or Gitea instance named by its HTTPS address with ref and subDir separate, or a public repository on any other host named by its HTTPS address. An other-host source is admitted on syntax alone and is always anonymous: the control plane never contacts it, so a subDir there needs an explicit ref, and whether it installs is learned when a daemon acquires it under its operator’s Git-origin policy. A public GitLab project is acquired anonymously; a private or internal one must be a managed GitLab project, and the row then records its numeric project id as the credential daemons acquire through. A Gitea repository follows the same rule: a private one must be a managed Gitea repository and is recorded by its numeric repository id. For GitHub, the numeric repository identity is resolved server-side (org installation first, then a public read), so no client needs to know it; `githubRepoId` in the body only overrides that lookup. A private repository is accepted when the org GitHub App installation covers its owner: the row is marked `private` and daemons acquire it with a read-only installation token minted for every agent that enables the source. A repository that cannot be identified is rejected — 400 when GitHub says it does not exist, 503 while GitHub is unreachable — rather than persisted as a row the projection would silently drop. The daemon acquires a bounded local snapshot; the remote source is never passed to the CLI. `skills` empty ⇒ install every skill the snapshot exposes. Rejected with 409 while any agent already enables skills under the requested source name — agents bind by name, so a new source must not silently capture existing selections.',
          operationId: 'createSkillSource',
          body: CreateSkillSourceBody,
          response: {
            201: SkillSourceDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const sharedWith =
          req.body.visibility === 'restricted' && req.body.sharedWith
            ? await resolveShareSet(deps.repos.user, orgOf(req), req.body.sharedWith)
            : undefined
        let admitted: { source: string; githubRepoId: bigint | null; credential: SkillSourceCredentialRef | null }
        let defaultBranch: string | undefined
        const host = instanceHostOf(req.body.source)
        if (host) {
          if (req.body.githubRepoId !== undefined) return reply.code(400).send(githubIdOffGitHub)
          const repository = await host.resolve(orgOf(req), req.body.source)
          if (repository.status !== 'ok') return rejectInstance(reply, host, repository.status)
          defaultBranch = repository.defaultBranch
          admitted = await admitInstance(orgOf(req), host, repository)
        } else if (!isGitHubSkillSource(req.body.source)) {
          if (req.body.githubRepoId !== undefined) return reply.code(400).send(githubIdOffGitHub)
          const source = otherHostSkillSource(req.body.source)
          if (source === null) return reply.code(400).send(unsupportedSource)
          admitted = { source, githubRepoId: null, credential: null }
        } else {
          const binding = await resolveRepoBinding(orgOf(req), req.body.source)
          if (privateWithoutInstallation(binding)) return reply.code(400).send(privateNeedsInstallation)
          // Bind the numeric identity server-side; a client-supplied id still wins, but no client has to know it (#935).
          const repoId = parseRepoId(req.body.githubRepoId) ?? (binding.status === 'ok' ? binding.repoId : undefined)
          if (repoId === undefined) return rejectUnbound(reply, binding)
          // Store the slug GitHub redirected us to: the daemon requires it to agree with the id.
          const source =
            binding.status === 'ok' && repoId === binding.repoId ? binding.canonicalSource : req.body.source
          if (source === null) return reply.code(400).send(renamedRepo)
          // Credentialed only from the read that bound the id; a client cannot declare a repo private.
          const credentialed = binding.status === 'ok' && repoId === binding.repoId && binding.private
          if (credentialed) await convergeCatalog(orgOf(req), binding)
          defaultBranch = binding.status === 'ok' ? binding.defaultBranch : undefined
          admitted = { source, githubRepoId: repoId, credential: credentialed ? { provider: 'github', repoId } : null }
        }
        const ref = req.body.ref ?? (req.body.subDir ? defaultBranch : undefined)
        // A subdir source needs a ref; reject rather than let the daemon assume `main`.
        if (req.body.subDir && !ref) return reply.code(400).send(subdirNeedsRef)
        // Name-capture guard: agents bind by NAME, so the repo refuses (null) while one already enables this name, under the (orgId, name) scope.
        let created: SkillSourceRecord | null
        try {
          created = await deps.repos.skillSource.create({
            orgId: orgOf(req),
            name: req.body.name,
            source: admitted.source,
            githubRepoId: admitted.githubRepoId,
            ...(ref !== undefined ? { ref } : {}),
            ...(req.body.subDir !== undefined ? { subDir: req.body.subDir } : {}),
            skills: req.body.skills,
            credential: admitted.credential,
            ...(req.body.visibility ? { visibility: req.body.visibility } : {}),
            ...(sharedWith ? { sharedWith } : {}),
            ...(req.principal ? { createdByUserId: req.principal.userId } : {})
          })
        } catch (e) {
          return reply.code(409).send(bindingGone(e))
        }
        if (!created) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message:
              'an agent already enables skills from a source with this name; unselect it there first or pick another name'
          })
        }
        return reply.code(201).send(toDto(created, ctxOf(req)))
      }
    )

    r.patch(
      '/skill-sources/:id',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Update a skill source',
          description:
            'Edit a source’s source string, ref, subdir, or skill filter. `skills` replaces the stored filter wholesale. Name is immutable (agents bind by name; recreate to rename). Changes re-push every agent that enables this source. The numeric repository identity is re-resolved when the source changes or the row never had one — which is how a historical unbound row is repaired — and clearing it is refused, since an unbound source can never install. A GitLab or Gitea source is re-resolved on every edit, so its credential follows the repository’s current visibility; an unchanged one keeps its stored identity while the host is unreachable, and is refused with 400 when a different repository now answers at its address. An other-host source is re-admitted on syntax alone, without any network read.',
          operationId: 'updateSkillSource',
          params: IdParam,
          body: UpdateSkillSourceBody,
          response: {
            200: SkillSourceDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const existing = await deps.repos.skillSource.get(orgOf(req), req.params.id)
        if (!existing || !canView(existing, ctxOf(req))) return notFound(reply)
        if (req.body.githubRepoId === null) return reply.code(400).send(unbindNotAllowed)
        const effSource = req.body.source ?? existing.source
        const rebind = req.body.source !== undefined && req.body.source !== existing.source
        let admitted: { source: string; githubRepoId: bigint | null; credential: SkillSourceCredentialRef | null }
        let defaultBranch: string | undefined
        const host = instanceHostOf(effSource)
        if (host) {
          if (req.body.githubRepoId !== undefined) return reply.code(400).send(githubIdOffGitHub)
          const repository = await host.resolve(orgOf(req), effSource)
          if (repository.status === 'ok') {
            // An unchanged address must still name the recorded repository: a replacement there never inherits the source.
            const recorded = existing.credential?.provider === host.provider ? existing.credential.repoId : null
            if (!rebind && recorded !== null && recorded !== repository.repoId) {
              return reply.code(400).send(replacedRepo)
            }
            defaultBranch = repository.defaultBranch
            admitted = await admitInstance(orgOf(req), host, repository)
          } else if (repository.status === 'unreachable' && !rebind && existing.githubRepoId === null) {
            // An unchanged source keeps its stored identity while its host is unreachable, as a bound GitHub row does.
            admitted = { source: existing.source, githubRepoId: null, credential: existing.credential }
          } else {
            return rejectInstance(reply, host, repository.status)
          }
        } else if (!isGitHubSkillSource(effSource)) {
          if (req.body.githubRepoId !== undefined) return reply.code(400).send(githubIdOffGitHub)
          const source = otherHostSkillSource(effSource)
          if (source === null) return reply.code(400).send(unsupportedSource)
          // An unchanged source keeps a credential stored while the deployment's GitLab or Gitea seam is off.
          admitted = { source, githubRepoId: null, credential: rebind ? null : existing.credential }
        } else {
          const binding = await resolveRepoBinding(orgOf(req), effSource)
          // Same installation guard as create, on the EFFECTIVE source.
          if (privateWithoutInstallation(binding)) return reply.code(400).send(privateNeedsInstallation)
          // Re-bind on a changed source or a historical unbound row (#935); an unchanged bound row survives GitHub being unreachable.
          const repoId =
            parseRepoId(req.body.githubRepoId) ??
            (rebind || existing.githubRepoId === null
              ? binding.status === 'ok'
                ? binding.repoId
                : undefined
              : existing.githubRepoId)
          if (repoId === undefined) return rejectUnbound(reply, binding)
          // Persist the canonical slug whenever this write bound the id, including a back-fill of a moved repo.
          const bound = binding.status === 'ok' && repoId === binding.repoId
          const canonicalSource = bound ? binding.canonicalSource : effSource
          if (canonicalSource === null) return reply.code(400).send(renamedRepo)
          // A write that bound the id refreshes visibility from that read; unreachable GitHub keeps the stored credential.
          const credentialed = bound ? binding.private : existing.credential?.provider === 'github'
          if (bound && binding.private) await convergeCatalog(orgOf(req), binding)
          defaultBranch = binding.status === 'ok' ? binding.defaultBranch : undefined
          admitted = {
            source: canonicalSource,
            githubRepoId: repoId,
            credential: credentialed ? { provider: 'github', repoId } : null
          }
        }
        // Only resolve a default branch when the EFFECTIVE ref is absent, so a `skills`-only edit keeps a pinned ref.
        const refTouched = req.body.ref !== undefined
        const currentRef = refTouched ? (req.body.ref ?? undefined) : (existing.ref ?? undefined)
        const effSubDir =
          req.body.subDir === undefined ? (existing.subDir ?? undefined) : (req.body.subDir ?? undefined)
        const resolvedRef = currentRef ?? (effSubDir ? defaultBranch : undefined)
        // A subdir source needs a ref; reject rather than let the daemon assume `main`.
        if (effSubDir && !resolvedRef) return reply.code(400).send(subdirNeedsRef)
        let source: SkillSourceRecord
        try {
          source = await deps.repos.skillSource.update(orgOf(req), existing.id, {
            ...(admitted.source !== existing.source ? { source: admitted.source } : {}),
            githubRepoId: admitted.githubRepoId,
            ...(resolvedRef !== undefined
              ? { ref: resolvedRef }
              : refTouched && req.body.ref === null
                ? { ref: null }
                : {}),
            ...(req.body.subDir !== undefined ? { subDir: req.body.subDir } : {}),
            ...(req.body.skills !== undefined ? { skills: req.body.skills } : {}),
            credential: admitted.credential
          })
        } catch (e) {
          return reply.code(409).send(bindingGone(e))
        }
        convergeGitlabConsumers(orgOf(req), existing.credential, source.credential)
        await fanOutToReferrers(orgOf(req), source.name)
        return toDto(source, ctxOf(req))
      }
    )

    r.put(
      '/skill-sources/:id/sharing',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Set skill source sharing',
          description:
            'Set a skill source’s visibility (Everyone vs Selected) and complete Selected audience. Requires edit rights; Selected must retain at least one current organization member, and sharedWith is intersected with current membership.',
          operationId: 'setSkillSourceSharing',
          params: IdParam,
          body: SetSharingBody,
          response: { 200: SkillSourceDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const existing = await deps.repos.skillSource.get(orgOf(req), req.params.id)
        if (!existing || !canView(existing, ctxOf(req))) return notFound(reply)
        if (!canManageSharing(existing, ctxOf(req))) {
          return reply.code(403).send({ error: 'Forbidden', statusCode: 403, message: 'cannot change sharing' })
        }
        const sharedWith = await resolveShareSet(deps.repos.user, orgOf(req), req.body.sharedWith)
        // The repo writes under the (orgId, name) advisory scope: agent
        // enable-list writes authorize against source visibility inside the same
        // scope (routes/agents.ts), so this flip cannot land between their check
        // and their commit.
        const source = await deps.repos.skillSource.setSharing(
          orgOf(req),
          existing.id,
          {
            visibility: req.body.visibility,
            sharedWith
          },
          req.principal?.userId
        )
        return toDto(source, ctxOf(req))
      }
    )

    r.delete(
      '/skill-sources/:id',
      {
        schema: {
          tags: [Tag.Skills],
          summary: 'Delete a skill source',
          description:
            'Delete a skill source. Rejected with 409 while any agent still enables it — unselect it from those agents first.',
          operationId: 'deleteSkillSource',
          params: IdParam,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const existing = await deps.repos.skillSource.get(orgOf(req), req.params.id)
        if (!existing || !canView(existing, ctxOf(req))) return notFound(reply)
        // Agents bind a source by NAME (their enable-refs), so deleting while
        // referenced would leave dangling selectors that silently re-bind to any
        // future source recreated under the same name. The repo runs the
        // reference scan and the row drop in one transaction under the
        // (orgId, name) advisory scope, which agent enable-list writes and
        // same-name creates take too (the skillSources fence in routes/agents.ts,
        // the create guard above): a concurrent enable cannot slip a reference in
        // between the scan and the drop — it either commits first (we 409) or
        // serializes after the drop (its in-scope visibility check then refuses
        // the now-unknown name, and the create guard keeps the name uncapturable
        // while referenced).
        const outcome = await deps.repos.skillSource.delete(orgOf(req), existing.id)
        if (outcome === 'referenced') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'skill source is still enabled by one or more agents; unselect it there first'
          })
        }
        return reply.code(204).send(null)
      }
    )
  }
}

function notFound(reply: FastifyReply) {
  return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'skill source not found' })
}

const subdirNeedsRef = {
  error: 'Bad Request',
  statusCode: 400,
  message:
    'a subdir skill source needs a ref; provide one, or ensure the org GitHub App can reach the repo (a source on another host always needs one)'
}

/** What the preview answers for a source the control plane does not read. */
function unresolvablePreview() {
  return {
    resolvable: false,
    branches: [] as string[],
    tags: [] as string[],
    skills: [] as Array<{ name: string; dirPath: string }>
  }
}

const privateNeedsInstallation = {
  error: 'Bad Request',
  statusCode: 400,
  message:
    'private skill sources are installed through the org GitHub App — install it on the repository owner (with access to this repository) first'
}

const repoNotFound = {
  error: 'Bad Request',
  statusCode: 400,
  message:
    'no such GitHub repository (or a private one the org GitHub App cannot see) — a source that cannot be identified can never install'
}

const unsupportedSource = {
  error: 'Bad Request',
  statusCode: 400,
  message: 'source must name a GitHub repository or an HTTPS Git address'
}

const githubIdOffGitHub = {
  error: 'Bad Request',
  statusCode: 400,
  message: 'githubRepoId applies only to a GitHub source'
}

const bindingUnavailable = {
  error: 'Service Unavailable',
  statusCode: 503,
  message: 'could not reach GitHub to identify the repository — retry shortly'
}

const replacedRepo = {
  error: 'Bad Request',
  statusCode: 400,
  message:
    'a different repository is now at this address; point the source at the original repository’s current address, or register a new source'
}

const renamedRepo = {
  error: 'Bad Request',
  statusCode: 400,
  message: 'the repository has been renamed or transferred; register it under its current owner/repository name'
}

/** An explicit `githubRepoId: null` asks for exactly the state #935 is about. */
const unbindNotAllowed = {
  error: 'Bad Request',
  statusCode: 400,
  message: 'githubRepoId cannot be cleared — an unbound source is never installable'
}
