/**
 * Thin Gitea REST wrapper — the only place the Control Plane talks to a Gitea instance
 * (gitea-integration.md §4.2), shaped like `gitlab/api.ts`. Every call takes the deployment's
 * base-bound {@link GiteaApiClient}; timeouts are short; every error is typed.
 *
 * NEVER log request headers, the token, or token-bearing bodies — nothing here echoes a token.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface GiteaFeedbackPull {
  number: number
  state: string
  merged: boolean
  head: { ref: string; sha: string; repo: { id: number } | null }
}

export async function giteaFeedbackPulls(
  token: string,
  repoPath: string,
  number: number | undefined,
  client: GiteaApiClient
): Promise<GiteaFeedbackPull[]> {
  const root = `/repos/${repoPath.split('/').map(encodeURIComponent).join('/')}/pulls`
  const pulls =
    number !== undefined
      ? [await giteaRequest<GiteaFeedbackPull>(`${root}/${number}`, { token, client })]
      : await giteaPagedGet<GiteaFeedbackPull>(`${root}?state=open`, { token, client, pageSize: 50 })
  return pulls.filter((pull) => pull.state === 'open' && !pull.merged && pull.head?.repo)
}

/** `AUTH_REJECTED` is the definite rejection of §4.3; `FORBIDDEN` is a per-resource refusal of a valid token. */
export type GiteaErrorCode = 'AUTH_REJECTED' | 'FORBIDDEN' | 'NOT_FOUND' | 'RATE_LIMITED' | 'VALIDATION' | 'INTERNAL'

export class GiteaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: GiteaErrorCode,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'GiteaApiError'
  }
}

/** Whether an error is the connection-level rejection that degrades every binding (§4.3). */
export function isGiteaAuthRejection(e: unknown): e is GiteaApiError {
  return e instanceof GiteaApiError && e.code === 'AUTH_REJECTED'
}

const TIMEOUT_MS = 10_000
/** Gitea's own default for `max_response_items`; used until `GET /settings/api` answers. */
export const GITEA_DEFAULT_PAGE_SIZE = 50
/** Runaway backstops on a paged walk; exceeding either refuses, never truncates. */
const MAX_PAGES = 200
const LISTING_BUDGET_MS = 60_000

/** The one Gitea instance this deployment talks to (§3): a normalized base bound to one `fetch`. */
export class GiteaApiClient {
  private readonly fetchImpl: FetchLike

  constructor(
    /** Normalized by `normalizeGiteaBaseUrl`: no trailing slash, a path prefix kept. */
    readonly baseUrl: string,
    fetchImpl?: FetchLike
  ) {
    this.fetchImpl = fetchImpl ?? (fetch as FetchLike)
  }

  /** Concatenation, never URL resolution: an absolute path would drop a base path prefix. */
  apiUrl(path: string): string {
    return `${this.baseUrl}/api/v1${path}`
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.fetchImpl(url, init)
  }
}

/** A 403 naming the token's scopes is the token's fault; any other 403 is the resource's. */
function codeFor(status: number, detail: string): GiteaErrorCode {
  if (status === 401) return 'AUTH_REJECTED'
  if (status === 403) return /\bscope|\btoken\b/i.test(detail) ? 'AUTH_REJECTED' : 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 422) return 'VALIDATION'
  if (status === 429) return 'RATE_LIMITED'
  return 'INTERNAL'
}

interface GiteaDispatchOpts {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** The bot token; null for the unauthenticated reads (`/version`, a public repository). */
  token: string | null
  body?: unknown
  timeoutMs?: number
  client: GiteaApiClient
}

