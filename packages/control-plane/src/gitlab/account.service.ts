/**
 * Per-agent GitLab runtime identity (gitlab-com-integration.md §7.2–§7.4,
 * §19.4): one group service account per (organization, agent, top-level group),
 * its project memberships, and the purpose-separated PATs it issues.
 *
 * Every account and PAT mutation — create, recover, rotate, display-name sync,
 * retire — runs under the ACCOUNT's own mutation lease, never a binding's; the
 * binding lease keeps owning membership and webhook work. Membership writers do
 * not take the account lease, so retirement cannot rely on rechecking emptiness:
 * a membership insert commits only against the row's current `active`
 * generation, while retirement compare-and-swaps `active`→`retiring` in the same
 * transaction that verifies the membership set is empty. A bind that loses that
 * race sees `retiring`, waits out the lease, and re-provisions a fresh generation.
 *
 * NEVER log token material or upstream token responses.
 */
import { randomBytes } from 'node:crypto'
import { AgentId, OrgId } from '../domain/ids.js'
import type { Clock } from '../domain/clock.js'
import type { SecretCipher } from '../secrets/cipher.js'
import { orgScope } from '../secrets/scope.js'
import type {
  AgentRecord,
  AgentRepo,
  GitlabAccountConsumer,
  GitlabAgentAccountRecord,
  GitlabAgentAccountRepo,
  GitlabAccountState,
  GitlabCredentialPurpose,
  GitlabInstanceStateRepo,
  GitlabProjectCredentialRepo,
  GitlabProjectCredentialSecretStore
} from '../persistence/ports.js'
import { GITLAB_CREATION_FORBIDDEN_STATE } from '../persistence/ports.js'
import {
  GitlabApiError,
  gitlabAccountUsernameMatchesScheme,
  gitlabAgentAccountDisplayName,
  gitlabAgentAccountUsername,
  gitlabCreateServiceAccount,
  gitlabCreateServiceAccountToken,
  gitlabDeleteServiceAccount,
  gitlabEffectiveGroupMembership,
  gitlabEffectiveMembership,
  gitlabEnsureGroupMember,
  gitlabEnsureMember,
  gitlabFindServiceAccount,
  gitlabGroup,
  gitlabListServiceAccountTokens,
  gitlabListServiceAccounts,
  gitlabRemoveGroupMember,
  gitlabRemoveMember,
  gitlabRevokeServiceAccountToken,
  gitlabRootNamespace,
  gitlabUpdateServiceAccount,
  membershipSatisfies,
  type GitlabApiClient,
  type GitlabServiceAccount
} from './api.js'
import { GitlabEffectBroker, type GitlabEffectOutcome } from './effect-broker.js'
import type { GitlabOauthService } from './oauth.service.js'
import { observeInstanceVersion } from './instance-version.js'
import { INSTANCE_VERSION_UNSUPPORTED_REASON, type GitlabInstanceVersion } from './version.js'

/** The exclusive account lease a run holds across its provider writes. */
export const ACCOUNT_LEASE_MS = 5 * 60 * 1000

/** How long a group grant's request keeps retrying a contended account before it reports it. */
const GROUP_GRANT_BUDGET_MS = 15_000

/** §7.3 v1 policy: every PAT is created with exactly this lifetime. */
export const PAT_LIFETIME_DAYS = 90

/** How long a recorded create window can still claim an account (§7.2). Bounded
 *  so a window left open by a dead process cannot adopt one created much later. */
export const CREATE_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000

const PURPOSE_SCOPES: Record<GitlabCredentialPurpose, string[]> = {
  read: ['read_api', 'read_repository'],
  git_write: ['write_repository'],
  effect: ['api']
}

const PURPOSES: readonly GitlabCredentialPurpose[] = ['read', 'git_write', 'effect']

/** The account was deleted at GitLab but is still listed: deletion is in flight. */
export const DELETION_PENDING_REASON = 'deletion_pending'

/** A consumer asked for an account whose retirement has not finished. Distinct
 *  from `deletion_pending`, which is the retirement's own state, because a
 *  retirement can also be waiting on repair rather than on GitLab. */
export const ACCOUNT_RETIRING_REASON = 'account_retiring'

const GROUP_NOT_ACCESSIBLE_REASON = 'group_not_accessible'
const GROUP_MEMBER_FORBIDDEN_REASON = 'group_membership_forbidden'

/** How one retirement attempt settled. `deletion_pending` is in progress, not failed. */
export type RetirementOutcome = 'retired' | 'deletion_pending' | 'failed'

/** §7.3: the provider returned a token outside the requested policy. */
export class GitlabTokenPolicyViolation extends Error {
  constructor(readonly purpose: GitlabCredentialPurpose) {
    super(`gitlab returned an out-of-policy ${purpose} token`)
    this.name = 'GitlabTokenPolicyViolation'
  }
}

/**
 * The positive evidence a cleanup step needs could not be established. A LOCAL
 * verdict about provider state, never a transport failure — so it carries its
 * own reason instead of borrowing the `gitlab_<status>` family, whose status-0
 * member means "we could not reach GitLab at all".
 */
export class GitlabCleanupUnverified extends Error {
  constructor(readonly reason: string) {
    super(`gitlab cleanup unverified: ${reason}`)
    this.name = 'GitlabCleanupUnverified'
  }
}

/** The account lease was lost mid-run; the next converge resumes. */
export class GitlabAccountLeaseLost extends Error {
  constructor() {
    super('the gitlab account mutation lease was lost')
    this.name = 'GitlabAccountLeaseLost'
  }
}

/**
 * §24.3: the instance refused to create a service account or one of its tokens.
 * Authority is not probeable, so this refusal IS the answer — and it is a
 * settled one: nothing retries it until an operator changes the instance
 * setting, connects an administrator, and re-attempts through Repair.
 */
export const CREATION_FORBIDDEN_REASON = 'service_account_creation_forbidden'

/** §24.3: the instance capped personal-access-token lifetime below what this
 *  policy asks for and rejected the create outright instead of clamping it. */
export const PAT_LIFETIME_CAPPED_REASON = 'pat_lifetime_exceeds_instance_maximum'

/** An account the write could not provision, said the way a console can act on
 *  it. The reasons are this module's own repair categories (§8.2). */
export function gitlabAccountUnavailableMessage(reason: string): string {
  if (reason === 'service_account_quota') {
    return 'the GitLab group has no service-account slots left — free one, then try again'
  }
  if (reason === 'username_taken') {
    return 'another GitLab account already holds the bot username — remove or rename it, then try again'
  }
  if (reason === CREATION_FORBIDDEN_REASON) {
    return 'this GitLab instance does not allow the connected account to create bot accounts — allow top-level group Owners to create service accounts, or connect an instance administrator, then try again'
  }
  if (reason === PAT_LIFETIME_CAPPED_REASON) {
    return `this GitLab instance refuses a ${PAT_LIFETIME_DAYS}-day bot credential — raise the instance maximum access-token lifetime, then try again`
  }
  if (reason === GROUP_NOT_ACCESSIBLE_REASON) return 'the connected GitLab account cannot see that group'
  if (reason === GROUP_MEMBER_FORBIDDEN_REASON) {
    return 'GitLab refused to add the bot to that group — connect an account that is an Owner of the group and check that the group does not lock its membership'
  }
  if (reason === ACCOUNT_RETIRING_REASON || reason === DELETION_PENDING_REASON) {
    return 'This agent’s previous GitLab bot account is still being removed — try again in a moment'
  }
  if (reason === 'provisioning_or_cleanup_in_progress' || reason === 'account_busy') {
    return 'GitLab project setup is already running — try again shortly'
  }
  return `the agent’s GitLab bot account could not be provisioned (${reason})`
}

