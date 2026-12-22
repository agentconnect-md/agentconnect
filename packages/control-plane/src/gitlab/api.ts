/**
 * Thin GitLab REST wrapper — the only spot the CP talks to a GitLab instance
 * (the pattern set by `github/api.ts`). Every call takes the deployment's
 * {@link GitlabApiClient}, which carries the normalized base URL and the
 * injectable `fetch` tests stub with; timeouts are short; every error is typed.
 *
 * NEVER log request headers, token parameters, or token-bearing response bodies.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface GitlabFeedbackPull {
  iid: number
  state: string
  source_branch: string
  source_project_id: number
  target_project_id: number
  sha: string
}

export async function gitlabFeedbackPulls(
  token: string,
  projectId: bigint,
  query: { branch?: string; number?: number },
  client: GitlabApiClient
): Promise<GitlabFeedbackPull[]> {
  const root = `/projects/${projectId}/merge_requests`
  const pulls =
    query.number !== undefined
      ? [await gitlabRequest<GitlabFeedbackPull>(`${root}/${query.number}`, { auth: token, client })]
      : await gitlabPagedGet<GitlabFeedbackPull>(
          `${root}?state=opened${query.branch ? `&source_branch=${encodeURIComponent(query.branch)}` : ''}`,
          { auth: token, client }
        )
  return pulls.filter((pull) => pull.state === 'opened' && String(pull.target_project_id) === String(projectId))
}

/** Read one merge request or issue a follow-up would watch (assistant-mode.md §5.14); a missing one throws a 404. */
export async function gitlabWatchedObject(
  token: string,
  projectId: bigint,
  subject: 'pull' | 'issue',
  iid: number,
  client: GitlabApiClient
): Promise<{ iid: number }> {
  const kind = subject === 'pull' ? 'merge_requests' : 'issues'
  return await gitlabRequest<{ iid: number }>(`/projects/${projectId}/${kind}/${iid}`, { auth: token, client })
}

export type GitlabErrorCode = 'AUTH_REQUIRED' | 'RATE_LIMITED' | 'NOT_FOUND' | 'INTERNAL'

/** GitLab call failure, pre-mapped for route/service handling. */
export class GitlabApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: GitlabErrorCode,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'GitlabApiError'
  }
}

const TIMEOUT_MS = 10_000

/** The one GitLab endpoint this deployment talks to (§24.1): a normalized base
 *  URL bound to one `fetch`, built once in the container. There is no
 *  module-level host, so nothing can fall back to GitLab.com. */
export class GitlabApiClient {
  private readonly fetchImpl: FetchLike

  constructor(
    /** Normalized by `normalizeGitlabBaseUrl`: no trailing slash, a path prefix kept. */
    readonly baseUrl: string,
    fetchImpl?: FetchLike
  ) {
    this.fetchImpl = fetchImpl ?? (fetch as FetchLike)
  }

  /** Concatenation, never URL resolution: an absolute path would drop a base path prefix. */
  apiUrl(path: string): string {
    return `${this.baseUrl}/api/v4${path}`
  }

  /** An instance-root path — the OAuth endpoints, which do not sit under `/api/v4`. */
  rootUrl(path: string): string {
    return `${this.baseUrl}${path}`
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.fetchImpl(url, init)
  }
}

function codeFor(status: number): GitlabErrorCode {
  if (status === 401 || status === 403) return 'AUTH_REQUIRED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMITED'
  return 'INTERNAL'
}

interface GitlabDispatchOpts {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** OAuth or PAT bearer. Pass null only for the OAuth endpoints themselves. */
  auth: string | null
  /** JSON body; mutually exclusive with `form` and `multipart`. */
  body?: unknown
  form?: Record<string, string>
  multipart?: FormData
  /** Compose against the instance root instead of `/api/v4`. */
  root?: boolean
  /** Below the 10s default only — a paged walk shrinks it to fit its budget. */
  timeoutMs?: number
  client: GitlabApiClient
}

/** The ONE place a GitLab URL is composed and a request is dispatched. */
async function gitlabFetch(path: string, opts: GitlabDispatchOpts): Promise<Response> {
  const url = opts.root ? opts.client.rootUrl(path) : opts.client.apiUrl(path)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.auth) headers.authorization = `Bearer ${opts.auth}`
  let body: RequestInit['body']
  if (opts.form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(opts.form).toString()
  } else if (opts.multipart !== undefined) {
    body = opts.multipart
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  try {
    return await opts.client.fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
    })
  } catch (e) {
    throw new GitlabApiError(`gitlab unreachable: ${(e as Error).message}`, 0, 'INTERNAL', true)
  }
}

/** The JSON REST subset: no form, multipart, root path, or custom timeout. */
type GitlabRequestOpts = Omit<GitlabDispatchOpts, 'form' | 'multipart' | 'root' | 'timeoutMs'>

