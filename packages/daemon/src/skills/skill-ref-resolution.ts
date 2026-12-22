// Which resolver plans a tracking Git skill ref (source-cache.md §5): credentialed per agent, anonymous shared.
import {
  AgentSkillEntry as AgentSkillEntrySchema,
  skillSourceCredential,
  type AgentSkillEntry
} from '@agentconnect.md/protocol'
import type { CodeHostSpecHosts } from '../codehost/credentials.js'
import type { CodeHostRefResolver } from '../codehost/ref-resolver.js'
import { normalizeSkillRef, type CodeHostRepositoryRef, type ResolveRefResult } from '../codehost/repository.js'
import type { GitSkillRefTracker } from './git-skill-ref-tracker.js'
import {
  instanceSkillHost,
  instanceSkillIdentity,
  instanceSkillRepository,
  type InstanceSkillRepository
} from './instance-skill-source.js'
import { gitSkillRepositoryPath, isPinnedGitSkillRef, resolveBoundedGitSkillSource } from './skill-git-source.js'

/** A Source read with a CP-minted credential: its `credential`, or the legacy `private` flag an older CP sends alone. */
export function isCredentialedSkillSource(entry: { credential?: unknown; private?: boolean }): boolean {
  return skillSourceCredential(entry) !== undefined
}

/** The credentialed repository a skill entry names, with the host fields it is read on: a GitHub source by id, a GitLab project or Gitea repository on its instance. */
export function skillSourceRepository(
  entry: AgentSkillEntry,
  specHosts: CodeHostSpecHosts = {}
): { repository: CodeHostRepositoryRef; hosts: CodeHostSpecHosts } | undefined {
  if (instanceSkillIdentity(skillSourceCredential(entry))) {
    let repository: InstanceSkillRepository | undefined
    try {
      repository = instanceSkillRepository(entry, resolveBoundedGitSkillSource(entry).cloneUrl, specHosts)
    } catch {
      return undefined
    }
    return repository && { repository, hosts: instanceSkillHost(repository.provider).hosts(repository.baseUrl) }
  }
  const path = gitSkillRepositoryPath(entry)
  if (path === undefined || entry.githubRepoId === undefined) return undefined
  return {
    repository: {
      provider: 'github',
      externalId: entry.githubRepoId,
      cloneUrl: resolveBoundedGitSkillSource(entry).cloneUrl,
      path
    },
    hosts: {}
  }
}

/** The GitLab projects and Gitea repositories an agent's private skill sources name, each once, as the credential proxy serves them. */
export function privateInstanceSkillRepositories(
  skills: readonly unknown[],
  specHosts: CodeHostSpecHosts
): InstanceSkillRepository[] {
  const repositories = new Map<string, InstanceSkillRepository>()
  for (const value of skills) {
    const parsed = AgentSkillEntrySchema.safeParse(value)
    if (!parsed.success || !instanceSkillIdentity(skillSourceCredential(parsed.data))) continue
    const found = skillSourceRepository(parsed.data, specHosts)?.repository as InstanceSkillRepository | undefined
    const key = found && `${found.provider}:${found.externalId}`
    if (found && key && !repositories.has(key)) repositories.set(key, found)
  }
  return [...repositories.values()]
}

/** One agent's own answer for a credentialed skill Source, read with a token scoped to that repository. */
export async function resolveCredentialedSkillRef(
  resolver: Pick<CodeHostRefResolver, 'resolveRef'>,
  entry: AgentSkillEntry,
  agentId: string,
  specHosts?: CodeHostSpecHosts
): Promise<ResolveRefResult> {
  const named = skillSourceRepository(entry, specHosts)
  if (!named) return { ok: false, reason: 'unavailable', detail: 'invalid_source', checkedAt: Date.now() }
  const { repository, hosts } = named
  const candidates = normalizeSkillRef(resolveBoundedGitSkillSource(entry).ref)
  let result: ResolveRefResult | undefined
  for (const ref of candidates) {
    result = await resolver.resolveRef({ agentId, repository, ref, hosts, tokenScope: 'repository' })
    // Only a missing ref falls through: a bare name that is no branch may still be a tag.
    if (result.ok || result.reason !== 'ref_not_found') return result
  }
  return result!
}

export interface SkillRefResolutionDeps {
  anonymous: Pick<GitSkillRefTracker, 'resolve' | 'resolveTracked'>
  credentialed: Pick<CodeHostRefResolver, 'resolveRef'>
  /** The code-host instances the agent's replicated spec names. */
  hostsOf?: (agentId: string) => CodeHostSpecHosts
}

/** A Git skill Source's resolution as the in-pod plan uses it: the daemon's planned commit, the full ref it followed, and who vouched. */
export type SkillRefPlan =
  | {
      ok: true
      commit: string
      /** The full `refs/heads/*` or `refs/tags/*` name, when the resolution knows it; absent for a pinned SHA. */
      ref?: string
      pinned: boolean
      /** `resolveRef` succeeded for THIS agent: the only authority a `cred` cache read may rest on (source-cache.md §5). */
      credentialed: boolean
    }
  | { ok: false }

/** Resolve a Git skill Source for an in-pod plan: pinned as given, credentialed per agent, anonymous through the shared check. */
export function createSkillRefPlanResolution(
  deps: SkillRefResolutionDeps,
  // Only a cache key needs the anonymous ref's name; a commit-only caller never spends the listing.
  opts: { nameAnonymousRef?: boolean } = {}
): (entry: AgentSkillEntry, agentId: string) => Promise<SkillRefPlan> {
  const nameAnonymousRef = opts.nameAnonymousRef ?? true
  return async (entry, agentId) => {
    let pinned: boolean
    try {
      pinned = isPinnedGitSkillRef(entry)
    } catch {
      return { ok: false }
    }
    if (pinned) {
      return { ok: true, commit: resolveBoundedGitSkillSource(entry).ref!.toLowerCase(), pinned, credentialed: false }
    }
    if (!isCredentialedSkillSource(entry)) {
      const tracked = nameAnonymousRef
        ? await deps.anonymous.resolveTracked(entry)
        : await deps.anonymous.resolve(entry).then((commit) => (commit === null ? null : { commit, ref: undefined }))
      if (tracked === null) return { ok: false }
      const { commit, ref } = tracked
      return { ok: true, commit, ...(ref ? { ref } : {}), pinned, credentialed: false }
    }
    const result = await resolveCredentialedSkillRef(deps.credentialed, entry, agentId, deps.hostsOf?.(agentId))
    if (!result.ok) return { ok: false }
    return { ok: true, commit: result.commit, ...(result.ref ? { ref: result.ref } : {}), pinned, credentialed: true }
  }
}

/** The planned commit for a tracking skill ref, or null when unknown (the installed commit then stands). */
export function createSkillRefResolution(
  deps: SkillRefResolutionDeps
): (entry: AgentSkillEntry, agentId: string) => Promise<string | null> {
  const plan = createSkillRefPlanResolution(deps, { nameAnonymousRef: false })
  return async (entry, agentId) => {
    const resolved = await plan(entry, agentId)
    return resolved.ok && !resolved.pinned ? resolved.commit : null
  }
}
