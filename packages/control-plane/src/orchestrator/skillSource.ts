/**
 * Skill-source resolution (docs/designs/shared-skills.md §4).
 *
 * The agent's enable-list is a flat string[] of "<sourceName>/<skillName>" or
 * "<sourceName>/*". This turns it into the self-contained {@link AgentSkillEntry}
 * array the daemon installs — one entry per referenced source, carrying the
 * source string + optional ref/subDir and the union of enabled skill names (empty
 * ⇒ install every skill the source exposes). Unknown source names are skipped:
 * the registry is the authority, so an enable-list entry pointing at a deleted
 * source simply drops out rather than failing the whole spec.
 */
import type { InstanceSkillProvider } from '../codehost/skill-source.js'
import {
  AgentSkillEntry,
  isGitHubSkillSource,
  normalizeGitHubSkillSource,
  normalizeSkillSource,
  redactGitUrlSecrets
} from '@agentconnect.md/protocol'
import type { AgentRecord, SkillSourceRecord, SkillSourceRepo } from '../persistence/ports.js'

const MAX_PROJECTED_SKILL_SOURCES = 64

export interface InvalidSkillSourceProjection {
  sourceId: string
  sourceName: string
  issues: Array<{ path: string; message: string }>
}

/**
 * Extract `{owner, repo, ref?, subDir?}` from a source string. Decomposes the value
 * the SHARED grammar already accepted (`normalizeGitHubSkillSource` — the same
 * refinement `SkillSourceArg` enforces) rather than re-deriving the accepted set:
 * binding is mandatory, so any form this missed would be a source the DTO admits
 * and the route then rejects. Null ⇒ not a GitHub source at all. Shared by the
 * registry routes (binding) and the gitcred broker (a private source's read grant).
 */
export function parseGithubSkillRepo(
  source: string
): { owner: string; repo: string; ref?: string; subDir?: string } | null {
  let normalized: string
  try {
    normalized = normalizeGitHubSkillSource(source)
  } catch {
    return null
  }
  // scp form (`git@github.com:owner/repo`) carries its path after the colon and is
  // not a parseable URL; every other accepted form is absolute by now.
  const scp = /^[\w.-]+@[\w.-]+:(.+)$/.exec(normalized)
  let parts: string[]
  try {
    parts = (scp ? scp[1]! : new URL(normalized).pathname.slice(1)).split('/').map(decodeURIComponent)
  } catch {
    return null
  }
  const owner = parts[0]
  const repo = parts[1]?.replace(/\.git$/i, '')
  if (!owner || !repo) return null
  // The grammar admits owner/repo or owner/repo/tree/<ref>[/<subdir>] (https only).
  const ref = parts[2] === 'tree' ? parts[3] : undefined
  const subDir = ref && parts.length > 4 ? parts.slice(4).join('/') : undefined
  return { owner, repo, ...(ref ? { ref } : {}), ...(subDir ? { subDir } : {}) }
}

/** The stored address of an anonymous source on a host the CP never reads (source-cache.md §11); null for github.com or a malformed one. */
export function otherHostSkillSource(source: string): string | null {
  if (isGitHubSkillSource(source)) return null
  try {
    // Syntax only: the daemon's workspaceGitAllowedOrigins is the one host list, so the CP neither fetches nor gates the origin.
    return normalizeSkillSource(source)
  } catch {
    return null
  }
}

/** Split "<source>/<skill>" (or "<source>/*"); a bare "<source>" ⇒ all skills. */
export function parseSkillRef(ref: string): { source: string; skill: string | null } {
  const slash = ref.indexOf('/')
  if (slash < 0) return { source: ref, skill: null }
  const source = ref.slice(0, slash)
  const skill = ref.slice(slash + 1)
  return { source, skill: skill === '' || skill === '*' ? null : skill }
}

/**
 * Resolve an agent's `skills` enable-list into installable entries. Groups by
 * source name; a "<source>/*" (or bare source) entry marks the whole source, which
 * wins over any specific "<source>/<skill>" siblings (install everything). Order is
 * deterministic (registry `listForOrg` order intersected with first-seen).
 */