/** The ONE place a Gitea URL is composed and a request is dispatched. */
async function giteaFetch(path: string, opts: GiteaDispatchOpts): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.token) headers.authorization = `token ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  try {
    return await opts.client.fetch(opts.client.apiUrl(path), {
      method: opts.method ?? 'GET',
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
    })
  } catch (e) {
    throw new GiteaApiError(`gitea unreachable: ${(e as Error).message}`, 0, 'INTERNAL', true)
  }
}

/** A non-2xx response as the typed error; the body is read for its message only. */
async function giteaError(res: Response): Promise<GiteaApiError> {
  let detail = ''
  try {
    const body = (await res.json()) as { message?: unknown; errors?: unknown }
    if (typeof body.message === 'string') detail = body.message
    else if (Array.isArray(body.errors)) detail = body.errors.filter((m) => typeof m === 'string').join('; ')
  } catch {
    // non-JSON error body — status alone
  }
  return new GiteaApiError(
    `gitea ${res.status}${detail ? `: ${detail}` : ''}`,
    res.status,
    codeFor(res.status, detail),
    res.status >= 500
  )
}

/** One Gitea REST call → parsed JSON. Throws `GiteaApiError` on any non-2xx. */
async function giteaRequest<T>(path: string, opts: GiteaDispatchOpts): Promise<T> {
  const res = await giteaFetch(path, opts)
  if (!res.ok) throw await giteaError(res)
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/** The `page` a `Link: <…>; rel="next"` header points at, or null when there is no next page. */
export function nextPageOfLink(link: string | null): number | null {
  if (!link) return null
  for (const part of link.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim())
    if (!match) continue
    try {
      const page = new URL(match[1]!).searchParams.get('page')
      return page && /^\d+$/.test(page) ? Number(page) : null
    } catch {
      return null
    }
  }
  return null
}

interface PagedOpts {
  token: string | null
  client: GiteaApiClient
  /** The instance's `max_response_items` (§6); anything above it is silently clamped by Gitea. */
  pageSize: number
}

/** EVERY row of a paginated GET, following `Link` and `X-Total-Count`; never a partial listing. */
export async function giteaPagedGet<T>(path: string, opts: PagedOpts): Promise<T[]> {
  const deadline = Date.now() + LISTING_BUDGET_MS
  const rows: T[] = []
  let page = 1
  for (let requests = 0; requests < MAX_PAGES; requests++) {
    const budget = deadline - Date.now()
    if (budget <= 0) throw new GiteaApiError('gitea listing exceeded its time budget', 0, 'INTERNAL', true)
    const query = `${path.includes('?') ? '&' : '?'}page=${page}&limit=${opts.pageSize}`
    const res = await giteaFetch(`${path}${query}`, {
      token: opts.token,
      timeoutMs: Math.min(TIMEOUT_MS, budget),
      client: opts.client
    })
    if (!res.ok) throw await giteaError(res)
    const batch = (await res.json()) as T[]
    if (!Array.isArray(batch)) throw new GiteaApiError('gitea listing is not an array', 0, 'INTERNAL', false)
    rows.push(...batch)
    if (batch.length === 0) return rows
    const totalHeader = res.headers.get('x-total-count')
    const total = totalHeader !== null && /^\d+$/.test(totalHeader) ? Number(totalHeader) : null
    if (total !== null && rows.length >= total) return rows
    const linked = nextPageOfLink(res.headers.get('link'))
    // A listing may advertise a total but no Link (the webhooks): an unreached total keeps going; with neither, a short page ends.
    const next = linked ?? (total !== null ? page + 1 : batch.length < opts.pageSize ? null : page + 1)
    if (next === null) return rows
    // A header that does not advance would spin or silently truncate: refuse.
    if (next <= page) throw new GiteaApiError('gitea pagination did not advance', 0, 'INTERNAL', true)
    page = next
  }
  throw new GiteaApiError(`gitea listing exceeds ${MAX_PAGES} pages`, 0, 'INTERNAL', true)
}

/** One page of one row: the cheapest read that exercises a listing's scope category (§4.1 scope verification). */
export async function giteaProbeListing(token: string, path: string, client: GiteaApiClient): Promise<void> {
  await giteaRequest<unknown[]>(`${path}?page=1&limit=1`, { token, client })
}

/** Prove a write scope with no side effect (§4.1): Gitea checks the scope before the repository resolves, so a write against a nonexistent one answers the scope 403 or the 404. */
export async function giteaProbeWriteScope(token: string, path: string, client: GiteaApiClient): Promise<void> {
  try {
    await giteaRequest<unknown>(path, { method: 'POST', token, body: {}, client })
  } catch (e) {
    if (e instanceof GiteaApiError && (e.code === 'NOT_FOUND' || e.code === 'VALIDATION' || e.code === 'FORBIDDEN')) {
      return
    }
    throw e
  }
}

/** The instance's paging ceiling (`GET /settings/api`), read with the token when there is one; the Gitea default when it cannot be read. */
export async function giteaPageSize(client: GiteaApiClient, token: string | null = null): Promise<number> {
  try {
    const settings = await giteaRequest<{ max_response_items?: unknown }>('/settings/api', { token, client })
    const items = settings?.max_response_items
    return typeof items === 'number' && Number.isInteger(items) && items > 0 ? items : GITEA_DEFAULT_PAGE_SIZE
  } catch {
    return GITEA_DEFAULT_PAGE_SIZE
  }
}

/** The instance's self-reported version (`GET /version`, §3) — anonymous by default, but an instance that requires sign-in answers only with the token. */
export async function giteaVersion(client: GiteaApiClient, token: string | null = null): Promise<string> {
  const body = await giteaRequest<{ version?: unknown }>('/version', { token, client })
  if (typeof body?.version !== 'string') {
    throw new GiteaApiError('gitea /version response carries no version', 0, 'INTERNAL', false)
  }
  return body.version
}

export interface GiteaUser {
  id: number
  login: string
  full_name?: string
}

function asUser(body: unknown, what: string): GiteaUser {
  const user = body as Partial<GiteaUser> | undefined
  if (typeof user?.id !== 'number' || typeof user.login !== 'string') {
    throw new GiteaApiError(`gitea ${what} response is not a user`, 0, 'INTERNAL', false)
  }
  return user as GiteaUser
}

/** The token's own user (`GET /user`) — the bot identity of §4.1; needs `read:user`. */
export async function giteaCurrentUser(token: string, client: GiteaApiClient): Promise<GiteaUser> {
  return asUser(await giteaRequest('/user', { token, client }), '/user')
}

/** One user by login (`GET /users/:username`); null on 404. The §8 username-to-id re-resolution. */
export async function giteaUser(token: string, username: string, client: GiteaApiClient): Promise<GiteaUser | null> {
  try {
    return asUser(await giteaRequest(`/users/${encodeURIComponent(username)}`, { token, client }), '/users')
  } catch (e) {
    if (e instanceof GiteaApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

export interface GiteaRepository {
  id: number
  full_name: string
  name?: string
  owner?: { id?: number; login?: string }
  clone_url?: string
  html_url?: string
  default_branch?: string
  private?: boolean
  archived?: boolean
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean }
}

export interface GiteaOrganization {
  id: number
  name?: string
  username?: string
}

/** The login the organization's repositories are listed under. */
export function giteaOrganizationName(org: GiteaOrganization): string | null {
  return org.username ?? org.name ?? null
}

/** `GET /user/repos`, every page — the token's `read:repository` probe and half of the picker (§6). */
export async function giteaListUserRepositories(
  token: string,
  client: GiteaApiClient,
  pageSize: number
): Promise<GiteaRepository[]> {
  return giteaPagedGet<GiteaRepository>('/user/repos', { token, client, pageSize })
}

/** `GET /user/orgs`, every page — needs `read:user` AND `read:organization` together (§16). */
export async function giteaListUserOrganizations(
  token: string,
  client: GiteaApiClient,
  pageSize: number
): Promise<GiteaOrganization[]> {
  return giteaPagedGet<GiteaOrganization>('/user/orgs', { token, client, pageSize })
}

/** `GET /orgs/:org/repos`, every page — organization-scoped despite listing repositories (§16). */
export async function giteaListOrganizationRepositories(
  token: string,
  org: string,
  client: GiteaApiClient,
  pageSize: number
): Promise<GiteaRepository[]> {
  return giteaPagedGet<GiteaRepository>(`/orgs/${encodeURIComponent(org)}/repos`, { token, client, pageSize })
}

/** One repository by numeric id (`GET /repositories/:id`, rename-proof); null on a definitive 404. */
export async function giteaRepositoryById(
  token: string,
  repoId: bigint,
  client: GiteaApiClient
): Promise<GiteaRepository | null> {
  try {
    return await giteaRequest<GiteaRepository>(`/repositories/${repoId}`, { token, client })
  } catch (e) {
    if (e instanceof GiteaApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

/** One repository by path, ANONYMOUSLY — resolves public repositories only; null when it is not one. */
export async function giteaPublicRepository(
  owner: string,
  repo: string,
  client: GiteaApiClient
): Promise<GiteaRepository | null> {
  try {
    return await giteaRequest<GiteaRepository>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      token: null,
      client
    })
  } catch (e) {
    if (
      e instanceof GiteaApiError &&
      (e.code === 'NOT_FOUND' || e.code === 'AUTH_REJECTED' || e.code === 'FORBIDDEN')
    ) {
      return null
    }
    throw e
  }
}

/** One repository by path AS THE BOT (`GET /repos/:owner/:repo`); null when the bot cannot see it — the first-use read of §6. */
export async function giteaRepositoryByPath(
  token: string,
  owner: string,
  repo: string,
  client: GiteaApiClient
): Promise<GiteaRepository | null> {
  try {
    return await giteaRequest<GiteaRepository>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      token,
      client
    })
  } catch (e) {
    if (e instanceof GiteaApiError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')) return null
    throw e
  }
}

/** The first page of a repository's branch or tag names, as the GitHub preview lists them; anonymous when `token` is null. */
export async function giteaRepositoryRefNames(
  token: string | null,
  owner: string,
  repo: string,
  kind: 'branches' | 'tags',
  client: GiteaApiClient
): Promise<string[]> {
  const rows = await giteaRequest<Array<{ name?: unknown }>>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${kind}?page=1&limit=100`,
    { token, client }
  )
  return Array.isArray(rows) ? rows.flatMap((row) => (typeof row.name === 'string' ? [row.name] : [])) : []
}

