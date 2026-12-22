/**
 * Stateful fake GitLab edge for integration tests — the `FetchLike` twin of
 * the recording GitHub stubs (M2 test infrastructure). Serves OAuth token
 * exchange, the current user, project reads/search, effective membership, and
 * the §10.2 administration surface (service accounts, PATs, webhooks) with
 * scriptable failures. Grows with the milestones; the real-GitLab contract
 * suite stays §23's job.
 *
 * Route matching is base-relative, so the same fake serves a GitLab.com base
 * and a path-prefixed self-managed one (§24.1); `baseUrl` is the instance its
 * own payload URLs compose against.
 */
import { GitlabApiClient, type FetchLike } from '../../src/gitlab/api.js'

export interface FakeGitlabOptions {
  projectId?: number
  path?: string
  /** The instance this fake stands in for; default GitLab.com. */
  baseUrl?: string
  /** What `GET /version` reports initially (§24.2). Default is at the floor; a
   *  below-floor or unreadable string is how the refusal path is driven. */
  version?: string
  /** Per-project paths, for a test holding more than one binding; `path` is the fallback. */
  pathById?: Record<string, string>
  /** Paths the UNAUTHENTICATED project read resolves — the anonymous public probe
   *  the workspace derivation runs for an unbound path (git-workspace-model.md §6).
   *  Every other path answers 404, so an unbound private project refuses. */
  publicPaths?: Record<string, number>
  /** Repository contents by numeric id or namespaced path: blob paths at the default ref plus branch and tag names. */
  repositories?: Record<string, { files: string[]; branches?: string[]; tags?: string[] }>
  accessLevel?: number
  namespaceKind?: 'group' | 'user'
  /** The groups the group reads and the owned-group listing answer with (§8.3). */
  groups?: { id: number; parent_id: number | null; full_path: string }[]
  /** Refuse every group membership write: the connection's user is no Owner, or the group locks membership. */
  refuseGroupMembers?: boolean
  /** Fail group membership removal with a 500, leaving it to the sweep. */
  failGroupMemberRemoval?: boolean
  /** Fail every new direct project membership with a 500. */
  failProjectMemberCreate?: boolean
  /** Refuse service-account creation (Owner verification, §5). */
  refuseServiceAccountCreate?: boolean
  /** §24.3 admin-only instance: creating a service account or one of its tokens
   *  is reserved for an instance administrator, so both answer 403. */
  adminOnly?: boolean
  /** Refuse service-account creation for the root's 100-account quota (§7.2). */
  refuseServiceAccountQuota?: boolean
  /** Return this expires_at instead of echoing the request (out-of-policy). */
  patExpiryOverride?: string | null
  /** §24.3 instance token-lifetime cap: grant an EARLIER expiry than requested. */
  patLifetimeCapDays?: number
  /** §24.3: reject the create outright for exceeding that cap instead of clamping. */
  refusePatLifetime?: boolean
  /** The clock the lifetime cap measures from; defaults to the wall clock. */
  now?: () => number
  /** Fail PAT revocations with a 500 (ambiguous cleanup). */
  failTokenRevoke?: boolean
  /** GitLab deletes a user asynchronously: accept the DELETE but keep listing
   *  the account until `settleServiceAccountDeletions()` runs. */
  deferServiceAccountDeletion?: boolean
  /** Refuse the display-name rename (older provider, or a locked account). */
  refuseServiceAccountRename?: boolean
  /** Create the account, then fail the response — the ambiguous create (§7.2). */
  ambiguousServiceAccountCreate?: boolean
  /** Refuse the username convergence specifically (the name is taken). */
  refuseServiceAccountUsernameChange?: boolean
  /** Observe the row the moment the provider sees a service-account PATCH. */
  onServiceAccountPatch?: () => Promise<void>
  /** Act between the pages of a paginated listing — a peer that moves while an
   *  exhaustive read is in flight (§7.2). */
  onListPage?: (resource: 'service_accounts' | 'personal_access_tokens' | 'hooks', page: number) => Promise<void>
  /** Answer the avatar endpoint 404 — a provider that does not offer it. */
  avatarEndpointUnsupported?: boolean
  /** Refuse the avatar upload with a definitive 400. */
  refuseAvatarUpload?: boolean
}

