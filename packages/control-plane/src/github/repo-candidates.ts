// The repository selector's installation and GitLab group rosters (multi-repository-workspaces.md, The selector).
import {
  REPLY_BUDGET,
  REPO_CANDIDATE_DESCRIPTION_MAX,
  REPO_CANDIDATES_MAX,
  RepoCandidate,
  type RepoCandidatesReply
} from '@agentconnect.md/protocol'
import type {
  AgentInstallationAuthorizationRecord,
  AgentInstallationAuthorizationRepo,
  AgentRecord,
  AgentRepoAuthorizationRepo,
  GithubInstallationRecord,
  GithubInstallationRepo
} from '../persistence/ports.js'
import { isHonoredRepoGrant } from '../persistence/ports.js'
import type { GitlabGitcredService } from '../gitlab/gitcred.service.js'
import { GitCredDeniedError, type GithubService } from './service.js'

const PAGE_SIZE = 100
const PAGE_CONCURRENCY = 4
// One installation's walk reads at most this many pages; a longer roster sets `partial`.
export const ROSTER_MAX_PAGES = 20

type RosterRepo = Pick<
  Awaited<ReturnType<GithubService['listRepos']>>['repos'][number],
  'id' | 'full_name' | 'description' | 'pushed_at'
>

export interface InstallationRoster {
  provider: 'github' | 'gitlab'
  repos: readonly RosterRepo[]
  complete: boolean
}

export interface RepoCandidatesDeps {
  installationAuths: Pick<AgentInstallationAuthorizationRepo, 'listForAgent'>
  repoAuths: Pick<AgentRepoAuthorizationRepo, 'listForAgent'>
  installations: Pick<GithubInstallationRepo, 'listForOrg'>
  /** Absent when the host is not configured; a live `decision` grant on it then fails the request (decision 18). */
  github?: Pick<GithubService, 'listRepos'>
  gitlab?: Pick<GitlabGitcredService, 'groupRoster'>
}

export class RepoCandidatesService {
  constructor(private readonly deps: RepoCandidatesDeps) {}

  async forAgent(
    agent: Pick<AgentRecord, 'id' | 'orgId' | 'workspace' | 'workspaceRepoId'>,
    // `all` adds the on-demand GitHub grants for organization research, which reads no GitLab group (assistant-mode.md §5.15).
    grantsOf: 'decision' | 'all' = 'decision'
  ): Promise<RepoCandidatesReply> {
    const grants = (await this.deps.installationAuths.listForAgent(agent.id)).filter((grant) =>
      grantsOf === 'all' ? grant.provider === 'github' : grant.materialize === 'decision'
    )
    if (grants.length === 0) return { candidates: [], partial: false }
    const [rows, claimed] = await Promise.all([
      this.deps.repoAuths.listForAgent(agent.id),
      grants.some((grant) => grant.provider === 'github') ? this.deps.installations.listForOrg(agent.orgId) : []
    ])
    // Only this organization's live claims have a roster; a suspended or revoked one covers nothing it could mint.
    const live = new Map(
      claimed.filter((ins) => !ins.revokedAt && !ins.suspendedAt).map((ins) => [ins.installationId, ins])
    )
    const rosters = await Promise.all(
      // Async, so a refusal is a rejection Promise.all observes beside the reads already started.
      grants.map(async (grant) => {
        if (grant.provider === 'gitlab') {
          if (!this.deps.gitlab) throw hostUnconfigured('GitLab')
          return groupRoster(this.deps.gitlab, agent, grant)
        }
        const ins = live.get(grant.installationId)
        if (!ins) return null
        if (this.deps.github) return this.roster(this.deps.github, ins)
        if (grantsOf === 'all') return null
        throw hostUnconfigured('GitHub')
      })
    )
    // A repository with its own honored row follows that row, and the workspace repository is always present.
    const excluded = new Set(rows.filter(isHonoredRepoGrant).map((row) => `${row.provider}:${row.repoId}`))
    const workspace = agent.workspace
    if (workspace.mode === 'git' && workspace.credential && agent.workspaceRepoId !== undefined)
      excluded.add(`${workspace.credential.provider}:${agent.workspaceRepoId}`)
    return repoCandidatesReply(
      rosters.filter((roster) => roster !== null),
      excluded
    )
  }

