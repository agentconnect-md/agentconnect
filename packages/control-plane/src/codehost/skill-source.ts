/**
 * The skill-source seam of a code host whose instance the deployment configures (source-cache.md §11):
 * GitLab and Gitea admit an address on their instance, anonymous when public and credentialed by its
 * numeric repository id when managed, and scan it for the preview and the skill picker.
 */
import { GitCloneUrlError, normalizeGitCloneUrl } from '@agentconnect.md/protocol'

export type InstanceSkillProvider = 'gitlab' | 'gitea'

/** What admission learned about a repository; `credential` is set only for a managed non-public one. */
export type InstanceSkillResolution =
  | {
      status: 'ok'
      /** The numeric id of the repository at the address now, public ones included. */
      repoId: bigint
      /** The repository's current path, which is also its catalog display path. */
      path: string
      /** The stored source: the instance base plus the current path, never a typed spelling. */
      source: string
      defaultBranch?: string
      credential: { repoId: bigint; cloneUrl?: string } | null
    }
  /** `subpath`: a page inside the repository instead of the repository; ref and subdirectory travel separately. */
  | { status: 'subpath' | 'not-found' | 'needs-binding' | 'unreachable' }

export type InstanceSkillRefusal = Exclude<InstanceSkillResolution['status'], 'ok'>

export interface InstanceSkillScan {
  branches: string[]
  tags: string[]
  skills: Array<{ name: string; dirPath: string }>
}

export interface InstanceSkillHost {
  provider: InstanceSkillProvider
  /** Whether `source` names this host's configured instance. */
  owns(source: string): boolean
  resolve(orgId: string, source: string): Promise<InstanceSkillResolution>
  /** Scan as the connection when `repoId` is set and anonymously otherwise; throws when it cannot read. */
  scan(
    orgId: string,
    target: { source: string; repoId: bigint | null },
    ref?: string,
    subDir?: string
  ): Promise<InstanceSkillScan>
  /** The sentence each refusal answers. */
  refusals: Record<InstanceSkillRefusal, string>
}

/** A provider-returned clone URL in its normalized form; undefined when it is not one. */
export function instanceCloneUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    return normalizeGitCloneUrl(raw)
  } catch (e) {
    if (e instanceof GitCloneUrlError) return undefined
    throw e
  }
}

/** The SKILL.md paths of a listing, scoped to the subdirectory the source installs from. */
export function skillPathsUnder(paths: readonly string[], subDir?: string): string[] {
  const skillPaths = paths.filter((path) => path.endsWith('SKILL.md'))
  const prefix = subDir?.replace(/^\/+|\/+$/g, '')
  if (!prefix) return skillPaths
  return skillPaths.filter((path) => path.startsWith(`${prefix}/`)).map((path) => path.slice(prefix.length + 1))
}