/** GitLab-shaped paging: one `per_page` slice plus `x-next-page`, empty on the
 *  last page. Listings the recovery predicates read must follow it (§7.2). */
const pageOf = (url: string): number => Number(new URL(url).searchParams.get('page') ?? '1')

function page<T>(url: string, rows: readonly T[]): Response {
  const params = new URL(url).searchParams
  const perPage = Number(params.get('per_page') ?? '20')
  const index = Number(params.get('page') ?? '1')
  const next = index * perPage < rows.length ? String(index + 1) : ''
  return Response.json(rows.slice((index - 1) * perPage, index * perPage), { headers: { 'x-next-page': next } })
}

export class FakeGitlab {
  readonly opts: Required<
    Pick<FakeGitlabOptions, 'projectId' | 'path' | 'accessLevel' | 'namespaceKind' | 'baseUrl' | 'version'>
  > &
    FakeGitlabOptions
  /** The base-bound client every collaborator under test shares. */
  readonly api: GitlabApiClient
  /** What `GET /version` answers NOW — assign it mid-test to downgrade (§24.2). */
  version: string
  serviceAccounts: { id: number; username: string; name: string }[] = []
  tokens = new Map<number, { name: string; scopes: string[]; expires_at: string; revoked: boolean; user_id: number }>()
  webhooks = new Map<
    number,
    { projectId: number; url: string; token: string; events: Record<string, boolean>; tested: number }
  >()
  members = new Map<number, number>() // userId → access_level
  removedMembers: number[] = []
  groupMembers = new Map<number, Map<number, number>>() // groupId → userId → access_level
  deletedServiceAccounts: number[] = []
  /** Every accepted `PUT /user/avatar`, by the PAT that presented it (§7.3:
   *  only an account's own `api` token may wear its avatar). */
  avatarUploads: { token: string | null; bytes: number }[] = []
  /** Every call the CP made, with the bearer it presented — WHICH token a check
   *  used is part of the contract (§9.4 takeover proves the caller's own access). */
  requests: { method: string; url: string; token: string | null }[] = []
  private nextId = 5000

  constructor(options: FakeGitlabOptions = {}) {
    this.opts = {
      projectId: options.projectId ?? 4455667,
      path: options.path ?? 'example-group/example-project',
      accessLevel: options.accessLevel ?? 50,
      namespaceKind: options.namespaceKind ?? 'group',
      baseUrl: options.baseUrl ?? 'https://gitlab.com',
      version: options.version ?? '19.1.0-ee',
      ...options
    }
    this.version = this.opts.version
    this.api = new GitlabApiClient(this.opts.baseUrl, this.fetch())
  }

  /** The highest role a user inherits below the groups they belong to; 0 when none. */
  private inheritedLevel(path: string, userId: number): number {
    const above = (this.opts.groups ?? []).filter((group) => path.startsWith(`${group.full_path}/`))
    return Math.max(0, ...above.map((group) => this.groupMembers.get(group.id)?.get(userId) ?? 0))
  }

  /** One project's namespaced path — per-id when a test holds several bindings.
   *  Public because a workspace is addressed BY URL now (git-workspace-model.md §5),
   *  so a test composing that address needs the path this fake will answer with. */
  pathFor(projectId: number | bigint): string {
    return this.opts.pathById?.[String(projectId)] ?? this.opts.path
  }