/** A cleanup failure's honest category: `gitlab_unreachable` is reserved for a
 *  transport failure, the only thing `gitlabRequest` reports as status 0. */
function retirementReason(e: unknown): string {
  if (e instanceof GitlabCleanupUnverified) return e.reason
  if (e instanceof GitlabApiError) return `gitlab_${e.status || 'unreachable'}`
  return 'cleanup_failed'
}

/** Why a group membership write failed, in the repair categories {@link gitlabAccountUnavailableMessage} knows. */
function groupFailureReason(e: unknown): string {
  if (!(e instanceof GitlabApiError)) return 'admin_unavailable'
  return e.status === 403 ? GROUP_MEMBER_FORBIDDEN_REASON : `gitlab_${e.status || 'unreachable'}`
}

/** GitLab's PAT expiry shape. An unparseable answer is not a clamp (§24.3). */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function expiresAtDate(nowMs: number): string {
  return new Date(nowMs + PAT_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function patName(username: string, purpose: GitlabCredentialPurpose): string {
  return `${username}-${purpose.replace('_', '-')}`
}

/** §7.2: a top-level group refusing a creation for its 100-account quota is a
 *  different repair from an authority refusal, so the Console can say which. */
function refusalReason(e: unknown): string {
  if (!(e instanceof GitlabApiError)) return 'service_account_create_failed'
  if (/quota|limit|maximum/i.test(e.message)) return 'service_account_quota'
  // 403 is the §24.3 authority answer; a 401 is our own admin token, whose repair
  // is the `gitlab_<status>` family's "reconnect the account that manages this".
  return e.status === 403 ? CREATION_FORBIDDEN_REASON : `gitlab_${e.status || 'unreachable'}`
}

/**
 * §24.3: an instance POLICY refusal, which is a settled verdict rather than a
 * transport fault — the authority to create service accounts or their tokens was
 * withdrawn, or the requested token lifetime exceeds an instance cap. Null when
 * the failure is not one of those, so the caller keeps its own mapping.
 */
function policyRefusal(e: unknown): string | null {
  if (!(e instanceof GitlabApiError)) return null
  if (e.status === 403) return CREATION_FORBIDDEN_REASON
  return e.status === 400 && /expir|lifetime/i.test(e.message) ? PAT_LIFETIME_CAPPED_REASON : null
}

/** Which state a refusal earns: only withdrawn authority gets its own, because
 *  only it must leave an already-provisioned account serving (§24.3). */
function refusalState(reason: string): GitlabAccountState {
  return reason.endsWith(CREATION_FORBIDDEN_REASON) ? GITLAB_CREATION_FORBIDDEN_STATE : 'admin_degraded'
}

export interface GitlabAccountServiceDeps {
  oauth: GitlabOauthService
  accounts: GitlabAgentAccountRepo
  credentials: GitlabProjectCredentialRepo
  credentialSecrets: GitlabProjectCredentialSecretStore
  agents: Pick<AgentRepo, 'getUnscoped'>
  /** §24.2: rotation mints new PATs, so it re-reads and records the floor too. */
  instanceState: GitlabInstanceStateRepo
  cipher: SecretCipher
  clock: Clock
  /** Renders the agent's icon as the PNG its account wears (§7.2). Absent ⇒ the
   *  avatar is simply never converged; nothing else changes. */
  avatarPng?: (agent: Pick<AgentRecord, 'id' | 'icon' | 'runtime'>) => Promise<Uint8Array>
  /** Fired when the sweep retires an account, so a removal that was waiting on
   *  it can finish; absent in tests, which drive the sweep directly. */
  onRetired?: (orgId: string) => void
  /** Fired when an account joins a group, so relay rules pick up the wider §12.1 veto set. */
  onGroupJoined?: (orgId: string) => Promise<void>
  api: GitlabApiClient
  log?: { warn(obj: object, msg: string): void }
}

/** The account's avatar identity: exactly what the rendered PNG depends on, so
 *  an agent rename never re-uploads the same image (§7.2). */
export function gitlabAccountAvatarFingerprint(agent: Pick<AgentRecord, 'icon' | 'runtime'>): string {
  const icon = agent.icon
  if (icon?.kind === 'glyph') return `glyph:${icon.glyph}:${icon.color}`
  if (icon?.kind === 'image') return `image:${icon.generation ?? 'legacy'}`
  return `runtime:${agent.runtime ?? ''}`
}

/** One agent's converged identity on one project, or why it is not usable yet. */
export type AccountConvergeOutcome =
  { ok: true; account: GitlabAgentAccountRecord } | { ok: false; reason: string; retryable: boolean }

/** What a group grant's provisioning came to; `commit`'s own result when it landed. */
export type GroupGrantOutcome<T> = { ok: true; result: T } | { ok: false; reason: string; retryable: boolean }

export class GitlabAccountService {
  /** §7.3: the only holder of effect-token material in the Control Plane. Built
   *  here, never injected, so no other collaborator can reach an `api` PAT. */
  private readonly effects: GitlabEffectBroker

  constructor(private readonly deps: GitlabAccountServiceDeps) {
    this.effects = new GitlabEffectBroker({
      credentials: deps.credentials,
      credentialSecrets: deps.credentialSecrets,
      clock: deps.clock,
      api: deps.api
    })
  }

  /**
   * Converge the accounts of one binding's agent consumers (§10.2 steps 2–5)
   * and reconcile its membership set: every consumer gains a member account at
   * the role its authorization derives, and an account whose last consumer went
   * away loses the membership and — with nothing left in its root — retires.
   * Runs under the caller's binding lease; each account mutation takes its own.
   */
  async convergeForBinding(input: {
    orgId: string
    bindingId: string
    projectId: bigint
    rootGroupId: number
    installerConnectionId: string
    token: string
  }): Promise<{ reason: string | null; retryable: boolean }> {
    const consumers = await this.deps.accounts.consumers(input.orgId, input.projectId)
    let reason: string | null = null
    // A contended account lease or a lost generation fence resolves on its own:
    // the caller must come back rather than leave the agent unbound (§7.2).
    let retryable = false
    const fail = (why: string, again: boolean): void => {
      if (reason !== null) return
      reason = why
      retryable = again
    }
    // Keyed by AGENT, not by converged account: only the authorization set says
    // who may stay bound, so a transient convergence failure never revokes one.
    const authorized = new Set(consumers.map((consumer) => consumer.agentId))
    for (const consumer of consumers) {
      const outcome = await this.ensureForConsumer(input, consumer)
      if (!outcome.ok) fail(outcome.reason, outcome.retryable)
    }
    // Authorization removed ⇒ membership removed (§7.2). The account itself
    // survives while it still serves another project in its root.
    for (const membership of await this.deps.accounts.membershipsForBinding(input.bindingId)) {
      const account = await this.deps.accounts.get(membership.accountId)
      if (!account || authorized.has(account.agentId)) continue
      try {
        await this.unbindOne(input.orgId, account, input.bindingId, input.projectId, input.token)
      } catch (e) {
        this.deps.log?.warn(
          { accountId: account.id, status: e instanceof GitlabApiError ? e.status : undefined },
          'gitlab account membership removal failed'
        )
        fail('account_unbind_failed', false)
      }
    }
    return { reason, retryable }
  }

  /**
   * ONE consuming agent's identity on one project: its account, its three PATs,
   * and its project membership at the derived role.
   *
   * Public because a write that will immediately act as that agent — a gitlab
   * workspace edit whose activation mints credentials, a hook whose rule must
   * carry an account — has to run this to completion BEFORE it dispatches,
   * while the row that would make the agent a consumer does not exist yet.
   * The binding converge is the same call per consumer it already has.
   */
  async ensureForConsumer(
    input: {
      orgId: string
      bindingId: string
      projectId: bigint
      rootGroupId: number
      installerConnectionId: string
      token: string
    },
    consumer: GitlabAccountConsumer
  ): Promise<{ ok: true } | { ok: false; reason: string; retryable: boolean }> {
    const outcome = await this.ensureAccount(input, consumer)
    // A contended account lease resolves itself; every other refusal is the
    // account's own recorded state and needs a repair, not another attempt.
    if (!outcome.ok) {
      // Both resolve themselves: a peer finishes its account mutation, and a
      // pending deletion is closed out by the sweep.
      const retryable = outcome.reason === 'account_busy' || outcome.reason === ACCOUNT_RETIRING_REASON
      return { ok: false, reason: outcome.reason, retryable }
    }
    if (!(await this.bindMembership(input, outcome.account, consumer.accessLevel))) {
      return { ok: false, reason: 'account_membership_contended', retryable: true }
    }
    return { ok: true }
  }

  /** One consumer's account: created or recovered in the root, named after the
   *  agent, and holding the three purpose-separated PATs. */
  private async ensureAccount(
    input: { orgId: string; rootGroupId: number; installerConnectionId: string; token: string },
    consumer: GitlabAccountConsumer
  ): Promise<AccountConvergeOutcome> {
    const agent = await this.deps.agents.getUnscoped(AgentId(consumer.agentId))
    if (!agent) return { ok: false, reason: 'agent_missing', retryable: false }
    const rootGroupId = BigInt(input.rootGroupId)
    const agentName = agent.displayName ?? agent.name
    // The derivation names a NEW account only: an existing row's username is its
    // own creation-time fact, and the numeric user id is the durable key (§7.2).
    const derived = gitlabAgentAccountUsername(consumer.agentId, agentName, rootGroupId)
    let account = await this.deps.accounts.ensure({
      orgId: input.orgId,
      agentId: consumer.agentId,
      rootGroupId,
      username: derived,
      administeringConnectionId: input.installerConnectionId,
      axisBaseUrl: this.deps.api.baseUrl
    })
    const owner = randomBytes(9).toString('base64url')
    const nowMs = this.deps.clock.now()
    if (
      !(await this.deps.accounts.claimLease(account.id, owner, new Date(nowMs + ACCOUNT_LEASE_MS), new Date(nowMs)))
    ) {
      // A live peer owns this account: nothing is written and the next converge retries.
      return { ok: false, reason: 'account_busy', retryable: true }
    }
    try {
      if (account.lifecycle === 'retiring') {
        // A retirement in progress is never revived, whatever its latest reason
        // says: GitLab may already have accepted the deletion, and adopting that
        // user would mint PATs that die with it. The row is a work item until
        // the retirement deletes it, and the next attempt then provisions a
        // genuinely fresh account — the §7.2 "wait, then re-provision".
        return { ok: false, reason: ACCOUNT_RETIRING_REASON, retryable: true }
      }
      // This top-level group's OWN accounts — never a global user search (§7.2).
      let listing = await gitlabListServiceAccounts(input.token, input.rootGroupId, this.deps.api)
      // The listing is exhaustive, so a large root spends real time in it: prove
      // the fence still holds before any write this listing decides.
      await this.renew(account.id, owner)
      // The durable key first: an account we already recorded needs no marker.
      let external =
        (account.serviceAccountUserId === null
          ? undefined
          : listing.find((candidate) => BigInt(candidate.id) === account.serviceAccountUserId)) ?? null
      // A create that was recorded but never committed may have landed anyway —
      // an interrupted attempt is recovered from its PERSISTED window alone.
      if (!external) external = this.claimFromAttempt(account, listing)
      if (!external) {
        const taken = listing.find((candidate) => candidate.username === account.username)
        if (taken) {
          // Held by an account no open window of ours covers: it is somebody
          // else's, and adopting it would hand them this agent's credentials.
          await this.deps.accounts.update(account.id, { state: 'admin_degraded', stateReason: 'username_taken' })
          return { ok: false, reason: 'username_taken', retryable: false }
        }
        // Record-first: the window is committed BEFORE the provider write, so it
        // survives a lost lease and a process that dies mid-create.
        account =
          (await this.deps.accounts.openCreateAttempt({
            accountId: account.id,
            attemptId: randomBytes(9).toString('base64url'),
            openedAt: new Date(this.deps.clock.now()),
            knownServiceAccountUserIds: listing.map((candidate) => BigInt(candidate.id))
          })) ?? account
        try {
          external = await gitlabCreateServiceAccount(
            input.token,
            input.rootGroupId,
            { username: account.username, name: gitlabAgentAccountDisplayName(agentName, account.username) },
            this.deps.api
          )
        } catch (e) {
          // Ambiguous create: re-read, then apply that same persisted window.
          listing = await gitlabListServiceAccounts(input.token, input.rootGroupId, this.deps.api)
          await this.renew(account.id, owner)
          external = this.claimFromAttempt(account, listing)
          if (!external) {
            const reason = listing.some((candidate) => candidate.username === account.username)
              ? 'username_taken'
              : refusalReason(e)
            await this.deps.accounts.update(account.id, { state: refusalState(reason), stateReason: reason })
            return { ok: false, reason, retryable: reason !== 'username_taken' }
          }
        }
      }
      // The FIRST durable step after resolution, before anything cosmetic: the
      // numeric key and the closed window commit together, so an exit anywhere
      // below still finds this account by its id instead of reading it as a
      // foreign one holding the username (§7.2).
      const serviceAccountUserId = BigInt(external.id)
      account =
        (await this.deps.accounts.commitServiceAccount({
          accountId: account.id,
          serviceAccountUserId,
          username: external.username,
          administeringConnectionId: input.installerConnectionId
        })) ?? account
      // Cosmetic username convergence (§7.2): an account whose username predates
      // the readable scheme is renamed once. The slug half is creation-time, so
      // only the shape and the key suffix decide — a later agent rename is not a
      // reason to rename the account. A refusal leaves the durable key untouched.
      if (!gitlabAccountUsernameMatchesScheme(external.username, consumer.agentId, rootGroupId)) {
        try {
          external = await gitlabUpdateServiceAccount(
            input.token,
            input.rootGroupId,
            serviceAccountUserId,
            { username: derived },
            this.deps.api
          )
          if (account.username !== external.username) {
            account = (await this.deps.accounts.update(account.id, { username: external.username })) ?? account
          }
        } catch (e) {
          this.deps.log?.warn(
            { accountId: account.id, status: e instanceof GitlabApiError ? e.status : undefined },
            'gitlab service account username convergence failed'
          )
        }
      }
      // A refused rename is cosmetic: the account and its credentials matter,
      // its label does not, so the fingerprint simply stays behind (§7.2).
      const displayName = gitlabAgentAccountDisplayName(agentName, account.username)
      if (external.name !== displayName) {
        try {
          external = await gitlabUpdateServiceAccount(
            input.token,
            input.rootGroupId,
            serviceAccountUserId,
            { name: displayName },
            this.deps.api
          )
        } catch (e) {
          this.deps.log?.warn(
            { accountId: account.id, status: e instanceof GitlabApiError ? e.status : undefined },
            'gitlab service account rename failed'
          )
        }
      }
      // Record what the provider actually carries, never what was wanted.
      if (account.displayName !== external.name) {
        account = (await this.deps.accounts.update(account.id, { displayName: external.name })) ?? account
      }
      for (const purpose of PURPOSES) {
        const existing = await this.deps.credentials.get(account.id, purpose)
        const stillValid =
          existing &&
          existing.providerExpiresAt.getTime() > this.deps.clock.now() &&
          (await this.deps.credentialSecrets.get(input.orgId, existing.id)) !== null
        if (stillValid) continue
        await this.mintCredential(
          input.orgId,
          account,
          input.token,
          input.rootGroupId,
          serviceAccountUserId,
          purpose,
          owner
        )
      }
      account = await this.convergeAvatar(input.orgId, account, agent)
      account = (await this.deps.accounts.update(account.id, { state: 'ready', stateReason: null })) ?? account
      return { ok: true, account }
    } catch (e) {
      // §24.3: a token create the instance refused on authority or lifetime policy
      // is a settled verdict, so it outranks the transport mapping and never retries.
      const policy = policyRefusal(e)
      const reason =
        policy ??
        (e instanceof GitlabTokenPolicyViolation
          ? 'out_of_policy_token'
          : e instanceof GitlabAccountLeaseLost
            ? 'account_lease_lost'
            : e instanceof GitlabApiError
              ? `gitlab_${e.status || 'unreachable'}`
              : 'admin_unavailable')
      this.deps.log?.warn({ accountId: account.id, reason }, 'gitlab account provisioning failed')
      await this.deps.accounts.update(account.id, { state: refusalState(reason), stateReason: reason })
      return { ok: false, reason, retryable: policy === null }
    } finally {
      await this.deps.accounts.releaseLease(account.id, owner).catch(() => {})
    }
  }

  /**
   * §7.2 record-first recovery. An account holding this row's username is
   * claimed ONLY when the row's own persisted create window covers it: the
   * window is still open and not stale, the account is listed among this
   * top-level group's own service accounts, and it was absent when the window
   * opened. GitLab reports no creation time for a service account, so the
   * window's recorded membership snapshot is what dates the account — and
   * because it was committed before the provider write, it survives a lost
   * lease and a process that died between GitLab creating the account and the
   * row committing its numeric id. Anything else is a foreign account.
   */
  private claimFromAttempt(
    account: GitlabAgentAccountRecord,
    listing: readonly GitlabServiceAccount[]
  ): GitlabServiceAccount | null {
    const attempt = account.createAttempt
    if (!attempt) return null
    if (this.deps.clock.now() - attempt.openedAt.getTime() > CREATE_ATTEMPT_WINDOW_MS) return null
    const candidate = listing.find((entry) => entry.username === account.username)
    if (!candidate) return null
    return attempt.knownServiceAccountUserIds.includes(BigInt(candidate.id)) ? null : candidate
  }

  /**
   * §7.2: the agent's icon changed — reconverge the avatar of every account it
   * holds, each under that account's own mutation lease. Cosmetic end to end,
   * so a contended lease, a refusal, or an unsupported endpoint is dropped and
   * nothing here touches credentials. Never throws: callers fire and forget.
   */
  async syncAgentAvatars(orgId: string, agentId: string): Promise<void> {
    if (!this.deps.avatarPng) return
    try {
      const agent = await this.deps.agents.getUnscoped(AgentId(agentId))
      if (!agent) return
      for (const account of await this.deps.accounts.listForAgent(orgId, agentId)) {
        if (account.lifecycle !== 'active' || account.serviceAccountUserId === null) continue
        const owner = randomBytes(9).toString('base64url')
        const nowMs = this.deps.clock.now()
        const claimed = await this.deps.accounts.claimLease(
          account.id,
          owner,
          new Date(nowMs + ACCOUNT_LEASE_MS),
          new Date(nowMs)
        )
        if (!claimed) continue
        try {
          await this.convergeAvatar(orgId, account, agent)
        } finally {
          await this.deps.accounts.releaseLease(account.id, owner).catch(() => {})
        }
      }
    } catch (e) {
      this.deps.log?.warn({ agentId, err: e }, 'gitlab account avatar fan-out failed')
    }
  }

  /** §7.2 cosmetic avatar convergence, under the caller's account lease and
   *  through the §7.3 effect broker. Only a completed upload is recorded, so a
   *  skip simply retries on the next convergence; nothing degrades credentials. */
  private async convergeAvatar(
    orgId: string,
    account: GitlabAgentAccountRecord,
    agent: Pick<AgentRecord, 'id' | 'icon' | 'runtime'>
  ): Promise<GitlabAgentAccountRecord> {
    const render = this.deps.avatarPng
    if (!render || account.serviceAccountUserId === null) return account
    const fingerprint = gitlabAccountAvatarFingerprint(agent)
    if (account.avatarFingerprint === fingerprint) return account
    let outcome: GitlabEffectOutcome
    try {
      outcome = await this.effects.uploadAccountAvatar(orgId, account, await render(agent))
    } catch (e) {
      this.deps.log?.warn({ accountId: account.id, err: e }, 'gitlab account avatar render failed')
      return account
    }
    if (outcome !== 'done') {
      this.deps.log?.warn({ accountId: account.id, outcome }, 'gitlab account avatar upload skipped')
      return account
    }
    return (await this.deps.accounts.update(account.id, { avatarFingerprint: fingerprint })) ?? account
  }

  /** Project membership at the derived role, then the generation-fenced local
   *  row. A lost fence means a retirement committed first; the next converge
   *  re-provisions the account from a fresh generation. */
  private async bindMembership(
    input: { orgId: string; bindingId: string; projectId: bigint; token: string },
    account: GitlabAgentAccountRecord,
    accessLevel: number
  ): Promise<boolean> {
    if (account.serviceAccountUserId === null) return false
    await gitlabEnsureMember(input.token, input.projectId, account.serviceAccountUserId, accessLevel, this.deps.api)
    return this.deps.accounts.attachMembership({
      accountId: account.id,
      generation: account.generation,
      bindingId: input.bindingId,
      accessLevel
    })
  }

  /**
   * §8.3 group grant: the agent's account becomes a member of the group, and `commit` writes the grant row while
   * the account lease is still held. The local membership is recorded before the provider call, so every exit
   * leaves a row that {@link settleGroup} or the sweep reconciles against the grant that did or did not land.
   * `GitlabOauthDenied` and anything `commit` throws propagate.
   */
  async grantGroup<T>(
    input: { orgId: string; agentId: string; groupId: bigint; accessLevel: number; connectionId?: string },
    commit: (groupPath: string) => Promise<T>
  ): Promise<GroupGrantOutcome<T>> {
    const deadline = this.deps.clock.now() + GROUP_GRANT_BUDGET_MS
    let outcome = await this.grantGroupAttempt(input, commit)
    for (let attempt = 0; !outcome.ok && outcome.retryable && this.deps.clock.now() < deadline; attempt++) {
      await new Promise<void>((resolve) =>
        this.deps.clock.setTimeout(() => resolve(), Math.min(1_000, 200 * 2 ** attempt))
      )
      outcome = await this.grantGroupAttempt(input, commit)
    }
    return outcome
  }

  private async grantGroupAttempt<T>(
    input: { orgId: string; agentId: string; groupId: bigint; accessLevel: number; connectionId?: string },
    commit: (groupPath: string) => Promise<T>
  ): Promise<GroupGrantOutcome<T>> {
    const { orgId, agentId, groupId, accessLevel } = input
    const held = await this.deps.accounts.forAgentGroup(orgId, agentId, groupId)
    const connectionId = input.connectionId ?? held?.administeringConnectionId
    if (!connectionId) return { ok: false, reason: 'no_admin_connection', retryable: false }
    const token = await this.deps.oauth.withAccessToken(orgId, connectionId)
    let account: GitlabAgentAccountRecord
    let groupPath: string
    try {
      // §24.2: this is new provisioning, so the version floor gates it before anything is created.
      if (!(await observeInstanceVersion(this.deps, token)).supported) {
        return { ok: false, reason: INSTANCE_VERSION_UNSUPPORTED_REASON, retryable: false }
      }
      const group = await gitlabGroup(token, groupId, this.deps.api)
      if (!group) return { ok: false, reason: GROUP_NOT_ACCESSIBLE_REASON, retryable: false }
      groupPath = group.full_path
      const root = await gitlabRootNamespace(token, { ...group, kind: 'group' }, this.deps.api)
      const ensured = await this.ensureAccount(
        { orgId, rootGroupId: root.id, installerConnectionId: connectionId, token },
        { agentId, accessLevel }
      )
      if (!ensured.ok) {
        const contended = ensured.reason === 'account_busy' || ensured.reason === ACCOUNT_RETIRING_REASON
        // A refused account may still have been created, and nothing else would ever visit it.
        if (!contended) {
          const orphan = await this.deps.accounts.byAgentRoot(orgId, agentId, BigInt(root.id))
          if (orphan) await this.retireIfEmpty(orgId, orphan.id, token)
        }
        return { ok: false, reason: ensured.reason, retryable: contended }
      }
      account = ensured.account
    } catch (e) {
      const reason = groupFailureReason(e)
      this.deps.log?.warn({ agentId, reason }, 'gitlab group grant provisioning failed')
      return { ok: false, reason, retryable: false }
    }
    let outcome: GroupGrantOutcome<T> | null
    try {
      outcome = await this.withAccountLease(account.id, async (): Promise<GroupGrantOutcome<T>> => {
        const { id: accountId, generation, serviceAccountUserId } = account
        const attached = await this.deps.accounts.attachGroupMembership({ accountId, generation, groupId, accessLevel })
        if (!attached || serviceAccountUserId === null) {
          return { ok: false, reason: 'account_membership_contended', retryable: true }
        }
        try {
          await gitlabEnsureGroupMember(token, groupId, serviceAccountUserId, accessLevel, this.deps.api)
        } catch (e) {
          await this.settleGroupUnderLease(account, groupId, token)
          return { ok: false, reason: groupFailureReason(e), retryable: false }
        }
        try {
          return { ok: true, result: await commit(groupPath) }
        } catch (e) {
          await this.settleGroupUnderLease(account, groupId, token)
          throw e
        }
      })
    } catch (e) {
      await this.retireIfEmpty(orgId, account.id, token)
      throw e
    }
    if (outcome === null) return { ok: false, reason: 'account_busy', retryable: true }
    if (!outcome.ok) {
      if (!outcome.retryable) await this.retireIfEmpty(orgId, account.id, token)
      return outcome
    }
    if (!held) {
      await this.deps
        .onGroupJoined?.(orgId)
        .catch((err) => this.deps.log?.warn({ orgId, err }, 'gitlab veto set refresh failed'))
    }
    return outcome
  }

  /** Bring one group membership to what the agent's grant says now — gone when the grant is. Never throws; the sweep retries. */
  async settleGroup(orgId: string, agentId: string, groupId: bigint): Promise<void> {
    const account = await this.deps.accounts.forAgentGroup(orgId, agentId, groupId)
    if (account) await this.settleGroupOf(account, groupId)
  }

  /** The §19.4 half for groups: memberships whose grant was revoked, or changed, while GitLab could not be told. */
  async sweepGroupMemberships(quietMs: number, limit = 50): Promise<void> {
    const before = new Date(this.deps.clock.now() - quietMs)
    for (const row of await this.deps.accounts.listUnsettledGroupMemberships(before, limit)) {
      const account = await this.deps.accounts.get(row.accountId)
      if (!account || (await this.settleGroupOf(account, row.groupId))) continue
      await this.deps.accounts.touchGroupMembership(row.accountId, row.groupId, new Date(this.deps.clock.now()))
    }
  }

  private async settleGroupOf(account: GitlabAgentAccountRecord, groupId: bigint): Promise<boolean> {
    try {
      if (!account.administeringConnectionId) return false
      const token = await this.deps.oauth.withAccessToken(account.orgId, account.administeringConnectionId)
      const settled = await this.withAccountLease(account.id, () => this.settleGroupUnderLease(account, groupId, token))
      if (settled) await this.retireIfEmpty(account.orgId, account.id, token)
      return settled ?? false
    } catch (e) {
      this.deps.log?.warn(
        { accountId: account.id, reason: groupFailureReason(e) },
        'gitlab group membership not settled'
      )
      return false
    }
  }

  private async settleGroupUnderLease(
    account: GitlabAgentAccountRecord,
    groupId: bigint,
    token: string
  ): Promise<boolean> {
    try {
      const accessLevel = await this.deps.accounts.groupGrantLevel(account.agentId, groupId)
      if (accessLevel === null) {
        await this.leaveGroup(account, groupId, token, true)
        return true
      }
      if (account.serviceAccountUserId === null) return false
      await gitlabEnsureGroupMember(token, groupId, account.serviceAccountUserId, accessLevel, this.deps.api)
      return this.deps.accounts.attachGroupMembership({
        accountId: account.id,
        generation: account.generation,
        groupId,
        accessLevel
      })
    } catch (e) {
      this.deps.log?.warn(
        { accountId: account.id, reason: groupFailureReason(e) },
        'gitlab group membership not settled'
      )
      return false
    }
  }

  /** `restore` re-establishes what the account still holds; it runs before the local row goes, so a failure leaves the sweep a row to retry. */
  private async leaveGroup(
    account: GitlabAgentAccountRecord,
    groupId: bigint,
    token: string,
    restore = false
  ): Promise<void> {
    const userId = account.serviceAccountUserId
    if (userId !== null) {
      await gitlabRemoveGroupMember(token, groupId, userId, this.deps.api).catch(swallow404)
      if (restore) await this.restoreInherited(account, userId, groupId, token)
    }
    await this.deps.accounts.detachGroupMembership(account.id, groupId)
  }

  /** GitLab refuses a direct role below an inherited one, so a narrower grant inside a wider group has no row of its own until the group's is gone. */
  private async restoreInherited(
    account: GitlabAgentAccountRecord,
    userId: bigint,
    leftGroupId: bigint,
    token: string
  ): Promise<void> {
    const { accounts, api, clock } = this.deps
    let failure: unknown
    const restore = async (
      accessLevel: number,
      read: () => ReturnType<typeof gitlabEffectiveMembership>,
      ensure: () => Promise<void>
    ): Promise<void> => {
      try {
        if (!membershipSatisfies(await read(), accessLevel, clock.now())) await ensure().catch(swallow404)
      } catch (e) {
        // One that fails must not keep the others from being restored.
        failure ??= e
      }
    }
    // Groups first: one of them may cover the projects below it again.
    for (const { groupId } of await accounts.groupMembershipsOfAccount(account.id)) {
      const level = groupId === leftGroupId ? null : await accounts.groupGrantLevel(account.agentId, groupId)
      if (level === null) continue
      await restore(
        level,
        () => gitlabEffectiveGroupMembership(token, groupId, userId, api),
        () => gitlabEnsureGroupMember(token, groupId, userId, level, api)
      )
    }
    for (const { projectId, accessLevel } of await accounts.membershipsOfAccount(account.id)) {
      await restore(
        accessLevel,
        () => gitlabEffectiveMembership(token, projectId, userId, api),
        () => gitlabEnsureMember(token, projectId, userId, accessLevel, api)
      )
    }
    if (failure !== undefined) throw failure
  }

  /** Run `work` as the only mutator of one account; null when a live peer holds it. */
  private async withAccountLease<T>(accountId: string, work: () => Promise<T>): Promise<T | null> {
    const owner = randomBytes(9).toString('base64url')
    const nowMs = this.deps.clock.now()
    if (!(await this.deps.accounts.claimLease(accountId, owner, new Date(nowMs + ACCOUNT_LEASE_MS), new Date(nowMs)))) {
      return null
    }
    try {
      return await work()
    } finally {
      await this.deps.accounts.releaseLease(accountId, owner).catch(() => {})
    }
  }

  /** Remove one account's membership on one project, then retire it when its
   *  root holds no bound project any more (§19.4). */
  private async unbindOne(
    orgId: string,
    account: GitlabAgentAccountRecord,
    bindingId: string,
    projectId: bigint,
    token: string
  ): Promise<RetirementOutcome> {
    if (account.serviceAccountUserId !== null) {
      await gitlabRemoveMember(token, projectId, account.serviceAccountUserId, this.deps.api).catch(swallow404)
    }
    // The detach and the obligation commit together, BEFORE the provider work:
    // once the membership is gone nothing else links this retirement to the
    // removal that caused it, so a crash in between must not lose the link.
    await this.deps.accounts.detachMembershipForRemoval(account.id, bindingId)
    return this.retireIfEmpty(orgId, account.id, token)
  }

  /**
   * Undo a speculative bind whose write never landed. `ensureForConsumer` runs
   * BEFORE the row that makes the agent a consumer exists, so a failure after it
   * can leave an account — and possibly a membership — that no convergence would
   * ever visit: the unbind pass discovers stale members through the binding's
   * membership rows, and an account with none is invisible to it. Left alone it
   * would sit in the root consuming one of its 100 service-account slots for a
   * hook or workspace that does not exist.
   *
   * An account still bound to another project keeps its membership and its PATs
   * (§19.4) — only the binding this write was for is undone.
   */
  async rollbackSpeculativeBind(
    input: { orgId: string; bindingId: string; projectId: bigint; rootGroupId: bigint; token: string },
    agentId: string
  ): Promise<void> {
    const account = await this.deps.accounts.byAgentRoot(input.orgId, agentId, input.rootGroupId)
    if (!account) return
    // Another authorization may already earn this membership — a workspace on
    // the project, or an enabled hook that is not the one being rolled back.
    // The consumer set is the same authority the unbind pass uses, so asking it
    // keeps this from revoking access the write never granted. It does not
    // justify the ROLE the write installed, though: a read-only workspace earns
    // Reporter, so a failed hook that raised the account to Developer must give
    // that back rather than leave write access behind indefinitely.
    const consumers = await this.deps.accounts.consumers(input.orgId, input.projectId)
    const surviving = consumers.find((consumer) => consumer.agentId === agentId)
    if (surviving) {
      try {
        if (account.serviceAccountUserId !== null) {
          await gitlabEnsureMember(
            input.token,
            input.projectId,
            account.serviceAccountUserId,
            surviving.accessLevel,
            this.deps.api
          )
        }
        await this.deps.accounts.attachMembership({
          accountId: account.id,
          generation: account.generation,
          bindingId: input.bindingId,
          accessLevel: surviving.accessLevel
        })
      } catch (e) {
        this.deps.log?.warn(
          { accountId: account.id, status: e instanceof GitlabApiError ? e.status : undefined },
          'gitlab speculative role rollback failed'
        )
      }
      return
    }
    try {
      const bound = await this.deps.accounts.membershipsForBinding(input.bindingId)
      if (bound.some((membership) => membership.accountId === account.id)) {
        if (account.serviceAccountUserId !== null) {
          await gitlabRemoveMember(input.token, input.projectId, account.serviceAccountUserId, this.deps.api).catch(
            swallow404
          )
        }
        await this.deps.accounts.detachMembership(account.id, input.bindingId)
      }
      await this.retireIfEmpty(input.orgId, account.id, input.token)
    } catch (e) {
      // Best effort: the account row keeps its own cleanup state, and the next
      // convergence of any project in this root reconciles what is left.
      this.deps.log?.warn(
        { accountId: account.id, status: e instanceof GitlabApiError ? e.status : undefined },
        'gitlab speculative bind rollback failed'
      )
    }
  }

  /**
   * §19.4: an account with no membership left in its root is retired — PATs
   *  revoked, account deleted — never kept warm.
   *
   * `deletion_pending` is the normal path, not a failure: GitLab deletes a user
   * ASYNCHRONOUSLY, so the account is still listed for a while after the delete
   * is accepted. The row records that and the retirement sweep closes it out on
   * the positive evidence the design asks for — absence from the root's
   * service-account listing — rather than this run pretending to see it early.
   */
  async retireIfEmpty(orgId: string, accountId: string, token: string): Promise<RetirementOutcome> {
    const account = await this.deps.accounts.get(accountId)
    if (!account) return 'retired'
    if ((await this.deps.accounts.countMemberships(accountId)) > 0) return 'retired'
    const owner = randomBytes(9).toString('base64url')
    const nowMs = this.deps.clock.now()
    if (!(await this.deps.accounts.claimLease(accountId, owner, new Date(nowMs + ACCOUNT_LEASE_MS), new Date(nowMs)))) {
      return 'failed'
    }
    try {
      // The CAS and the emptiness check are one transaction: a bind that landed
      // first keeps the account alive and this run withdraws (§7.2).
      if (!(await this.deps.accounts.beginRetirement(accountId))) return 'retired'
      if (account.serviceAccountUserId !== null) {
        const rootGroupId = Number(account.rootGroupId)
        for (const credential of await this.deps.credentials.listForAccount(accountId)) {
          await gitlabRevokeServiceAccountToken(
            token,
            rootGroupId,
            account.serviceAccountUserId,
            credential.externalTokenId,
            this.deps.api
          ).catch(swallow404)
        }
        await gitlabDeleteServiceAccount(token, rootGroupId, account.serviceAccountUserId, this.deps.api).catch(
          swallow404
        )
        // The delete was accepted, but GitLab removes the user asynchronously:
        // still being listed here means the deletion is in flight, not refused.
        if (await gitlabFindServiceAccount(token, rootGroupId, account.username, this.deps.api)) {
          await this.deps.accounts.update(accountId, {
            state: 'cleanup_pending',
            stateReason: DELETION_PENDING_REASON
          })
          return 'deletion_pending'
        }
      }
      // No lease renewal guards this one: the delete is CAS-fenced on `retiring`,
      // so a peer that reclaimed an expired lease and reactivated the row wins it.
      await this.deps.accounts.finishRetirement(accountId)
      return 'retired'
    } catch (e) {
      const reason = retirementReason(e)
      this.deps.log?.warn({ accountId, reason }, 'gitlab account retirement failed')
      await this.deps.accounts.update(accountId, { state: 'cleanup_pending', stateReason: reason })
      return 'failed'
    } finally {
      await this.deps.accounts.releaseLease(accountId, owner).catch(() => {})
    }
  }

  /**
   * §19.4 retirement sweep: close out the accounts whose GitLab deletion was
   * accepted but not yet observable. GitLab removes a user asynchronously, so
   * absence from the root's service-account listing is evidence that only a
   * later read can produce — this is the read, on a bounded cadence.
   *
   * An account still listed stays pending and is picked up again; a transport
   * failure records its own reason and the next pass retries.
   */
  async sweepPendingRetirements(quietMs: number, limit = 50): Promise<void> {
    const before = new Date(this.deps.clock.now() - quietMs)
    for (const account of await this.deps.accounts.listUnfinishedRetirements(before, limit)) {
      if (!account.administeringConnectionId) {
        await this.deps.accounts.update(account.id, { state: 'cleanup_pending', stateReason: 'no_admin_connection' })
        continue
      }
      try {
        const token = await this.deps.oauth.withAccessToken(account.orgId, account.administeringConnectionId)
        // Re-drive the whole retirement, not just the observation: a run that
        // failed part-way — an unconfirmed revocation, a refused delete — has to
        // be finished, and one that only lacked evidence closes on this read.
        if ((await this.retireIfEmpty(account.orgId, account.id, token)) === 'retired') {
          this.deps.onRetired?.(account.orgId)
        }
      } catch (e) {
        const reason = retirementReason(e)
        this.deps.log?.warn({ accountId: account.id, reason }, 'gitlab retirement sweep failed')
        await this.deps.accounts.update(account.id, { state: 'cleanup_pending', stateReason: reason })
      }
    }
  }

  /**
   * §19.4: deleting an agent retires every account it earned. Each account's own
   * administering connection does the external cleanup; without one the row
   * degrades to `cleanup_pending` and waits for a reconnect or a takeover.
   */
  async retireAgentAccounts(orgId: string, agentId: string): Promise<void> {
    for (const account of await this.deps.accounts.listForAgent(orgId, agentId)) {
      if (!account.administeringConnectionId) {
        await this.deps.accounts.update(account.id, { state: 'cleanup_pending', stateReason: 'no_admin_connection' })
        continue
      }
      try {
        const token = await this.deps.oauth.withAccessToken(orgId, account.administeringConnectionId)
        for (const membership of await this.deps.accounts.membershipsOfAccount(account.id)) {
          if (account.serviceAccountUserId !== null) {
            await gitlabRemoveMember(token, membership.projectId, account.serviceAccountUserId, this.deps.api).catch(
              swallow404
            )
          }
          await this.deps.accounts.detachMembership(account.id, membership.bindingId)
        }
        for (const { groupId } of await this.deps.accounts.groupMembershipsOfAccount(account.id)) {
          await this.leaveGroup(account, groupId, token)
        }
        await this.retireIfEmpty(orgId, account.id, token)
      } catch (e) {
        const reason = e instanceof GitlabApiError ? `gitlab_${e.status || 'unreachable'}` : 'admin_unavailable'
        this.deps.log?.warn({ accountId: account.id, reason }, 'gitlab account retirement failed')
        await this.deps.accounts.update(account.id, { state: 'cleanup_pending', stateReason: reason })
      }
    }
  }

  /** Every account bound to a binding loses its membership (§19.4 disconnect);
   *  an account left with nothing bound in its root retires. True only when no
   *  membership survives AND every emptied account retired — the caller's
   *  positive evidence for releasing the deployment-global claim. */
  async unbindBinding(orgId: string, bindingId: string, projectId: bigint, token: string): Promise<RetirementOutcome> {
    let worst: RetirementOutcome = 'retired'
    // A real failure outranks a pending deletion: only one of them is repair work.
    const record = (outcome: RetirementOutcome): void => {
      if (outcome === 'failed' || (outcome === 'deletion_pending' && worst === 'retired')) worst = outcome
    }
    const handled = new Set<string>()
    for (const membership of await this.deps.accounts.membershipsForBinding(bindingId)) {
      const account = await this.deps.accounts.get(membership.accountId)
      if (!account) continue
      handled.add(account.id)
      record(await this.unbindOne(orgId, account, bindingId, projectId, token))
    }
    // Finish what an earlier pass already owes. Its memberships are long gone,
    // so these rows are the only record of them — and a retried removal has to
    // be able to complete on its own rather than wait for the sweep.
    for (const account of await this.deps.accounts.listRetiringForBinding(bindingId)) {
      if (handled.has(account.id)) continue
      record(await this.retireIfEmpty(orgId, account.id, token))
    }
    if (worst === 'retired' && (await this.deps.accounts.membershipsForBinding(bindingId)).length > 0) {
      return 'failed'
    }
    // The durable invariant, re-read: the claim may release only when no
    // retirement still names this removal, never when merely the first of
    // several has finished.
    if (worst === 'retired' && (await this.deps.accounts.listRetiringForBinding(bindingId)).length > 0) {
      return 'deletion_pending'
    }
    return worst
  }

  /**
   * §7.4 rotation: create the replacement BEFORE revoking the old PAT — GitLab's
   * rotate-in-place invalidates immediately, so the overlap lives on our side.
   * The rotated population is per-agent accounts, and each rotation runs under
   * the ACCOUNT's mutation lease, never a binding's.
   */
  async rotateDueCredentials(horizonMs: number): Promise<void> {
    const due = await this.deps.credentials.listExpiring(new Date(this.deps.clock.now() + horizonMs))
    const failed = new Set<string>()
    // §24.2: rotation mints a NEW long-lived PAT, so a downgraded instance must
    // stop getting them — otherwise runtime authority is extended past the
    // expiry the bounded degradation of §19.1 rests on. Observed once per sweep,
    // and a refusal writes nothing: the existing PATs keep serving to their own
    // expiry, which is exactly the bound.
    let instance: GitlabInstanceVersion | undefined
    for (const { credential, orgId } of due) {
      if (failed.has(credential.accountId)) continue
      const account = await this.deps.accounts.get(credential.accountId)
      if (!account || account.lifecycle !== 'active' || account.state === 'cleanup_pending') continue
      if (!account.administeringConnectionId || account.serviceAccountUserId === null) {
        failed.add(account.id)
        await this.deps.accounts.update(account.id, {
          state: 'admin_degraded',
          stateReason: 'rotation_admin_unavailable'
        })
        continue
      }
      const owner = randomBytes(9).toString('base64url')
      const nowMs = this.deps.clock.now()
      if (
        !(await this.deps.accounts.claimLease(account.id, owner, new Date(nowMs + ACCOUNT_LEASE_MS), new Date(nowMs)))
      ) {
        continue
      }
      try {
        const token = await this.deps.oauth.withAccessToken(orgId, account.administeringConnectionId)
        instance ??= await observeInstanceVersion(this.deps, token)
        if (!instance.supported) {
          // Deliberately NO account state write: `admin_degraded` is what the
          // credential port refuses on, so degrading the row here would cut the
          // runtime leases this bound exists to keep serving. The account is
          // healthy; the instance is not, and the binding and the recorded
          // instance version already carry that. Every account would refuse the
          // same way, so the whole sweep ends here.
          this.deps.log?.warn(
            { version: instance.raw, reason: INSTANCE_VERSION_UNSUPPORTED_REASON },
            'gitlab credential rotation skipped: the instance is below the supported version floor'
          )
          break
        }
        // Revalidate UNDER the lease: the worklist is a pre-lease snapshot, so a
        // peer sweep may have rotated this row already. The reloaded predecessor
        // (never the snapshot's) is what gets revoked.
        const current = await this.deps.credentials.get(account.id, credential.purpose)
        if (
          !current ||
          current.generation !== credential.generation ||
          current.providerExpiresAt.getTime() >= this.deps.clock.now() + horizonMs
        ) {
          continue
        }
        const rootGroupId = Number(account.rootGroupId)
        const previousTokenId = current.externalTokenId
        await this.mintCredential(
          orgId,
          account,
          token,
          rootGroupId,
          account.serviceAccountUserId,
          credential.purpose,
          owner
        )
        await gitlabRevokeServiceAccountToken(
          token,
          rootGroupId,
          account.serviceAccountUserId,
          previousTokenId,
          this.deps.api
        ).catch(() => {
          this.deps.log?.warn(
            { accountId: account.id, purpose: credential.purpose },
            'gitlab rotation could not revoke the previous token (it still expires on schedule)'
          )
        })
        // A rotation-owned degradation heals on the first successful rotation. The
        // reason's namespace decides, not the state: §24.3 authority refusals get
        // their own state and must heal from it the moment authority is back.
        if (account.stateReason?.startsWith('rotation_')) {
          await this.deps.accounts.update(account.id, { state: 'ready', stateReason: null })
        }
      } catch (e) {
        failed.add(account.id)
        // Every rotation-set reason is rotation_-prefixed: that namespace is
        // exactly what a later successful sweep may clear. §24.3: an instance
        // policy refusal is named specifically, so the horizon warning says the
        // authority was withdrawn instead of reporting a bare upstream status.
        const policy = policyRefusal(e)
        const reason = policy
          ? `rotation_${policy}`
          : e instanceof GitlabTokenPolicyViolation
            ? 'rotation_out_of_policy_token'
            : e instanceof GitlabAccountLeaseLost
              ? 'rotation_lease_lost'
              : e instanceof GitlabApiError
                ? `rotation_gitlab_${e.status || 'unreachable'}`
                : 'rotation_admin_unavailable'
        this.deps.log?.warn({ accountId: account.id, reason }, 'gitlab credential rotation failed')
        await this.deps.accounts.update(account.id, { state: refusalState(reason), stateReason: reason })
      } finally {
        await this.deps.accounts.releaseLease(account.id, owner).catch(() => {})
      }
    }
  }

  /** One purpose-separated PAT, validated before sealing and committed atomically. */
  private async mintCredential(
    orgId: string,
    account: GitlabAgentAccountRecord,
    token: string,
    rootGroupId: number,
    serviceAccountUserId: bigint,
    purpose: GitlabCredentialPurpose,
    owner: string
  ): Promise<void> {
    const scopes = PURPOSE_SCOPES[purpose]
    const expiresAt = expiresAtDate(this.deps.clock.now())
    await this.renew(account.id, owner)
    // Ambiguous-create recovery (§10.2): a marked token we did not record has a
    // lost plaintext — revoke it before minting, sparing the recorded one
    // (rotation's create-before-revoke overlap shares the name deliberately).
    const recorded = await this.deps.credentials.get(account.id, purpose)
    const name = patName(account.username, purpose)
    const strays = (
      await gitlabListServiceAccountTokens(token, rootGroupId, serviceAccountUserId, this.deps.api)
    ).filter((t) => t.name === name && t.active !== false && t.revoked !== true)
    // That listing is exhaustive too: re-prove the fence before the revokes it
    // decides, not only before the create further down.
    await this.renew(account.id, owner)
    for (const stray of strays) {
      if (recorded && BigInt(stray.id) === recorded.externalTokenId) continue
      await gitlabRevokeServiceAccountToken(
        token,
        rootGroupId,
        serviceAccountUserId,
        BigInt(stray.id),
        this.deps.api
      ).catch(() =>
        this.deps.log?.warn({ accountId: account.id, purpose }, 'gitlab stray token revocation is unconfirmed')
      )
    }
    // Renew again right before the create: the stray sweep above may have spent
    // a chunk of the lease on sequential provider calls.
    await this.renew(account.id, owner)
    const grant = await gitlabCreateServiceAccountToken(
      token,
      rootGroupId,
      serviceAccountUserId,
      { name, scopes, expiresAt },
      this.deps.api
    )
    // §24.3: an instance token-lifetime cap makes an EARLIER expiry legitimate
    // operator policy, so it is accepted and becomes the recorded one — the
    // rotation horizon reads that column, so a 30-day cap warns on a 30-day
    // cycle. Null or LATER stays out of policy and fails closed as §7.3 requires.
    // `YYYY-MM-DD` compares lexicographically exactly as it compares in time.
    const granted = typeof grant.expires_at === 'string' ? grant.expires_at : ''
    const withinPolicy = ISO_DATE.test(granted) && granted <= expiresAt
    // §7.3 validation before sealing: identity, scopes, active, bounded expiry.
    const valid =
      typeof grant.token === 'string' &&
      grant.token.length > 0 &&
      grant.active !== false &&
      grant.revoked !== true &&
      withinPolicy &&
      (grant.user_id === undefined || BigInt(grant.user_id) === serviceAccountUserId) &&
      scopes.every((scope) => grant.scopes?.includes(scope)) &&
      grant.scopes?.length === scopes.length
    if (!valid) {
      // Out-of-policy token: revoke by id immediately and fail closed. An
      // id-less response is recorded as restricted cleanup debt.
      if (typeof grant.id === 'number') {
        await gitlabRevokeServiceAccountToken(
          token,
          rootGroupId,
          serviceAccountUserId,
          BigInt(grant.id),
          this.deps.api
        ).catch(() => {
          this.deps.log?.warn(
            { accountId: account.id, purpose, tokenId: grant.id },
            'gitlab out-of-policy token revocation is unconfirmed (restricted cleanup debt)'
          )
        })
      } else {
        this.deps.log?.warn({ accountId: account.id, purpose }, 'gitlab returned an out-of-policy token without an id')
      }
      throw new GitlabTokenPolicyViolation(purpose)
    }
    // Seal first; metadata, sealed value, and the epoch fence commit atomically.
    await this.deps.credentials.commitRotation({
      accountId: account.id,
      purpose,
      externalTokenId: BigInt(grant.id),
      scopes,
      providerExpiresAt: new Date(`${granted}T00:00:00.000Z`),
      sealedToken: await this.deps.cipher.seal(grant.token!, orgScope(OrgId(orgId)))
    })
  }

  /** Per-step atomic renewal: the run must still own the account lease, and the
   *  extension covers the provider request that follows. */
  private async renew(accountId: string, owner: string): Promise<void> {
    const until = new Date(this.deps.clock.now() + ACCOUNT_LEASE_MS)
    if (!(await this.deps.accounts.renewLease(accountId, owner, until))) throw new GitlabAccountLeaseLost()
  }
}

/** A definitively absent external resource IS cleaned up; anything else rethrows. */
function swallow404(e: unknown): void {
  if (e instanceof GitlabApiError && e.code === 'NOT_FOUND') return
  throw e
}