/** One GitLab REST call → parsed JSON. Throws `GitlabApiError` on any non-2xx. */
async function gitlabRequest<T>(path: string, opts: GitlabRequestOpts): Promise<T> {
  const res = await gitlabFetch(path, opts)
  if (res.ok) {
    const text = await res.text()
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }
  throw await gitlabError(res)
}

/** A non-2xx response as the typed error. Reads the body for diagnostics only;
 *  NEVER include token material. */
async function gitlabError(res: Response): Promise<GitlabApiError> {
  let detail = ''
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown; error_description?: unknown }
    const msg = body.message ?? body.error_description ?? body.error
    if (typeof msg === 'string') detail = `: ${msg}`
    else if (msg !== undefined) detail = `: ${JSON.stringify(msg)}`
  } catch {
    // non-JSON error body — status alone
  }
  return new GitlabApiError(`gitlab ${res.status}${detail}`, res.status, codeFor(res.status), res.status >= 500)
}

/** GitLab's own per-page ceiling for these listings. */
const PAGE_SIZE = 100
/** Runaway backstops on `gitlabPagedGet`; exceeding either refuses, never truncates.
 *  The wall-clock one is what keeps a paged read inside a caller's mutual-exclusion
 *  lease: an unbounded walk could otherwise outlive the lease it reads under. */
const MAX_PAGES = 50
const LISTING_BUDGET_MS = 60_000

/** EVERY row of a paginated GET, following GitLab's `x-next-page` header.
 *  A caller's predicate is sound only over a complete listing (§7.2), so this
 *  never returns a partial one: a bound or a stuck header raises instead. */
async function gitlabPagedGet<T>(path: string, opts: { auth: string | null; client: GitlabApiClient }): Promise<T[]> {
  const deadline = Date.now() + LISTING_BUDGET_MS
  const rows: T[] = []
  let page = 1
  for (let requests = 0; requests < MAX_PAGES; requests++) {
    const budget = deadline - Date.now()
    if (budget <= 0) throw new GitlabApiError('gitlab listing exceeded its time budget', 0, 'INTERNAL', true)
    const query = `${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`
    const res = await gitlabFetch(`${path}${query}`, {
      auth: opts.auth,
      timeoutMs: Math.min(TIMEOUT_MS, budget),
      client: opts.client
    })
    if (!res.ok) throw await gitlabError(res)
    const batch = (await res.json()) as T[]
    if (!Array.isArray(batch)) throw new GitlabApiError('gitlab listing is not an array', 0, 'INTERNAL', false)
    rows.push(...batch)
    const next = res.headers.get('x-next-page')
    if (!next || !/^\d+$/.test(next)) return rows
    // A header that does not advance would spin or silently truncate: refuse.
    if (Number(next) <= page) throw new GitlabApiError('gitlab pagination did not advance', 0, 'INTERNAL', true)
    page = Number(next)
  }
  throw new GitlabApiError(`gitlab listing exceeds ${MAX_PAGES} pages`, 0, 'INTERNAL', true)
}

/** The token grant GitLab's `/oauth/token` returns for code exchange and refresh. */
export interface GitlabTokenGrant {
  access_token: string
  refresh_token: string
  expires_in?: number
  created_at?: number
  scope?: string
}

/** Exchange an authorization code (with its PKCE verifier) for a token pair. */
export async function gitlabExchangeCode(
  args: {
    clientId: string
    clientSecret: string
    code: string
    verifier: string
    redirectUri: string
  },
  client: GitlabApiClient
): Promise<GitlabTokenGrant> {
  return gitlabTokenCall(
    {
      grant_type: 'authorization_code',
      client_id: args.clientId,
      client_secret: args.clientSecret,
      code: args.code,
      code_verifier: args.verifier,
      redirect_uri: args.redirectUri
    },
    client
  )
}

/** One refresh. Rotates BOTH tokens — the caller owns the single-writer/CAS discipline (§9.3). */
export async function gitlabRefreshToken(
  args: { clientId: string; clientSecret: string; refreshToken: string; redirectUri: string },
  client: GitlabApiClient
): Promise<GitlabTokenGrant> {
  return gitlabTokenCall(
    {
      grant_type: 'refresh_token',
      client_id: args.clientId,
      client_secret: args.clientSecret,
      refresh_token: args.refreshToken,
      redirect_uri: args.redirectUri
    },
    client
  )
}

/** Grant revoke on disconnect (§9.5). A provider refusal is ignored — local
 *  removal is the authority — so only a transport failure reaches the caller. */
export async function gitlabRevokeToken(
  args: { clientId: string; clientSecret: string; token: string },
  client: GitlabApiClient
): Promise<void> {
  await gitlabFetch('/oauth/revoke', {
    method: 'POST',
    auth: null,
    root: true,
    form: { client_id: args.clientId, client_secret: args.clientSecret, token: args.token },
    client
  })
}