  private async roster(
    github: Pick<GithubService, 'listRepos'>,
    ins: GithubInstallationRecord
  ): Promise<InstallationRoster> {
    const first = await github.listRepos(ins, 1, PAGE_SIZE)
    const pages = Math.ceil(first.totalCount / PAGE_SIZE)
    // A short first page is the whole roster, whatever the count says.
    const whole = first.repos.length < PAGE_SIZE
    const last = whole ? 1 : Math.min(pages, ROSTER_MAX_PAGES)
    const repos = [...first.repos]
    for (let page = 2; page <= last; page += PAGE_CONCURRENCY) {
      const batch = Array.from({ length: Math.min(PAGE_CONCURRENCY, last - page + 1) }, (_, i) =>
        github.listRepos(ins, page + i, PAGE_SIZE)
      )
      for (const next of await Promise.all(batch)) repos.push(...next.repos)
    }
    return { provider: 'github', repos, complete: whole || pages <= ROSTER_MAX_PAGES }
  }
}

const hostUnconfigured = (host: string) =>
  new GitCredDeniedError(
    `${host} is not configured on this deployment, so its repositories cannot be read`,
    'SCOPE_DENIED',
    false
  )

async function groupRoster(
  gitlab: Pick<GitlabGitcredService, 'groupRoster'>,
  agent: Pick<AgentRecord, 'id' | 'orgId'>,
  grant: AgentInstallationAuthorizationRecord
): Promise<InstallationRoster> {
  const { projects, complete } = await gitlab.groupRoster(agent, grant)
  return {
    provider: 'gitlab',
    repos: projects.map((project) => ({
      id: String(project.id),
      full_name: project.path_with_namespace,
      description: project.description ?? null,
      // GitLab lists no push time; its last activity orders projects the same way.
      pushed_at: project.last_activity_at ?? null
    })),
    complete
  }
}

/** The reply over walked rosters: most recent push first, deduplicated, and cut to the count and frame bounds. */
export function repoCandidatesReply(
  rosters: readonly InstallationRoster[],
  excluded: ReadonlySet<string>
): RepoCandidatesReply {
  const seen = new Set<string>()
  const entries: RepoCandidate[] = []
  for (const candidate of rosters.flatMap((roster) => roster.repos.map((repo) => candidateOf(roster.provider, repo)))) {
    const parsed = RepoCandidate.safeParse(candidate)
    if (!parsed.success) continue
    const identity = `${parsed.data.provider}:${parsed.data.repoId}`
    if (excluded.has(identity) || seen.has(identity)) continue
    seen.add(identity)
    entries.push(parsed.data)
  }
  entries.sort(byMostRecentPush)
  let partial = rosters.some((roster) => !roster.complete)
  const candidates: RepoCandidate[] = []
  let bytes = Buffer.byteLength(JSON.stringify({ candidates, partial: true }), 'utf8')
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (candidates.length === REPO_CANDIDATES_MAX || bytes + size > REPLY_BUDGET) {
      partial = true
      break
    }
    candidates.push(entry)
    bytes += size
  }
  return { candidates, partial }
}

function candidateOf(provider: InstallationRoster['provider'], repo: RosterRepo): RepoCandidate {
  const pushedAt = repo.pushed_at ? Date.parse(repo.pushed_at) : Number.NaN
  return {
    provider,
    repoFullName: repo.full_name,
    repoId: String(repo.id),
    ...(repo.description ? { description: cut(repo.description, REPO_CANDIDATE_DESCRIPTION_MAX) } : {}),
    ...(Number.isFinite(pushedAt) ? { pushedAt: new Date(pushedAt).toISOString() } : {})
  }
}

// Never ends on half a surrogate pair.
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head
}

function byMostRecentPush(a: RepoCandidate, b: RepoCandidate): number {
  if (a.pushedAt !== b.pushedAt) {
    if (a.pushedAt === undefined) return 1
    if (b.pushedAt === undefined) return -1
    return a.pushedAt < b.pushedAt ? 1 : -1
  }
  if (a.repoFullName !== b.repoFullName) return a.repoFullName < b.repoFullName ? -1 : 1
  return a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0
}