  /** §24.3: an instance maximum token lifetime clamps the requested expiry down;
   *  anything at or under the cap is granted exactly as asked. */
  private grantedExpiry(requested: unknown): unknown {
    const capDays = this.opts.patLifetimeCapDays
    if (capDays === undefined) return requested
    const cap = new Date((this.opts.now?.() ?? Date.now()) + capDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    return typeof requested === 'string' && requested <= cap ? requested : cap
  }

  /** The asynchronous half of a deferred deletion finally landing. */
  settleServiceAccountDeletions(): void {
    this.serviceAccounts = this.serviceAccounts.filter((account) => !this.deletedServiceAccounts.includes(account.id))
  }

  fetch(): FetchLike {
    return async (url, init) => {
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : ''
      const authorization = (init?.headers as Record<string, string> | undefined)?.authorization
      this.requests.push({ method, url, token: authorization?.replace(/^Bearer /, '') ?? null })
      const json = (): Record<string, unknown> => {
        try {
          return JSON.parse(body) as Record<string, unknown>
        } catch {
          return {}
        }
      }

      if (url.endsWith('/oauth/token')) {
        return Response.json({
          access_token: 'at-1',
          refresh_token: 'rt-1',
          expires_in: 7200,
          created_at: Math.floor(Date.now() / 1000),
          scope: 'api'
        })
      }
      if (url.endsWith('/oauth/revoke')) return Response.json({})
      if (url.endsWith('/api/v4/user')) return Response.json({ id: 4242, username: 'example-admin' })
      if (url.endsWith('/api/v4/version')) {
        return Response.json({ version: this.version, revision: 'abc1234' })
      }

      if (/\/api\/v4\/projects\/\d+\/members\/all\/\d+$/.test(url)) {
        const userId = Number(/members\/all\/(\d+)$/.exec(url)![1])
        const inherited = this.inheritedLevel(this.pathFor(Number(/projects\/(\d+)/.exec(url)![1])), userId)
        const held = Math.max(this.members.get(userId) ?? 0, inherited)
        const level = held > 0 ? held : userId === 4242 ? this.opts.accessLevel : null
        if (level === null) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({ access_level: level, state: 'active', expires_at: null })
      }
      if (/\/api\/v4\/projects\/\d+\/members\/\d+$/.test(url) && method === 'GET') {
        // The DIRECT membership read: this fake tracks only direct rows.
        const userId = Number(/members\/(\d+)$/.exec(url)![1])
        const level = this.members.get(userId)
        if (level === undefined) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({ id: userId, access_level: level, state: 'active' })
      }
      if (/\/api\/v4\/projects\/\d+\/members$/.test(url) && method === 'POST') {
        const payload = json()
        if (this.opts.failProjectMemberCreate) return Response.json({ message: 'error' }, { status: 500 })
        const inherited = this.inheritedLevel(
          this.pathFor(Number(/projects\/(\d+)/.exec(url)![1])),
          Number(payload.user_id)
        )
        if (Number(payload.access_level) < inherited) return Response.json({ message: 'too low' }, { status: 400 })
        this.members.set(Number(payload.user_id), Number(payload.access_level))
        return Response.json({ id: payload.user_id, access_level: payload.access_level, state: 'active' })
      }
      if (/\/api\/v4\/projects\/\d+\/members\/\d+$/.test(url) && method === 'PUT') {
        const userId = Number(/members\/(\d+)$/.exec(url)![1])
        this.members.set(userId, Number(json().access_level))
        return Response.json({ id: userId, access_level: json().access_level, state: 'active' })
      }
      if (/\/api\/v4\/projects\/\d+\/members\/\d+$/.test(url) && method === 'DELETE') {
        const userId = Number(/members\/(\d+)$/.exec(url)![1])
        if (!this.members.delete(userId)) return Response.json({ message: 'Not Found' }, { status: 404 })
        this.removedMembers.push(userId)
        return new Response(null, { status: 204 })
      }

      if (/\/api\/v4\/groups\?/.test(url)) return page(url, this.opts.groups ?? [])
      const groupRead = /\/api\/v4\/groups\/(\d+)\?with_projects=false$/.exec(url)
      if (groupRead) {
        const group = this.opts.groups?.find((candidate) => candidate.id === Number(groupRead[1]))
        return group ? Response.json(group) : Response.json({ message: '404 Group Not Found' }, { status: 404 })
      }
      const groupProjects = /\/api\/v4\/groups\/(\d+)\/projects\?/.exec(url)
      if (groupProjects) {
        const group = this.opts.groups?.find((candidate) => candidate.id === Number(groupProjects[1]))
        if (!group) return Response.json({ message: '404 Group Not Found' }, { status: 404 })
        const below = Object.entries(this.opts.pathById ?? {}).filter(([, path]) =>
          path.startsWith(`${group.full_path}/`)
        )
        return page(
          url,
          below.map(([id, path]) => ({
            id: Number(id),
            path_with_namespace: path,
            description: `About ${path}`,
            last_activity_at: '2026-08-20T00:00:00.000Z'
          }))
        )
      }
      const groupMember = /\/api\/v4\/groups\/(\d+)\/members(?:\/(?:all\/)?(\d+))?(?:\?.*)?$/.exec(url)
      if (groupMember) {
        const groupId = Number(groupMember[1])
        const members = this.groupMembers.get(groupId) ?? new Map<number, number>()
        this.groupMembers.set(groupId, members)
        const userId = Number(groupMember[2] ?? json().user_id)
        if (method !== 'GET' && this.opts.refuseGroupMembers) {
          return Response.json({ message: '403 Forbidden' }, { status: 403 })
        }
        if (method === 'DELETE') {
          if (this.opts.failGroupMemberRemoval) return Response.json({ message: 'error' }, { status: 500 })
          if (!members.delete(userId)) return Response.json({ message: 'Not Found' }, { status: 404 })
          return new Response(null, { status: 204 })
        }
        const path = this.opts.groups?.find((group) => group.id === groupId)?.full_path ?? ''
        const inherited = this.inheritedLevel(path, userId)
        if (method !== 'GET') {
          const wanted = Number(json().access_level)
          if (wanted < inherited) return Response.json({ message: 'too low' }, { status: 400 })
          if (method === 'PUT' && !members.has(userId)) {
            return Response.json({ message: 'Not Found' }, { status: 404 })
          }
          members.set(userId, wanted)
        }
        const direct = members.get(userId)
        const level = url.includes('/members/all/') ? Math.max(direct ?? 0, inherited) || undefined : direct
        if (level === undefined) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({ id: userId, access_level: level, state: 'active', expires_at: null })
      }

      if (/\/api\/v4\/projects\/\d+\/hooks\?/.test(url) && method === 'GET') {
        const projectId = Number(/projects\/(\d+)\//.exec(url)![1])
        // Real GitLab scopes the listing to the addressed project.
        return page(
          url,
          [...this.webhooks.entries()]
            .filter(([, hook]) => hook.projectId === projectId)
            .map(([id, hook]) => ({ id, url: hook.url }))
        )
      }
      if (/\/api\/v4\/projects\/\d+\/hooks$/.test(url) && method === 'POST') {
        const projectId = Number(/projects\/(\d+)\//.exec(url)![1])
        const id = ++this.nextId
        const payload = json()
        this.webhooks.set(id, {
          projectId,
          url: String(payload.url),
          token: String(payload.signing_token),
          events: payload as Record<string, boolean>,
          tested: 0
        })
        return Response.json({ id, url: payload.url })
      }
      if (/\/api\/v4\/projects\/\d+\/hooks\/\d+\/test\/\w+$/.test(url) && method === 'POST') {
        const id = Number(/hooks\/(\d+)\/test/.exec(url)![1])
        const hook = this.webhooks.get(id)
        if (!hook) return Response.json({ message: 'Not Found' }, { status: 404 })
        hook.tested += 1
        return Response.json({})
      }
      if (/\/api\/v4\/projects\/\d+\/hooks\/\d+$/.test(url)) {
        const projectId = Number(/projects\/(\d+)\//.exec(url)![1])
        const id = Number(/hooks\/(\d+)$/.exec(url)![1])
        // Project-scoped authority: another project's hook id resolves 404.
        if (this.webhooks.get(id)?.projectId !== projectId) {
          return Response.json({ message: 'Not Found' }, { status: 404 })
        }
        if (method === 'DELETE') {
          this.webhooks.delete(id)
          return Response.json({})
        }
        if (method === 'PUT') {
          const payload = json()
          this.webhooks.set(id, {
            projectId,
            url: String(payload.url),
            token: String(payload.signing_token),
            events: payload as Record<string, boolean>,
            tested: this.webhooks.get(id)?.tested ?? 0
          })
          return Response.json({ id, url: payload.url })
        }
      }

      const repoRead = /\/api\/v4\/projects\/([^/?]+)\/repository\/(tree|branches|tags)\?/.exec(url)
      if (repoRead && method === 'GET') {
        const key = decodeURIComponent(repoRead[1]!)
        // A private project reads only with a bearer, as real GitLab answers 404 to an anonymous read.
        const repo = /^\d+$/.test(key) && !authorization ? undefined : this.opts.repositories?.[key]
        if (!repo) return Response.json({ message: '404 Project Not Found' }, { status: 404 })
        if (repoRead[2] === 'tree')
          return page(
            url,
            repo.files.map((path) => ({ path, type: 'blob' }))
          )
        const names = repoRead[2] === 'branches' ? (repo.branches ?? ['main']) : (repo.tags ?? [])
        return Response.json(names.map((name) => ({ name })))
      }
      if (/\/api\/v4\/projects\/\d+$/.test(url)) {
        const id = Number(/projects\/(\d+)$/.exec(url)![1])
        const path = this.pathFor(id)
        return Response.json({
          id,
          path_with_namespace: path,
          default_branch: 'main',
          http_url_to_repo: `${this.opts.baseUrl}/${path}.git`,
          namespace: {
            id: 900,
            parent_id: null,
            kind: this.opts.namespaceKind,
            full_path: path.split('/')[0]!
          }
        })
      }
      // One project by URL-ENCODED PATH — the anonymous public probe. Unknown ⇒ 404.
      const byPath = /\/api\/v4\/projects\/([^/?]+)$/.exec(url)
      if (byPath && !/^\d+$/.test(byPath[1]!)) {
        const path = decodeURIComponent(byPath[1]!)
        const held = Object.entries(this.opts.pathById ?? {}).find(([, known]) => known === path)?.[0]
        const id = this.opts.publicPaths?.[path] ?? (authorization && held ? Number(held) : undefined)
        if (id === undefined) return Response.json({ message: '404 Project Not Found' }, { status: 404 })
        return Response.json({
          id,
          path_with_namespace: path,
          default_branch: 'main',
          http_url_to_repo: `${this.opts.baseUrl}/${path}.git`,
          namespace: { id: 900, parent_id: null, kind: this.opts.namespaceKind, full_path: path.split('/')[0]! }
        })
      }
      if (url.includes('/api/v4/projects?')) {
        return Response.json([
          {
            id: this.opts.projectId,
            path_with_namespace: this.opts.path,
            default_branch: 'main',
            last_activity_at: '2026-08-20T00:00:00.000Z'
          }
        ])
      }

      if (/\/api\/v4\/groups\/\d+\/service_accounts\?/.test(url)) {
        await this.opts.onListPage?.('service_accounts', pageOf(url))
        return page(url, this.serviceAccounts)
      }
      if (/\/api\/v4\/groups\/\d+\/service_accounts$/.test(url) && method === 'POST') {
        if (this.opts.refuseServiceAccountQuota) {
          return Response.json({ message: 'Maximum number of service accounts reached' }, { status: 400 })
        }
        if (this.opts.refuseServiceAccountCreate || this.opts.adminOnly) {
          return Response.json({ message: 'forbidden' }, { status: 403 })
        }
        const payload = json()
        const username = String(payload.username)
        if (this.serviceAccounts.some((existing) => existing.username === username)) {
          return Response.json({ message: 'Username has already been taken' }, { status: 409 })
        }
        const account = { id: ++this.nextId, username, name: String(payload.name) }
        this.serviceAccounts.push(account)
        // The account landed but the answer did not — what recovery must survive.
        if (this.opts.ambiguousServiceAccountCreate) {
          return Response.json({ message: 'gateway timeout' }, { status: 504 })
        }
        return Response.json(account, { status: 201 })
      }
      if (/\/api\/v4\/groups\/\d+\/service_accounts\/\d+$/.test(url) && method === 'PATCH') {
        const id = Number(/service_accounts\/(\d+)$/.exec(url)![1])
        const account = this.serviceAccounts.find((candidate) => candidate.id === id)
        if (!account) return Response.json({ message: 'Not Found' }, { status: 404 })
        if (this.opts.refuseServiceAccountRename) return Response.json({ message: 'forbidden' }, { status: 403 })
        await this.opts.onServiceAccountPatch?.()
        const patch = json()
        if (typeof patch.username === 'string') {
          if (this.opts.refuseServiceAccountUsernameChange) {
            return Response.json({ message: 'Username has already been taken' }, { status: 409 })
          }
          if (this.serviceAccounts.some((other) => other.id !== id && other.username === patch.username)) {
            return Response.json({ message: 'Username has already been taken' }, { status: 409 })
          }
          account.username = patch.username
        }
        if (typeof patch.name === 'string') account.name = patch.name
        return Response.json(account)
      }
      if (/\/api\/v4\/groups\/\d+\/service_accounts\/\d+$/.test(url) && method === 'DELETE') {
        const id = Number(/service_accounts\/(\d+)$/.exec(url)![1])
        this.deletedServiceAccounts.push(id)
        // Real GitLab accepts the delete and removes the user later; a deferred
        // fake keeps it listed until the test says the deletion landed.
        if (!this.opts.deferServiceAccountDeletion) {
          this.serviceAccounts = this.serviceAccounts.filter((account) => account.id !== id)
        }
        return Response.json({})
      }
      if (/\/api\/v4\/groups\/\d+\/service_accounts\/\d+\/personal_access_tokens$/.test(url) && method === 'POST') {
        const userId = Number(/service_accounts\/(\d+)\//.exec(url)![1])
        if (this.opts.adminOnly) return Response.json({ message: 'forbidden' }, { status: 403 })
        if (this.opts.refusePatLifetime) {
          return Response.json({ message: 'expires_at exceeds the maximum allowable lifetime' }, { status: 400 })
        }
        const payload = json()
        const id = ++this.nextId
        const expires =
          this.opts.patExpiryOverride !== undefined
            ? this.opts.patExpiryOverride
            : this.grantedExpiry(payload.expires_at)
        this.tokens.set(id, {
          name: String(payload.name),
          scopes: payload.scopes as string[],
          expires_at: String(expires),
          revoked: false,
          user_id: userId
        })
        return Response.json(
          {
            id,
            name: payload.name,
            scopes: payload.scopes,
            active: true,
            revoked: false,
            expires_at: expires,
            user_id: userId,
            token: `glpat-${id}`
          },
          { status: 201 }
        )
      }
      if (/\/api\/v4\/groups\/\d+\/service_accounts\/\d+\/personal_access_tokens\?/.test(url)) {
        const userId = Number(/service_accounts\/(\d+)\//.exec(url)![1])
        await this.opts.onListPage?.('personal_access_tokens', pageOf(url))
        return page(
          url,
          [...this.tokens.entries()]
            .filter(([, t]) => t.user_id === userId)
            .map(([id, t]) => ({ id, ...t, active: !t.revoked }))
        )
      }
      if (
        /\/api\/v4\/groups\/\d+\/service_accounts\/\d+\/personal_access_tokens\/\d+$/.test(url) &&
        method === 'DELETE'
      ) {
        if (this.opts.failTokenRevoke) return Response.json({ message: 'error' }, { status: 500 })
        const userId = Number(/service_accounts\/(\d+)\//.exec(url)![1])
        const id = Number(/personal_access_tokens\/(\d+)$/.exec(url)![1])
        const token = this.tokens.get(id)
        // Group-scoped authority: only the owning service account's tokens resolve.
        if (!token || token.user_id !== userId) return Response.json({ message: 'Not Found' }, { status: 404 })
        token.revoked = true
        return new Response(null, { status: 204 })
      }
      if (url.endsWith('/api/v4/user/avatar') && method === 'PUT') {
        if (this.opts.avatarEndpointUnsupported) return Response.json({ message: '404 Not Found' }, { status: 404 })
        if (this.opts.refuseAvatarUpload) return Response.json({ message: 'avatar is invalid' }, { status: 400 })
        const form = init?.body instanceof FormData ? init.body : null
        const file = form?.get('avatar')
        if (!(file instanceof Blob)) return Response.json({ message: 'avatar is missing' }, { status: 400 })
        this.avatarUploads.push({
          token: authorization?.replace(/^Bearer /, '') ?? null,
          bytes: file.size
        })
        return Response.json({ id: 1, avatar_url: `${this.opts.baseUrl}/uploads/-/system/user/avatar/1/avatar.png` })
      }
      if (/\/api\/v4\/namespaces\/\d+$/.test(url)) {
        return Response.json({ id: 900, parent_id: null, kind: this.opts.namespaceKind, full_path: 'example-group' })
      }
      throw new Error(`fake gitlab: unexpected ${method} ${url}`)
    }
  }
}