/** The authorize URL a browser is sent to (§9.1) — the instance root, not `/api/v4`. */
export function gitlabAuthorizeUrl(client: GitlabApiClient, params: Record<string, string>): string {
  const url = new URL(client.rootUrl('/oauth/authorize'))
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.toString()
}

async function gitlabTokenCall(params: Record<string, string>, client: GitlabApiClient): Promise<GitlabTokenGrant> {
  const res = await gitlabFetch('/oauth/token', {
    method: 'POST',
    auth: null,
    root: true,
    form: params,
    client
  })
  if (!res.ok) {
    // Deliberately status-only: an OAuth error body can echo request parameters.
    throw new GitlabApiError(`gitlab token endpoint ${res.status}`, res.status, codeFor(res.status), res.status >= 500)
  }
  const grant = (await res.json()) as GitlabTokenGrant
  if (typeof grant.access_token !== 'string' || typeof grant.refresh_token !== 'string') {
    throw new GitlabApiError('gitlab token response is missing the token pair', 0, 'INTERNAL', false)
  }
  return grant
}

/** The authenticated GitLab user (`GET /user`) — administration identity facts. */
export interface GitlabCurrentUser {
  id: number
  username: string
  public_email?: string | null
}

export async function gitlabCurrentUser(accessToken: string, client: GitlabApiClient): Promise<GitlabCurrentUser> {
  const user = await gitlabRequest<GitlabCurrentUser>('/user', { auth: accessToken, client })
  if (typeof user?.id !== 'number' || typeof user.username !== 'string') {
    throw new GitlabApiError('gitlab /user response is not a user', 0, 'INTERNAL', false)
  }
  return user
}

export interface GitlabUserRef {
  id: number
  username: string
}

/** One user by username (`GET /users?username=`), or null when the instance knows none — the
 *  "Trusted users" list stores the numeric id this resolves, never the username itself. */
export async function gitlabUserByUsername(
  accessToken: string,
  username: string,
  client: GitlabApiClient
): Promise<GitlabUserRef | null> {
  const users = await gitlabRequest<GitlabUserRef[]>(`/users?username=${encodeURIComponent(username)}`, {
    auth: accessToken,
    client
  })
  if (!Array.isArray(users)) return null
  const wanted = username.toLowerCase()
  const user = users.find((u) => typeof u?.id === 'number' && u.username?.toLowerCase() === wanted)
  return user ? { id: user.id, username: user.username } : null
}

/** The instance's self-reported version (`GET /version`, §24.2). */
export interface GitlabVersion {
  version: string
  revision?: string
}

/** The FIRST authenticated call after a successful OAuth callback (§24.2), and
 *  the read the reconciliation pass refreshes the recorded version from. */
export async function gitlabVersion(accessToken: string, client: GitlabApiClient): Promise<GitlabVersion> {
  const body = await gitlabRequest<GitlabVersion>('/version', { auth: accessToken, client })
  if (typeof body?.version !== 'string') {
    throw new GitlabApiError('gitlab /version response carries no version', 0, 'INTERNAL', false)
  }
  return body
}

/** One accessible project row for the picker (§10.1) — metadata only. */
export interface GitlabProjectSummary {
  id: number
  path_with_namespace: string
  description?: string | null
  visibility?: 'public' | 'internal' | 'private'
  repository_access_level?: 'disabled' | 'private' | 'enabled'
  default_branch?: string
  http_url_to_repo?: string
  last_activity_at?: string
}

/** Server-side paginated membership project search (§10.1). */
export async function gitlabListProjects(
  accessToken: string,
  opts: { search?: string; page?: number; perPage?: number },
  client: GitlabApiClient
): Promise<{ projects: GitlabProjectSummary[]; nextPage: number | null }> {
  const params = new URLSearchParams({
    membership: 'true',
    order_by: 'last_activity_at',
    per_page: String(Math.min(opts.perPage ?? 30, 100)),
    page: String(opts.page ?? 1)
  })
  if (opts.search) params.set('search', opts.search)
  const res = await gitlabFetch(`/projects?${params.toString()}`, { auth: accessToken, client })
  if (!res.ok) {
    throw new GitlabApiError(`gitlab ${res.status}`, res.status, codeFor(res.status), res.status >= 500)
  }
  const nextHeader = res.headers.get('x-next-page')
  const nextPage = nextHeader && /^\d+$/.test(nextHeader) ? Number(nextHeader) : null
  return { projects: (await res.json()) as GitlabProjectSummary[], nextPage }
}

/** One project by URL-encoded path, ANONYMOUSLY — resolves public projects only
 *  (git-workspace-model.md §6). Null on 404/401: a private or absent project is
 *  indistinguishable to an unauthenticated read, and either way it is not a
 *  public target this deployment can clone anonymously. */