export async function resolveAgentSkillEntries(
  agent: Pick<AgentRecord, 'orgId' | 'skills'>,
  repo?: SkillSourceRepo,
  onInvalidSource?: (invalid: InvalidSkillSourceProjection) => void
): Promise<AgentSkillEntry[]> {
  if (!repo || agent.skills.length === 0) return []

  // Per source name: the set of specific skills, and whether "all" was requested.
  const bySource = new Map<string, { all: boolean; skills: Set<string> }>()
  const order: string[] = []
  for (const raw of agent.skills) {
    const { source, skill } = parseSkillRef(raw)
    let bucket = bySource.get(source)
    if (!bucket) {
      bucket = { all: false, skills: new Set() }
      bySource.set(source, bucket)
      order.push(source)
    }
    if (skill === null) bucket.all = true
    else bucket.skills.add(skill)
  }

  const entries: AgentSkillEntry[] = []
  for (const name of order) {
    const bucket = bySource.get(name)!
    const row = await repo.getByName(agent.orgId, name)
    if (!row) continue // enable-list references a source that no longer exists → drop

    // `skills: []` in an entry means "install every skill the source exposes", so it
    // must never be produced from a NARROWER intent (that would broaden the filter).
    let skills: string[]
    if (bucket.all) {
      // Whole-source request: honor the source's OWN filter. `[]` here is faithful —
      // it means the source itself scopes to all skills.
      skills = [...row.skills]
    } else {
      // Specific picks: intersect with the source's own filter (when it scopes a
      // subset). An empty intersection means the agent enabled only skills the source
      // no longer offers — OMIT the source entirely rather than falling back to all.
      skills = scopeSkills([...bucket.skills], row.skills)
      if (skills.length === 0) continue
    }

    const candidate = {
      name: row.name,
      source: row.source,
      ...(row.githubRepoId !== null ? { githubRepoId: row.githubRepoId.toString() } : {}),
      ...(row.ref ? { ref: row.ref } : {}),
      ...(row.subDir ? { subDir: row.subDir } : {}),
      skills,
      ...credentialFields(row)
    }
    const parsed = AgentSkillEntry.safeParse(candidate)
    if (!parsed.success) {
      onInvalidSource?.({
        sourceId: row.id,
        sourceName: row.name,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
      })
      continue
    }
    if (entries.length >= MAX_PROJECTED_SKILL_SOURCES) {
      onInvalidSource?.({
        sourceId: row.id,
        sourceName: row.name,
        issues: [{ path: 'skills', message: `agent skill sources are limited to ${MAX_PROJECTED_SKILL_SOURCES}` }]
      })
      continue
    }
    entries.push(parsed.data)
  }
  return entries
}

/** The wire credential of a row, plus the legacy `private` flag a daemon that predates `credential` reads instead. */
function credentialFields(row: SkillSourceRecord): Pick<AgentSkillEntry, 'credential' | 'private'> {
  const credential = row.credential
  if (!credential) return {}
  if (credential.provider === 'github') return { credential: { provider: 'github' }, private: true }
  if (credential.provider === 'gitea')
    return { credential: { provider: 'gitea', repoId: credential.repoId.toString() } }
  return { credential: { provider: 'gitlab', projectId: credential.repoId.toString() } }
}

/**
 * The private skill-source repositories an agent's enable-list references — the
 * gitcred broker's grant set (shared-skills.md §3): enabling a private source IS
 * the authorization for a read-only, repository-scoped token, so there is no
 * separate grant row to keep in sync (and nothing left behind when the source
 * is unselected or deleted). Public sources are omitted: they acquire
 * anonymously and must not widen what the agent can mint. Unbound rows are
 * omitted too — they never project, so they never acquire.
 */
export async function resolvePrivateSkillSourceRepos(
  agent: Pick<AgentRecord, 'orgId' | 'skills'>,
  repo: Pick<SkillSourceRepo, 'getByName'>
): Promise<Array<{ repoId: bigint; repoFullName: string }>> {
  const names = [...new Set(agent.skills.map((ref) => parseSkillRef(ref).source))]
  const out: Array<{ repoId: bigint; repoFullName: string }> = []
  for (const name of names) {
    const row = await repo.getByName(agent.orgId, name)
    if (row?.credential?.provider !== 'github') continue
    const parsed = parseGithubSkillRepo(row.source)
    if (!parsed) continue
    out.push({ repoId: row.credential.repoId, repoFullName: `${parsed.owner}/${parsed.repo}` })
  }
  return out
}

/** That grant set on a deployment-configured instance: the repository ids of the credentialed sources an agent enables there. */
export async function resolveInstanceSkillSourceRepos(
  provider: InstanceSkillProvider,
  agent: Pick<AgentRecord, 'orgId' | 'skills'>,
  repo: Pick<SkillSourceRepo, 'getByName'>
): Promise<bigint[]> {
  const names = [...new Set(agent.skills.map((ref) => parseSkillRef(ref).source))]
  const out = new Set<bigint>()
  for (const name of names) {
    const row = await repo.getByName(agent.orgId, name)
    if (row?.credential?.provider === provider) out.add(row.credential.repoId)
  }
  return [...out]
}

/**
 * Strip secrets from a source string for display outside the source's own
 * visibility (`GET /agents/:id/skill-sources`).
 *
 * `SkillSourceArg` rejects secret-bearing sources on write, but rows stored
 * before that guard can hold userinfo (`https://<token>@host/repo`, where the
 * token is as often the username as the password) or a `?access_token=` query, so
 * this boundary redacts. The work is delegated to the protocol's
 * `redactGitUrlSecrets`, which is total and already handles the cases a local
 * regex gets wrong: the LAST authority `@` (`user:p@ss@host`), query/fragment
 * data, backslash authority ambiguity, and malformed historical values.
 *
 * Bare `owner/repo` shorthand is returned verbatim — it can't carry a secret, and
 * `redactGitUrlSecrets` would expand it to a full GitHub URL, changing what the
 * console shows for a source registered in shorthand.
 */
export function redactSourceCredentials(source: string): string {
  if (!/[:@?#\\]/.test(source)) return source
  return redactGitUrlSecrets(source)
}

/** If the source itself restricts to a subset (`row.skills`), keep only picks
 *  inside it; otherwise pass the picks through unchanged. */
function scopeSkills(picks: string[], sourceFilter: string[]): string[] {
  if (sourceFilter.length === 0) return picks
  const allowed = new Set(sourceFilter)
  return picks.filter((s) => allowed.has(s))
}
