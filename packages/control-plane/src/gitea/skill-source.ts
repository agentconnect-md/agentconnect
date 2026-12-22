/**
 * Gitea skill-source admission and preview (source-cache.md §11): a repository on the deployment's
 * Gitea instance is admitted as a plain HTTPS address, anonymous when public and credentialed by its
 * numeric id when it is a managed private repository, read as the organization's bot.
 */
import {
  instanceCloneUrl,
  skillPathsUnder,
  type InstanceSkillHost,
  type InstanceSkillResolution
} from '../codehost/skill-source.js'
import { gitlabManagedProjectPath } from '../domain/git-host.js'
import { pickSkillLayout } from '../github/service.js'
import type { GiteaRepositoryBindingRecord, GiteaRepositoryBindingRepo } from '../persistence/ports.js'
import {
  GiteaApiError,
  giteaPublicRepository,
  giteaRepositoryBlobPaths,
  giteaRepositoryById,
  giteaRepositoryRefNames,
  splitGiteaRepoPath,
  type GiteaApiClient
} from './api.js'
import { GiteaConnectDenied, type GiteaConnectionService } from './connection.service.js'

export interface GiteaSkillSourceDeps {
  api: GiteaApiClient
  connections: Pick<GiteaConnectionService, 'withToken'>
  bindings: Pick<GiteaRepositoryBindingRepo, 'byRepoPath' | 'byRepo'>
}

/** The bot token of a managed repository, or null while its connection cannot serve one. */
async function bindingToken(deps: GiteaSkillSourceDeps, binding: GiteaRepositoryBindingRecord): Promise<string | null> {
  try {
    return await deps.connections.withToken(binding.orgId, binding.connectionId)
  } catch (e) {
    if (e instanceof GiteaConnectDenied) return null
    throw e
  }
}

async function resolveRepository(
  deps: GiteaSkillSourceDeps,
  orgId: string,
  path: string
): Promise<InstanceSkillResolution> {
  const split = splitGiteaRepoPath(path)
  if (!split) return { status: 'subpath' }
  const ok = (
    repoId: bigint,
    fullName: string,
    defaultBranch: string | undefined,
    credential: { cloneUrl?: string } | null
  ): InstanceSkillResolution => ({
    status: 'ok',
    repoId,
    path: fullName,
    source: `${deps.api.baseUrl}/${fullName}`,
    ...(defaultBranch ? { defaultBranch } : {}),
    credential: credential && { repoId, ...credential }
  })
  try {
    // An anonymous read answers only for a public repository, which then acquires anonymously.
    const pub = await giteaPublicRepository(split.owner, split.repo, deps.api)
    if (pub) return ok(BigInt(pub.id), pub.full_name, pub.default_branch, null)
    const binding = await deps.bindings.byRepoPath(orgId, path)
    if (!binding || binding.state === 'cleanup_pending') return { status: 'needs-binding' }
    const token = await bindingToken(deps, binding)
    // Without a usable token the binding's own converged facts stand in for a fresh read.
    if (token === null) return ok(binding.repoId, binding.repoPath, binding.defaultBranch ?? undefined, {})
    const repo = await giteaRepositoryById(token, binding.repoId, deps.api)
    if (!repo) return { status: 'not-found' }
    const cloneUrl = instanceCloneUrl(repo.clone_url)
    return ok(binding.repoId, repo.full_name, repo.default_branch, cloneUrl ? { cloneUrl } : {})
  } catch (e) {
    if (e instanceof GiteaApiError) return { status: 'unreachable' }
    throw e
  }
}

/** Gitea behind the instance skill-host seam. */
export function giteaSkillHost(deps: GiteaSkillSourceDeps): InstanceSkillHost {
  // The same host+prefix path rule GitLab uses; a Gitea path has exactly two segments.
  const pathOf = (source: string): string | null => gitlabManagedProjectPath(source, deps.api.baseUrl)
  return {
    provider: 'gitea',
    owns: (source) => pathOf(source) !== null,
    resolve: async (orgId, source) => {
      const path = pathOf(source)
      return path === null ? { status: 'not-found' } : resolveRepository(deps, orgId, path)
    },
    scan: async (orgId, target, ref, subDir) => {
      let token: string | null = null
      let path = pathOf(target.source)
      if (target.repoId !== null) {
        const binding = await deps.bindings.byRepo(orgId, target.repoId)
        if (!binding || binding.state === 'cleanup_pending') throw new Error('the repository is not managed here')
        token = await bindingToken(deps, binding)
        if (token === null) throw new Error('no Gitea connection can read the repository')
        // By id, so a replacement at the recorded path is never read.
        path = (await giteaRepositoryById(token, target.repoId, deps.api))?.full_name ?? null
      }
      const split = path === null ? null : splitGiteaRepoPath(path)
      if (!split) throw new Error('the source names no Gitea repository')
      const [branches, tags, paths] = await Promise.all([
        giteaRepositoryRefNames(token, split.owner, split.repo, 'branches', deps.api).catch(() => [] as string[]),
        giteaRepositoryRefNames(token, split.owner, split.repo, 'tags', deps.api).catch(() => [] as string[]),
        giteaRepositoryBlobPaths(token, split.owner, split.repo, ref, deps.api)
      ])
      return { branches, tags, skills: pickSkillLayout(skillPathsUnder(paths, subDir)) }
    },
    refusals: {
      subpath: 'a Gitea skill source is the repository address; set the ref and subdirectory separately',
      'needs-binding':
        'no public Gitea repository at that address; a private one is read through a managed repository — add it to the organization first',
      'not-found': "the organization's Gitea connection cannot see that repository",
      unreachable: 'could not reach Gitea to identify the repository — retry shortly'
    }
  }
}