export async function gitlabPublicProject(
  projectPath: string,
  client: GitlabApiClient
): Promise<GitlabProjectSummary | null> {
  try {
    return await gitlabRequest<GitlabProjectSummary>(`/projects/${encodeURIComponent(projectPath)}`, {
      auth: null,
      client
    })
  } catch (e) {
    if (e instanceof GitlabApiError && (e.code === 'NOT_FOUND' || e.code === 'AUTH_REQUIRED')) return null
    throw e
  }
}

/** One group the connection can administer, or one a grant covers (§8.3). */
export interface GitlabGroupSummary {
  id: number
  parent_id: number | null
  full_path: string
}

/** One page of the active groups the connected user OWNS: adding a member takes the Owner role, and `active` leaves out archived groups and ones pending deletion. */
export async function gitlabListOwnedGroups(
  accessToken: string,
  opts: { search?: string; page?: number },
  client: GitlabApiClient
): Promise<{ groups: GitlabGroupSummary[]; nextPage: number | null }> {
  const params = new URLSearchParams({
    min_access_level: String(GITLAB_ACCESS_OWNER),
    active: 'true',
    order_by: 'path',
    per_page: '30',
    page: String(opts.page ?? 1)
  })
  if (opts.search) params.set('search', opts.search)
  const res = await gitlabFetch(`/groups?${params.toString()}`, { auth: accessToken, client })
  if (!res.ok) throw await gitlabError(res)
  const nextHeader = res.headers.get('x-next-page')
  const nextPage = nextHeader && /^\d+$/.test(nextHeader) ? Number(nextHeader) : null
  return { groups: (await res.json()) as GitlabGroupSummary[], nextPage }
}