/** Every file path at a ref (`GET /repos/:owner/:repo/git/trees/:ref`), following `truncated`; never a partial listing. */
export async function giteaRepositoryBlobPaths(
  token: string | null,
  owner: string,
  repo: string,
  ref: string | undefined,
  client: GiteaApiClient
): Promise<string[]> {
  const tree = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref ?? 'HEAD')}`
  const deadline = Date.now() + LISTING_BUDGET_MS
  const paths: string[] = []
  for (let page = 1; page <= MAX_PAGES && Date.now() < deadline; page++) {
    const body = await giteaRequest<{ tree?: Array<{ path?: unknown; type?: unknown }> | null; truncated?: unknown }>(
      `${tree}?recursive=true&per_page=1000&page=${page}`,
      { token, client }
    )
    const rows = body?.tree ?? []
    paths.push(...rows.flatMap((row) => (row.type === 'blob' && typeof row.path === 'string' ? [row.path] : [])))
    if (body?.truncated !== true || rows.length === 0) return paths
  }
  throw new GiteaApiError('gitea tree listing exceeds its bounds', 0, 'INTERNAL', true)
}

/** The `owner/repo` halves of a repository path; null unless it has exactly two segments. */
export function splitGiteaRepoPath(path: string): { owner: string; repo: string } | null {
  const segments = path.split('/')
  if (segments.length !== 2 || !segments[0] || !segments[1]) return null
  return { owner: segments[0], repo: segments[1] }
}

export type GiteaPermission = 'none' | 'read' | 'write' | 'admin' | 'owner'

export interface GiteaCollaboratorPermission {
  permission: GiteaPermission
  role_name?: string
  user?: { id?: number; login?: string }
}

/** Every answer of the permission lookup the collaborator gate accepts (§8). */
const ACCEPTED_PERMISSIONS: ReadonlySet<string> = new Set(['write', 'admin', 'owner'])

export function giteaPermissionAdmits(permission: string | undefined): boolean {
  return permission !== undefined && ACCEPTED_PERMISSIONS.has(permission)
}

/** `GET /repos/:owner/:repo/collaborators/:username/permission` — the live collaborator gate of §8.
 *  Needs the bot to hold `admin` on the repository (§4.4): a 403 here is `admin_lost`, not a denial. */
export async function giteaCollaboratorPermission(
  token: string,
  owner: string,
  repo: string,
  username: string,
  client: GiteaApiClient
): Promise<GiteaCollaboratorPermission> {
  const answer = await giteaRequest<GiteaCollaboratorPermission>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(username)}/permission`,
    { token, client }
  )
  if (typeof answer?.permission !== 'string') {
    throw new GiteaApiError('gitea permission response carries no permission', 0, 'INTERNAL', false)
  }
  return answer
}

