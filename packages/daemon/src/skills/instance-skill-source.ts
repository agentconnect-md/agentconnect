// A credentialed skill Source on a deployment's own code-host instance, GitLab or Gitea (source-cache.md §5, §11), and the daemon's read seam.
import { skillSourceCredential, type AgentSkillEntry, type SkillSourceCredential } from '@agentconnect.md/protocol'
import type { CodeHostSpecHosts } from '../codehost/credentials.js'
import type { CodeHostRepositoryRef, ResolveRefResult } from '../codehost/repository.js'
import { giteaManagedHost, normalizeManagedBaseUrl } from '../gitcred/managed-hosts.js'
import { giteaApiBaseUrl } from '../gitea/api-base.js'
import { gitlabApiBaseUrl } from '../gitlab/api-base.js'

export type InstanceSkillProvider = Exclude<SkillSourceCredential['provider'], 'github'>

export interface InstanceSkillRepository extends CodeHostRepositoryRef {
  provider: InstanceSkillProvider
  /** The instance base the repository path is measured from, without a trailing slash. */
  baseUrl: string
  /** The instance's REST root. */
  apiBaseUrl: string
}

interface InstanceSkillHost {
  displayName: string
  /** The instance the credential was issued for; `sourceOrigin` is the entry's own, which only GitLab may fall back to. */
  baseUrl(hosts: CodeHostSpecHosts, sourceOrigin: string): string
  hosts(baseUrl: string): CodeHostSpecHosts
  apiBaseUrl(baseUrl: string): string
  /** Whether a path from the instance root can name one repository. */
  isRepositoryPath(segments: readonly string[]): boolean
  /** The repository's tar.gz at one commit. */
  archiveUrl(repository: InstanceSkillRepository, commit: string): string
  authorization(token: string): Record<string, string>
}

const HOSTS: { readonly [P in InstanceSkillProvider]: InstanceSkillHost } = {
  gitlab: {
    displayName: 'GitLab',
    // A spec from an older Control Plane omits the host: an instance at the Source's own origin.
    baseUrl: (hosts, sourceOrigin) => normalizeManagedBaseUrl(hosts.gitlabHost) ?? sourceOrigin,
    hosts: (gitlabHost) => ({ gitlabHost }),
    apiBaseUrl: gitlabApiBaseUrl,
    // GitLab's `path_with_namespace` is always namespace/project, subgroups included.
    isRepositoryPath: (segments) => segments.length >= 2,
    // By project id, so a replacement at the old path cannot capture the read.
    archiveUrl: (repository, commit) =>
      `${repository.apiBaseUrl}/projects/${repository.externalId}/repository/archive.tar.gz?sha=${commit}`,
    authorization: (token) => ({ 'private-token': token })
  },
  gitea: {
    displayName: 'Gitea',
    // Never the Source's own origin: the grant is checked against this host, so the bot token goes nowhere else.
    baseUrl: (hosts) => giteaManagedHost(hosts.giteaHost).baseUrl,
    hosts: (giteaHost) => ({ giteaHost }),
    apiBaseUrl: giteaApiBaseUrl,
    isRepositoryPath: (segments) => segments.length === 2,
    // Gitea has no archive by id; the commit resolved for that id pins the content instead.
    archiveUrl: (repository, commit) => `${repository.apiBaseUrl}/repos/${repository.path}/archive/${commit}.tar.gz`,
    authorization: (token) => ({ authorization: `token ${token}` })
  }
}

export function instanceSkillHost(provider: InstanceSkillProvider): InstanceSkillHost {
  return HOSTS[provider]
}

/** The numeric identity an instance credential names; undefined for GitHub's, whose id rides `githubRepoId`. */
export function instanceSkillIdentity(
  credential: SkillSourceCredential | undefined
): { provider: InstanceSkillProvider; externalId: string } | undefined {
  if (credential?.provider === 'gitlab') return { provider: 'gitlab', externalId: credential.projectId }
  if (credential?.provider === 'gitea') return { provider: 'gitea', externalId: credential.repoId }
  return undefined
}

/** The repository an instance-credentialed entry names; undefined for any other entry or an address off that instance. */
export function instanceSkillRepository(
  entry: Pick<AgentSkillEntry, 'credential'> & { private?: boolean },
  cloneUrl: string,
  hosts: CodeHostSpecHosts
): InstanceSkillRepository | undefined {
  const identity = instanceSkillIdentity(skillSourceCredential(entry))
  if (!identity) return undefined
  const host = HOSTS[identity.provider]
  let url: URL
  let base: URL
  try {
    url = new URL(cloneUrl)
    base = new URL(host.baseUrl(hosts, url.origin))
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined
  if (base.origin !== url.origin) return undefined
  const prefix = `${base.origin}${base.pathname.replace(/\/+$/, '')}`
  const location = `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')}`
  if (!location.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) return undefined
  const path = location.slice(prefix.length + 1)
  const segments = path.split('/')
  if (segments.some((part) => part === '') || !host.isRepositoryPath(segments)) return undefined
  return { ...identity, cloneUrl, path, baseUrl: prefix, apiBaseUrl: host.apiBaseUrl(prefix) }
}

/** How the daemon reads an instance-credentialed Source: CP-minted tokens only, never a spawned Git helper (source-cache.md §5). */
export interface InstanceSkillReads {
  /** The instances the agent's replicated spec names. */
  hosts(agentId: string): CodeHostSpecHosts
  /** The agent's own resolution: identity by numeric id and path, then the entry's ref to a commit. */
  resolve(entry: AgentSkillEntry, agentId: string): Promise<ResolveRefResult>
  /** A CP-minted read token for the repository, as the agent's own authority, cached apart from the workspace's. */
  token(agentId: string, repository: InstanceSkillRepository): Promise<string>
}

// One daemon per process, wired at start like the Git credential injection; absent ⇒ an instance-credentialed Source fails closed.
let reads: InstanceSkillReads | undefined

export function configureInstanceSkillReads(value: InstanceSkillReads | undefined): void {
  reads = value
}

export function instanceSkillReads(): InstanceSkillReads {
  if (!reads) throw new Error('skill instance reads are not configured on this daemon')
  return reads
}