/** One group by numeric id; null on a definitive 404 (out of reach / gone). */
export async function gitlabGroup(
  accessToken: string,
  groupId: bigint,
  client: GitlabApiClient
): Promise<GitlabGroupSummary | null> {
  try {
    return await gitlabRequest<GitlabGroupSummary>(`/groups/${groupId}?with_projects=false`, {
      auth: accessToken,
      client
    })
  } catch (e) {
    if (e instanceof GitlabApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

/** One page of the projects at or below a group, the most recently active first; one merely shared with the group is not listed. */
export async function gitlabListGroupProjects(
  accessToken: string,
  groupId: bigint,
  page: number,
  client: GitlabApiClient
): Promise<{ projects: GitlabProjectSummary[]; nextPage: number | null }> {
  const params = new URLSearchParams({
    include_subgroups: 'true',
    with_shared: 'false',
    simple: 'true',
    order_by: 'last_activity_at',
    sort: 'desc',
    per_page: String(PAGE_SIZE),
    page: String(page)
  })
  const res = await gitlabFetch(`/groups/${groupId}/projects?${params.toString()}`, { auth: accessToken, client })
  if (!res.ok) throw await gitlabError(res)
  const nextHeader = res.headers.get('x-next-page')
  const nextPage = nextHeader && /^\d+$/.test(nextHeader) ? Number(nextHeader) : null
  return { projects: (await res.json()) as GitlabProjectSummary[], nextPage }
}

/** One project by numeric id or namespaced path; null on a definitive 404 (out of grant / gone). */
export async function gitlabProject(
  accessToken: string,
  project: bigint | string,
  client: GitlabApiClient
): Promise<GitlabProjectSummary | null> {
  try {
    return await gitlabRequest<GitlabProjectSummary>(`/projects/${projectSegment(project)}`, {
      auth: accessToken,
      client
    })
  } catch (e) {
    if (e instanceof GitlabApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

/** A project addressed by numeric id, or by its namespaced path for an anonymous read of a public one. */
function projectSegment(project: bigint | string): string {
  return typeof project === 'bigint' ? String(project) : encodeURIComponent(project)
}

/** Every blob path at `ref` (default branch when absent); null auth reads a public project anonymously. */
export async function gitlabRepositoryBlobPaths(
  auth: string | null,
  project: bigint | string,
  ref: string | undefined,
  client: GitlabApiClient
): Promise<string[]> {
  const query = `recursive=true${ref ? `&ref=${encodeURIComponent(ref)}` : ''}`
  const rows = await gitlabPagedGet<{ path?: unknown; type?: unknown }>(
    `/projects/${projectSegment(project)}/repository/tree?${query}`,
    { auth, client }
  )
  return rows.flatMap((row) => (row.type === 'blob' && typeof row.path === 'string' ? [row.path] : []))
}

/** The first page of a project's branch or tag names, as the GitHub preview lists them. */
export async function gitlabRepositoryRefNames(
  auth: string | null,
  project: bigint | string,
  kind: 'branches' | 'tags',
  client: GitlabApiClient
): Promise<string[]> {
  const rows = await gitlabRequest<Array<{ name?: unknown }>>(
    `/projects/${projectSegment(project)}/repository/${kind}?per_page=100`,
    { auth, client }
  )
  return Array.isArray(rows) ? rows.flatMap((row) => (typeof row.name === 'string' ? [row.name] : [])) : []
}

/** GitLab access levels this integration reasons about. */
export const GITLAB_ACCESS_REPORTER = 20
export const GITLAB_ACCESS_DEVELOPER = 30
export const GITLAB_ACCESS_MAINTAINER = 40
export const GITLAB_ACCESS_OWNER = 50

/** The project role a workspace authorization derives (§7.2): push needs
 *  Developer, a read-only workspace needs no more than Reporter. One definition,
 *  because the consumer query and the write paths must not disagree. */
export function gitlabWorkspaceAccessLevel(gitAccess: 'read' | 'write' | undefined): number {
  return gitAccess === 'read' ? GITLAB_ACCESS_REPORTER : GITLAB_ACCESS_DEVELOPER
}

/** The project role an additional-repository authorization derives (§8.3, §13.1).
 *  `comment` sits with `read` at Reporter — on GitLab a note is a read-level social
 *  action — and only `write` earns the push role, matching the workspace mapping. */
export function gitlabAuthorizationAccessLevel(access: 'read' | 'comment' | 'write'): number {
  return access === 'write' ? GITLAB_ACCESS_DEVELOPER : GITLAB_ACCESS_REPORTER
}

export interface GitlabEffectiveMembership {
  access_level: number
  state: string
  expires_at: string | null
}

/** Effective membership including direct, ancestor-group, and invited-group
 *  paths (`/members/all/:user_id`, §12.2). Null on a definitive 404 (no membership). */
export function gitlabEffectiveMembership(
  accessToken: string,
  projectId: bigint,
  userId: bigint,
  client: GitlabApiClient
): Promise<GitlabEffectiveMembership | null> {
  return effectiveMembership(accessToken, `/projects/${projectId}`, userId, client)
}

/** The same read for a group: direct, or inherited from an ancestor. */
export function gitlabEffectiveGroupMembership(
  accessToken: string,
  groupId: bigint,
  userId: bigint,
  client: GitlabApiClient
): Promise<GitlabEffectiveMembership | null> {
  return effectiveMembership(accessToken, `/groups/${groupId}`, userId, client)
}

async function effectiveMembership(
  accessToken: string,
  scope: MemberScope,
  userId: bigint,
  client: GitlabApiClient
): Promise<GitlabEffectiveMembership | null> {
  try {
    return await gitlabRequest<GitlabEffectiveMembership>(`${scope}/members/all/${userId}`, {
      auth: accessToken,
      client
    })
  } catch (e) {
    if (e instanceof GitlabApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

/** §12.2 acceptance predicate: active, unexpired (UTC date), and at/above the bar.
 *  Anything missing, ambiguous, or below fails closed. */
export function membershipSatisfies(
  membership: GitlabEffectiveMembership | null,
  minAccessLevel: number,
  nowUtcMs: number
): boolean {
  if (!membership) return false
  if (membership.state !== 'active') return false
  if (typeof membership.access_level !== 'number' || membership.access_level < minAccessLevel) return false
  if (membership.expires_at) {
    const expires = Date.parse(`${membership.expires_at}T00:00:00.000Z`)
    if (!Number.isFinite(expires) || expires <= nowUtcMs) return false
  }
  return true
}

// ── administration surface for the provisioning saga (§10.2, §7.2–§7.4, §11.1) ──

export interface GitlabNamespaceRef {
  id: number
  parent_id: number | null
  kind: string // 'group' | 'user'
  full_path: string
}

/** Project namespace facts ride the project payload. */
export interface GitlabProjectWithNamespace extends GitlabProjectSummary {
  namespace?: GitlabNamespaceRef
}

/** Walk to the ROOT namespace (service accounts hang off the top-level group).
 *  A personal (`user`) namespace has no service accounts — the caller reports it. */
export async function gitlabRootNamespace(
  accessToken: string,
  start: GitlabNamespaceRef,
  client: GitlabApiClient
): Promise<GitlabNamespaceRef> {
  let current = start
  for (let depth = 0; depth < 20 && current.parent_id !== null; depth++) {
    current = await gitlabRequest<GitlabNamespaceRef>(`/namespaces/${current.parent_id}`, {
      auth: accessToken,
      client
    })
  }
  return current
}

export interface GitlabServiceAccount {
  id: number
  username: string
  name: string
}

/** How much of the agent's name the username carries (§7.2). */
export const GITLAB_ACCOUNT_SLUG_MAX = 20

/** The agent's name folded to the lower-case `[a-z0-9-]` a GitLab username
 *  accepts: runs collapse, the ends are trimmed, and `agent` stands in when
 *  nothing survives. */
export function gitlabAccountSlug(agentName: string): string {
  const slug = agentName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, GITLAB_ACCOUNT_SLUG_MAX)
    .replace(/-+$/, '')
  return slug || 'agent'
}

/** The uniqueness half of the username: the agent id's first twelve hex
 *  characters and the top-level group id in base 36. Those 48 bits put an
 *  accidental collision among even millions of accounts below one in a billion,
 *  and the root component is what lets one agent own an account in every root
 *  it spans. */
function accountKeySuffix(agentId: string, rootGroupId: bigint): string {
  return `${agentId.replace(/-/g, '').slice(0, 12)}-${rootGroupId.toString(36)}`
}

/** The account's non-secret marker (§7.2): `<agentSlug>-<agentId12>-<root36>`,
 *  readable in `@`-completion and globally unique. Taken at CREATION only — the
 *  row's numeric user id is the durable key, and this derivation is a recovery
 *  marker for an account the database does not know yet. */
export function gitlabAgentAccountUsername(agentId: string, agentName: string, rootGroupId: bigint): string {
  return `${gitlabAccountSlug(agentName)}-${accountKeySuffix(agentId, rootGroupId)}`
}

/** Does an existing username already carry this account's scheme? Only the
 *  shape and the key suffix are checked: the slug half is creation-time, so an
 *  agent renamed afterwards must NOT be renamed at the provider (§7.2). */
export function gitlabAccountUsernameMatchesScheme(username: string, agentId: string, rootGroupId: bigint): boolean {
  const suffix = `-${accountKeySuffix(agentId, rootGroupId)}`
  if (!username.endsWith(suffix)) return false
  const slug = username.slice(0, -suffix.length)
  return slug.length > 0 && slug.length <= GITLAB_ACCOUNT_SLUG_MAX && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
}

/** The account's human display name: the agent's own name, folded to a
 *  conservative ASCII set and capped so no name we write can be refused, and
 *  with no suffix. Falls back to the machine username when nothing survives. */
export function gitlabAgentAccountDisplayName(agentName: string, username: string): string {
  const folded = agentName
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 48)
  return folded || username
}

/** The top-level group's OWN service accounts, ALL pages. Deliberately the only
 *  listing the recovery path reads: a global user search would let an account
 *  outside this root answer for one of ours (§7.2). It is also the snapshot the
 *  create window is dated against, so a partial page would read an account that
 *  merely sits further down as new — hence the exhaustive read. */
export async function gitlabListServiceAccounts(
  accessToken: string,
  groupId: number,
  client: GitlabApiClient
): Promise<GitlabServiceAccount[]> {
  return gitlabPagedGet<GitlabServiceAccount>(`/groups/${groupId}/service_accounts`, { auth: accessToken, client })
}

/** Find the marked account among the top-level group's service accounts. */
export async function gitlabFindServiceAccount(
  accessToken: string,
  groupId: number,
  username: string,
  client: GitlabApiClient
): Promise<GitlabServiceAccount | null> {
  const accounts = await gitlabListServiceAccounts(accessToken, groupId, client)
  return accounts.find((account) => account.username === username) ?? null
}

export async function gitlabCreateServiceAccount(
  accessToken: string,
  groupId: number,
  input: { username: string; name: string },
  client: GitlabApiClient
): Promise<GitlabServiceAccount> {
  return gitlabRequest<GitlabServiceAccount>(`/groups/${groupId}/service_accounts`, {
    method: 'POST',
    auth: accessToken,
    body: { username: input.username, name: input.name },
    client
  })
}

/** Relabel an existing account. Both members are cosmetic (§7.2): the durable
 *  identity is the numeric user id, never the display name or the username. */
export async function gitlabUpdateServiceAccount(
  accessToken: string,
  groupId: number,
  userId: bigint,
  input: { name?: string; username?: string },
  client: GitlabApiClient
): Promise<GitlabServiceAccount> {
  return gitlabRequest<GitlabServiceAccount>(`/groups/${groupId}/service_accounts/${userId}`, {
    method: 'PATCH',
    auth: accessToken,
    body: input,
    client
  })
}

export async function gitlabDeleteServiceAccount(
  accessToken: string,
  groupId: number,
  userId: bigint,
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(`/groups/${groupId}/service_accounts/${userId}`, {
    method: 'DELETE',
    auth: accessToken,
    client
  })
}

/** GitLab's avatar ceiling for `PUT /user/avatar`; the ideal edge is 192px. */
export const GITLAB_AVATAR_MAX_BYTES = 200 * 1024
export const GITLAB_AVATAR_SIZE = 192

/** Upload the authenticated GitLab account's PNG avatar. */
export async function gitlabUploadCurrentUserAvatar(
  accountToken: string,
  png: Uint8Array,
  client: GitlabApiClient
): Promise<void> {
  const form = new FormData()
  form.set('avatar', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'agent-icon.png')
  const res = await gitlabFetch('/user/avatar', {
    method: 'PUT',
    auth: accountToken,
    multipart: form,
    client
  })
  if (!res.ok) {
    throw new GitlabApiError(`gitlab ${res.status}`, res.status, codeFor(res.status), res.status >= 500)
  }
}

export interface GitlabMember {
  id: number
  access_level: number
  state: string
}

/** Where a membership lives: both kinds share one `members` API. */
type MemberScope = `/projects/${bigint}` | `/groups/${bigint}`

/** One DIRECT membership (`/members/:user_id`, not `/members/all/`); null when the account holds only an inherited grant, or none at all. */
async function directMember(
  accessToken: string,
  scope: MemberScope,
  userId: bigint,
  client: GitlabApiClient
): Promise<GitlabMember | null> {
  try {
    return await gitlabRequest<GitlabMember>(`${scope}/members/${userId}`, { auth: accessToken, client })
  } catch (e) {
    if (e instanceof GitlabApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

export function gitlabProjectMember(
  accessToken: string,
  projectId: bigint,
  userId: bigint,
  client: GitlabApiClient
): Promise<GitlabMember | null> {
  return directMember(accessToken, `/projects/${projectId}`, userId, client)
}

/** Converge one DIRECT membership to exactly `accessLevel` (§7.2), in either direction: a narrowed clamp must
 *  lower the provider role, not only a widened one raise it. A grant inherited from an ancestor group cannot be
 *  reduced from below, so an account that already reaches the level through one needs no direct row. */
async function ensureMember(
  accessToken: string,
  scope: MemberScope,
  userId: bigint,
  accessLevel: number,
  client: GitlabApiClient
): Promise<void> {
  try {
    await gitlabRequest<GitlabMember>(`${scope}/members`, {
      method: 'POST',
      auth: accessToken,
      body: { user_id: Number(userId), access_level: accessLevel },
      client
    })
    return
  } catch (e) {
    // 409: already a member — converge the existing level below.
    if (!(e instanceof GitlabApiError) || (e.status !== 409 && e.status !== 400)) throw e
  }
  const direct = await directMember(accessToken, scope, userId, client)
  if (direct?.access_level === accessLevel) return
  if (direct === null) {
    const inherited = await effectiveMembership(accessToken, scope, userId, client)
    if (membershipSatisfies(inherited, accessLevel, Date.now())) return
  }
  try {
    await gitlabRequest<GitlabMember>(`${scope}/members/${userId}`, {
      method: 'PUT',
      auth: accessToken,
      body: { access_level: accessLevel },
      client
    })
  } catch (e) {
    // GitLab refuses to lower a direct row beneath the inherited role, so drop that row and let the group's stand.
    const lowering = direct !== null && direct.access_level > accessLevel
    if (!(e instanceof GitlabApiError) || e.status !== 400 || !lowering) throw e
    await removeMember(accessToken, scope, userId, client)
    const inherited = await effectiveMembership(accessToken, scope, userId, client)
    if (!membershipSatisfies(inherited, accessLevel, Date.now())) throw e
  }
}

/** Converge the service account's project membership (§7.2). */
export function gitlabEnsureMember(
  accessToken: string,
  projectId: bigint,
  userId: bigint,
  accessLevel: number,
  client: GitlabApiClient
): Promise<void> {
  return ensureMember(accessToken, `/projects/${projectId}`, userId, accessLevel, client)
}

/** Converge the service account's group membership (§8.3); every project below the group inherits it. */
export function gitlabEnsureGroupMember(
  accessToken: string,
  groupId: bigint,
  userId: bigint,
  accessLevel: number,
  client: GitlabApiClient
): Promise<void> {
  return ensureMember(accessToken, `/groups/${groupId}`, userId, accessLevel, client)
}

async function removeMember(
  accessToken: string,
  scope: MemberScope,
  userId: bigint,
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(`${scope}/members/${userId}`, { method: 'DELETE', auth: accessToken, client })
}

/** Drop the account's direct project membership (§19.4 unbind). */
export function gitlabRemoveMember(
  accessToken: string,
  projectId: bigint,
  userId: bigint,
  client: GitlabApiClient
): Promise<void> {
  return removeMember(accessToken, `/projects/${projectId}`, userId, client)
}

/** Drop the account's direct group membership; `skip_subresources` keeps the project memberships other authorizations earned. */
export async function gitlabRemoveGroupMember(
  accessToken: string,
  groupId: bigint,
  userId: bigint,
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(`/groups/${groupId}/members/${userId}?skip_subresources=true`, {
    method: 'DELETE',
    auth: accessToken,
    client
  })
}

export interface GitlabPatGrant {
  id: number
  name: string
  scopes: string[]
  active: boolean
  revoked?: boolean
  expires_at: string | null
  token?: string // present ONLY on create/rotate responses — never log
  user_id?: number
}

export async function gitlabCreateServiceAccountToken(
  accessToken: string,
  groupId: number,
  serviceAccountUserId: bigint,
  input: { name: string; scopes: string[]; expiresAt: string },
  client: GitlabApiClient
): Promise<GitlabPatGrant> {
  return gitlabRequest<GitlabPatGrant>(
    `/groups/${groupId}/service_accounts/${serviceAccountUserId}/personal_access_tokens`,
    {
      method: 'POST',
      auth: accessToken,
      body: { name: input.name, scopes: input.scopes, expires_at: input.expiresAt },
      client
    }
  )
}

/** ALL pages of the account's PATs (marker recovery); values are never returned
 *  here. Group-scoped on purpose: the installer OAuth identity is not an instance
 *  admin on GitLab.com and can manage ONLY the group's service-account tokens.
 *  Exhaustive because a stray this misses keeps a token whose plaintext is lost. */
export async function gitlabListServiceAccountTokens(
  accessToken: string,
  groupId: number,
  serviceAccountUserId: bigint,
  client: GitlabApiClient
): Promise<GitlabPatGrant[]> {
  return gitlabPagedGet<GitlabPatGrant>(
    `/groups/${groupId}/service_accounts/${serviceAccountUserId}/personal_access_tokens`,
    { auth: accessToken, client }
  )
}

/** Revoke one service-account PAT through the group endpoint (same reason as above). */
export async function gitlabRevokeServiceAccountToken(
  accessToken: string,
  groupId: number,
  serviceAccountUserId: bigint,
  tokenId: bigint,
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(
    `/groups/${groupId}/service_accounts/${serviceAccountUserId}/personal_access_tokens/${tokenId}`,
    { method: 'DELETE', auth: accessToken, client }
  )
}

export interface GitlabWebhook {
  id: number
  url: string
}

export interface GitlabWebhookEvents {
  pipeline_events?: boolean
  push_events: boolean
  issues_events: boolean
  merge_requests_events: boolean
  note_events: boolean
  releases_events: boolean
}

export async function gitlabCreateWebhook(
  accessToken: string,
  projectId: bigint,
  input: { url: string; signingToken: string; events: GitlabWebhookEvents },
  client: GitlabApiClient
): Promise<GitlabWebhook> {
  return gitlabRequest<GitlabWebhook>(`/projects/${projectId}/hooks`, {
    method: 'POST',
    auth: accessToken,
    // `signing_token` is the whsec HMAC key producing `webhook-signature`;
    // `token` would configure the legacy X-Gitlab-Token header instead (§11.1).
    body: { url: input.url, signing_token: input.signingToken, enable_ssl_verification: true, ...input.events },
    client
  })
}

export async function gitlabUpdateWebhook(
  accessToken: string,
  projectId: bigint,
  webhookId: bigint,
  input: { url: string; signingToken: string; events: GitlabWebhookEvents },
  client: GitlabApiClient
): Promise<GitlabWebhook> {
  return gitlabRequest<GitlabWebhook>(`/projects/${projectId}/hooks/${webhookId}`, {
    method: 'PUT',
    auth: accessToken,
    body: { url: input.url, signing_token: input.signingToken, enable_ssl_verification: true, ...input.events },
    client
  })
}

/** ALL pages of the project's webhooks — crash-left create reconciliation
 *  (exact-URL adoption). Exhaustive because a hook this misses is read as
 *  absent: the converge creates a duplicate, and cleanup orphans it. */
export async function gitlabListWebhooks(
  accessToken: string,
  projectId: bigint,
  client: GitlabApiClient
): Promise<GitlabWebhook[]> {
  return gitlabPagedGet<GitlabWebhook>(`/projects/${projectId}/hooks`, { auth: accessToken, client })
}

export async function gitlabDeleteWebhook(
  accessToken: string,
  projectId: bigint,
  webhookId: bigint,
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(`/projects/${projectId}/hooks/${webhookId}`, {
    method: 'DELETE',
    auth: accessToken,
    client
  })
}

/** Fire one provider test delivery at a newly created or repaired webhook (§10.2 step 7). */
export async function gitlabTestWebhook(
  accessToken: string,
  projectId: bigint,
  webhookId: bigint,
  trigger: 'push_events' | 'issues_events' | 'merge_requests_events' | 'note_events',
  client: GitlabApiClient
): Promise<void> {
  await gitlabRequest<void>(`/projects/${projectId}/hooks/${webhookId}/test/${trigger}`, {
    method: 'POST',
    auth: accessToken,
    client
  })
}