// ── organization teams — the gate's fallback (§8) ─────────────────────────────

export interface GiteaTeam {
  id: number
  name?: string
  /** The flat access mode; `read` for every General Access team on Gitea ≥ 1.24 (go-gitea/gitea#34128). */
  permission?: string
  /** The per-unit grants (`"repo.code": "write"`, …) the flat mode stopped reflecting. */
  units_map?: Record<string, string>
  includes_all_repositories?: boolean
  /** `public` | `limited` | `private` on 1.27+; decides what a non-owner bot may read. */
  visibility?: string
}

/** The unit whose grant is push permission — the same bar `write` sets on the collaborator lookup. */
const CODE_UNIT = 'repo.code'

/** Whether a team reaches the write bar: `repo.code` at write or above, or a flat admin/owner mode; pull or issue write alone never counts. */
export function giteaTeamUnitAdmits(
  unitsMap: Record<string, string> | undefined,
  flatPermission: string | undefined
): boolean {
  if (flatPermission === 'admin' || flatPermission === 'owner') return true
  return giteaPermissionAdmits(unitsMap?.[CODE_UNIT])
}

function isTeam(row: unknown): row is GiteaTeam {
  return typeof (row as Partial<GiteaTeam> | null)?.id === 'number'
}

/** `GET /repos/:owner/:repo/teams` — every team in ONE response (Gitea does not page this listing); a personal repository's 405 is no teams. */
export async function giteaListRepositoryTeams(
  token: string,
  owner: string,
  repo: string,
  client: GiteaApiClient
): Promise<GiteaTeam[]> {
  let rows: unknown
  try {
    rows = await giteaRequest<unknown>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/teams`, {
      token,
      client
    })
  } catch (e) {
    if (e instanceof GiteaApiError && e.status === 405) return []
    throw e
  }
  if (!Array.isArray(rows)) throw new GiteaApiError('gitea teams listing is not an array', 0, 'INTERNAL', false)
  return rows.filter(isTeam)
}

/** One team by id (`GET /teams/:id`); null when the bot cannot read it — 404 for a non-member bot, 403 for an org member the visibility excludes. */
export async function giteaTeam(token: string, teamId: number, client: GiteaApiClient): Promise<GiteaTeam | null> {
  try {
    const team = await giteaRequest<unknown>(`/teams/${teamId}`, { token, client })
    if (!isTeam(team)) throw new GiteaApiError('gitea team response is not a team', 0, 'INTERNAL', false)
    return team
  } catch (e) {
    if (e instanceof GiteaApiError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')) return null
    throw e
  }
}

/** `GET /teams/:id/members/:username` — the user when a member; null on the 404 Gitea also answers for a team the bot cannot see, so read the team first. */
export async function giteaTeamMember(
  token: string,
  teamId: number,
  username: string,
  client: GiteaApiClient
): Promise<GiteaUser | null> {
  try {
    return asUser(
      await giteaRequest(`/teams/${teamId}/members/${encodeURIComponent(username)}`, { token, client }),
      '/teams/:id/members'
    )
  } catch (e) {
    if (e instanceof GiteaApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

// ── the managed webhook (§7) ──────────────────────────────────────────────────

export interface GiteaWebhook {
  id: number
  type?: string
  active?: boolean
  events?: string[]
  config?: { url?: string; content_type?: string }
}

export interface GiteaWebhookSpec {
  url: string
  secret: string
  events: readonly string[]
}

/** What an edit may change (§7): `editHook` rebuilds the subscription from `events` and never touches the secret. */
export interface GiteaWebhookEdit {
  url: string
  events: readonly string[]
  active: boolean
}

function hooksPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks`
}

/** Create the managed webhook: the secret is set HERE and only here (§7). `active: true` is explicit because the API default is inactive. */
export async function giteaCreateWebhook(
  token: string,
  owner: string,
  repo: string,
  spec: GiteaWebhookSpec,
  client: GiteaApiClient
): Promise<GiteaWebhook> {
  return giteaRequest<GiteaWebhook>(hooksPath(owner, repo), {
    method: 'POST',
    token,
    body: {
      type: 'gitea',
      config: { url: spec.url, content_type: 'json', secret: spec.secret },
      events: [...spec.events],
      active: true
    },
    client
  })
}

/** `PATCH` of what an edit can change: `events` always (the provider rebuilds the subscription from it), the secret never (`editHook` ignores it, hence §7's replacement). */
export async function giteaUpdateWebhook(
  token: string,
  owner: string,
  repo: string,
  webhookId: bigint,
  edit: GiteaWebhookEdit,
  client: GiteaApiClient
): Promise<GiteaWebhook> {
  return giteaRequest<GiteaWebhook>(`${hooksPath(owner, repo)}/${webhookId}`, {
    method: 'PATCH',
    token,
    body: { config: { url: edit.url, content_type: 'json' }, events: [...edit.events], active: edit.active },
    client
  })
}

/** One webhook by id (`GET /hooks/:id`) — the read-back that catches silently dropped events (§7). */
export async function giteaWebhook(
  token: string,
  owner: string,
  repo: string,
  webhookId: bigint,
  client: GiteaApiClient
): Promise<GiteaWebhook | null> {
  try {
    return await giteaRequest<GiteaWebhook>(`${hooksPath(owner, repo)}/${webhookId}`, { token, client })
  } catch (e) {
    if (e instanceof GiteaApiError && e.code === 'NOT_FOUND') return null
    throw e
  }
}

/** ALL pages of the repository's webhooks — crash-left create reconciliation by exact URL. */
export async function giteaListWebhooks(
  token: string,
  owner: string,
  repo: string,
  client: GiteaApiClient,
  pageSize: number
): Promise<GiteaWebhook[]> {
  return giteaPagedGet<GiteaWebhook>(hooksPath(owner, repo), { token, client, pageSize })
}

export async function giteaDeleteWebhook(
  token: string,
  owner: string,
  repo: string,
  webhookId: bigint,
  client: GiteaApiClient
): Promise<void> {
  await giteaRequest<void>(`${hooksPath(owner, repo)}/${webhookId}`, { method: 'DELETE', token, client })
}

/** Fire one provider test delivery (`POST /hooks/:id/tests`, §6 step 4). */
export async function giteaTestWebhook(
  token: string,
  owner: string,
  repo: string,
  webhookId: bigint,
  client: GiteaApiClient
): Promise<void> {
  await giteaRequest<void>(`${hooksPath(owner, repo)}/${webhookId}/tests`, { method: 'POST', token, client })
}

// ── commit statuses (§10.4) ──────────────────────────────────────────────────

/** The states `POST …/statuses/:sha` accepts; `warning` is never written (§10.4). */
export type GiteaCommitStatusState = 'pending' | 'success' | 'error' | 'failure' | 'warning'

export interface GiteaCommitStatusSpec {
  context: string
  state: GiteaCommitStatusState
  description: string
  target_url?: string
}

export interface GiteaCommitStatus {
  id: number | string
  /** The wire names the state `status`. */
  status?: string
  context?: string
  description?: string
  target_url?: string
  creator?: { id?: number | string }
  created_at?: string
}

function statusesPath(owner: string, repo: string, sha: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/statuses/${encodeURIComponent(sha)}`
}

/** Append one commit status (`POST …/statuses/:sha`); Gitea keeps the history and shows the latest per context. */
export async function giteaCreateCommitStatus(
  token: string,
  owner: string,
  repo: string,
  sha: string,
  spec: GiteaCommitStatusSpec,
  client: GiteaApiClient
): Promise<GiteaCommitStatus> {
  return giteaRequest<GiteaCommitStatus>(statusesPath(owner, repo, sha), { method: 'POST', token, body: spec, client })
}

/** Every status row on one commit (`GET …/statuses/:sha`), all pages — the reconciliation read of §10.4. */
export async function giteaListCommitStatuses(
  token: string,
  owner: string,
  repo: string,
  sha: string,
  client: GiteaApiClient,
  pageSize: number
): Promise<GiteaCommitStatus[]> {
  return giteaPagedGet<GiteaCommitStatus>(statusesPath(owner, repo, sha), { token, client, pageSize })
}
