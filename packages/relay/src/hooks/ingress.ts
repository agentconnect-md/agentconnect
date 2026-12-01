/**
 * Hook ingress — `POST /webhooks/in/:token`, the relay's public generic-webhook
 * endpoint (webhook-triggers-and-github-events.md, decision 1/9). One of the two
 * bearer-less writable public entrypoints in the system, so the defenses are
 * layered and uniform:
 *
 *  - unknown/removed token AND a failed `X-AC-Signature` check both answer 404
 *    (no token-existence oracle);
 *  - per-hook token-bucket rate limit (429);
 *  - `application/json` only, 128 KiB body cap (per-scope parser keeps the RAW
 *    bytes — HMAC is computed over them, never over a re-serialization);
 *  - the payload is NEVER logged.
 *
 * The handler answers 202 the moment the fire is QUEUED (GitHub's 10s delivery
 * timeout shapes the generic contract too); the dispatch verdict lands with the
 * CP asynchronously as an `rc/run-report` EVT — `accepted` opens the HookRun
 * row, a delivery-stage failure closes it as failed. The relay holds no DB and
 * does NOT dedup: a redelivered key is absorbed by the daemon's (sessionKey,
 * msgId) ack replay and the CP's (hookId, deliveryKey) unique row.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Clock } from '@agentconnect.md/connection'
import {
  codeHostHookMetadataOf,
  codeHostHookRuleOf,
  AZURE_DEVOPS_HOOKS_V1_FEATURE,
  AZURE_DEVOPS_V1_FEATURE,
  GITEA_V1_FEATURE,
  GITLAB_COM_V1_FEATURE,
  GITLAB_INSTANCE_V1_FEATURE,
  isSelfManagedGitlabHost,
  HOOK_DELIVERY_REASON_DISPATCH_TIMEOUT,
  HOOK_DELIVERY_REASON_DAEMON_OFFLINE,
  hookSubjectSessionKey,
  pickCodeHostHookMembers,
  RD_GITHUB_THREAD_WORKTREE_CLEANUP_V2,
  RD_CODEHOST_RELEASE_V1,
  RD_HOOK_NOTICE_V1,
  RD_HOOK_INSTRUCTIONS_V1,
  RD_HOOK_TARGET_THREAD_V1,
  type CodeHostHookMetadata,
  type CodeHostHookRule,
  type CodeHostProvider,
  type GithubHookMetadata,
  type RcHookAssign,
  type RcHookRunLookup,
  type RcHookRunLookupOk,
  type RcRunReport,
  type RdHookNotice,
  type RdMsgHook
} from '@agentconnect.md/protocol'
import type { RelayDaemonServer } from '../relay-daemon-server.js'
import type { HookTable } from './hook-table.js'
import type { HookRateLimiter } from './rate-limit.js'
import { verifySha256Header } from './signature.js'
import { hookSnapshotForDelivery } from './hook-snapshot.js'
import type { Logger } from '../log.js'
import { githubRuleByHookId } from './github-installation.js'

/** Raw-body cap for the generic endpoint (design: 128 KiB). */
export const HOOK_BODY_LIMIT = 128 * 1024
/** The envelope's body excerpt cap (design: 64 KiB) — the agent pulls the rest itself. */
export const HOOK_BODY_EXCERPT_MAX = 64 * 1024

/** Missing-connection retry cadence. Including the immediate lookup, daemon
 * placement is checked at t=0, 1s, 4s, and 12s. */
export const HOOK_DISPATCH_RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000] as const

/** Retry cadence for a fire refused only for now: about 8 min, past a full shutdown drain and the hand-over to the next holder. */
export const HOOK_REJECTION_RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 15_000, 30_000, 60_000, 120_000, 240_000] as const

/** Refusals that admitted nothing and may pass, which the daemon does not cache: the sender already has its 202 and never redelivers. */
const RETRYABLE_HOOK_REJECTIONS = new Set(['draining', 'not_holder', 'busy', 'queue_full'])

export interface HookIngressDeps {
  table: HookTable
  /** Late-bound: the rd/* server exists only after `listen()` (routes must register before). */
  daemons: () => Pick<RelayDaemonServer, 'get'> | undefined
  /** Emit one delivery-stage `rc/run-report` EVT to the CP (fire-and-forget). */
  report: (report: RcRunReport) => void
  limiter: HookRateLimiter
  clock: Clock
  log: Logger
  /** Ask the CP for one delivery's run (#3674). Absent ⇒ the delivery read answers 404. */
  lookupRun?: (m: RcHookRunLookup) => Promise<RcHookRunLookupOk>
}

/** Longest delivery key and thread a caller may send; the protocol bounds both the same way. */
const HOOK_KEY_MAX = 200

/** Relay-authored maintenance commands (§12): an older daemon would run them as model prompts. */
function requiresGithubThreadWorktreeCleanup(event: string | undefined, github: GithubHookMetadata): boolean {
  return (
    (event === 'pull_request:merged' && github.subjectKind === 'pull_request') ||
    (event === 'issues:closed' && github.subjectKind === 'issue') ||
    (event === 'issues:deleted' && github.subjectKind === 'issue')
  )
}

/** Daemon features a host's delivery needs before dispatch; the relay fails closed rather than let an older daemon run maintenance as a prompt or mis-scope a thread (§12.3, §24.4). */
const REQUIRED_DAEMON_FEATURES: {
  readonly [P in CodeHostProvider]: (host: CodeHostHookMetadata<P>, event: string | undefined) => readonly string[]
} = {
  github: (host, event) =>
    requiresGithubThreadWorktreeCleanup(event, host.metadata) ? [RD_GITHUB_THREAD_WORKTREE_CLEANUP_V2] : [],
  gitlab: (host) => [
    GITLAB_COM_V1_FEATURE,
    ...(isSelfManagedGitlabHost(host.metadata.host) ? [GITLAB_INSTANCE_V1_FEATURE] : []),
    ...(host.metadata.target.kind === 'release' ? [RD_CODEHOST_RELEASE_V1] : [])
  ],
  // gitea-integration.md §11: one string covers gitea.com and a self-hosted address, so there is no instance bit.
  gitea: (host) => [GITEA_V1_FEATURE, ...(host.metadata.target.kind === 'release' ? [RD_CODEHOST_RELEASE_V1] : [])],
  // azure-devops-integration.md §11.9: a daemon without the hooks slice never sees the member.
  'azure-devops': () => [AZURE_DEVOPS_V1_FEATURE, AZURE_DEVOPS_HOOKS_V1_FEATURE]
}

/** The one generic hop over the provider key: the union-keyed index cannot narrow the pair itself. */
function requiredDaemonFeatures<P extends CodeHostProvider>(
  host: CodeHostHookMetadata<P>,
  event: string | undefined
): readonly string[] {
  return REQUIRED_DAEMON_FEATURES[host.provider](host, event)
}

/** A rule with its display-only fields removed, so a rename refresh cannot revoke an otherwise identical retry; a GitLab project path still counts as authority today. */
const RETRY_AUTHORITY: { readonly [P in CodeHostProvider]: (host: CodeHostHookRule<P>) => unknown } = {
  github: ({ rule }) => ({
    ...rule,
    repoFullName: undefined,
    sessionKeyPrefix: rule.sessionKeyPrefix ?? rule.repoFullName
  }),
  gitlab: ({ rule }) => rule,
  // Every field of a gitea rule is authority: its path is display-only, its signing key, bot and events are not.
  gitea: ({ rule }) => rule,
  // Every field is authority, the subscriptions and signing keys included, as on Gitea.
  'azure-devops': ({ rule }) => rule
}

function retryAuthorityMember<P extends CodeHostProvider>(host: CodeHostHookRule<P>): unknown {
  return RETRY_AUTHORITY[host.provider](host)
}

/** The relay-computed session-affinity key (design decision 7; webhook kind). */
function sessionKeyFor(rule: RcHookAssign, deliveryKey: string, subjectKey?: string): string {
  if (rule.sessionMode === 'shared') return rule.hookId
  // perSubject: the caller names the subject; the `subject:` segment keeps the space disjoint
  // from per-delivery keys, and a delivery without the header degrades to per-delivery.
  if (rule.sessionMode === 'perSubject' && subjectKey) return hookSubjectSessionKey(rule.hookId, subjectKey)
  return `${rule.hookId}:${deliveryKey}`
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({ error: 'Not Found', statusCode: 404 })
}

function hasCompleteDispatchFence(rule: RcHookAssign): boolean {
  return (
    rule.configRevision !== undefined &&
    rule.dispatchRevision !== undefined &&
    rule.dispatchDaemonId !== undefined &&
    rule.reviewPolicy !== undefined &&
    rule.reportingMode !== undefined &&
    rule.gateMode !== undefined &&
    rule.dispatchDaemonId === rule.daemonId
  )
}

/** A fenced retry may follow a placement-only recompile. Everything else is
 * authority: hook kind, agent, trigger configuration, target, and policy. */
function retryRuleIsAuthorized(captured: RcHookAssign, current: RcHookAssign): boolean {
  if (!hasCompleteDispatchFence(captured) || !hasCompleteDispatchFence(current)) {
    // A legacy rule has no revision fence with which to authorize a retarget.
    // It may still survive a transient disconnect when the rule is unchanged.
    return isDeepStrictEqual(captured, current)
  }

  const capturedAuthority = { ...captured } as Record<string, unknown>
  const currentAuthority = { ...current } as Record<string, unknown>
  for (const field of ['daemonId', 'dispatchDaemonId', 'dispatchRevision']) {
    delete capturedAuthority[field]
    delete currentAuthority[field]
  }
  for (const [authority, rule] of [
    [capturedAuthority, captured],
    [currentAuthority, current]
  ] as const) {
    const host = codeHostHookRuleOf(rule)
    if (host) authority[host.provider] = retryAuthorityMember(host)
  }
  return isDeepStrictEqual(capturedAuthority, currentAuthority)
}

/**
 * Turn an ordinary hook delivery into the body-free notice variant: the thread and
 * trusted metadata stay, everything the actor wrote goes, and the delivery key gains a
 * suffix so its run row never collides with the turn this actor was refused. The notice
 * is a fixed daemon-authored post; nothing on this wire becomes model input.
 */
export function noticeDelivery(msg: RdMsgHook, notice: RdHookNotice): RdMsgHook {
  const deliveryKey = `${msg.deliveryKey}:notice`
  // The hook config snapshot is what lets a run project a Check, note or status, and the event is
  // what classifies it as a revision — a notice must never do either, so it carries no snapshot
  // and names itself, not the revision the actor was refused on. The provider member stays: it
  // is how the daemon finds the thread to post on.
  const {
    context,
    configRevision: _configRevision,
    dispatchRevision: _dispatchRevision,
    dispatchDaemonId: _dispatchDaemonId,
    reviewPolicy: _reviewPolicy,
    reportingMode: _reportingMode,
    gateMode: _gateMode,
    // A notice is a fixed maintenance post: never routed, never a host's choice.
    routing: _routing,
    routeSelection: _routeSelection,
    ...rest
  } = msg
  return {
    ...rest,
    deliveryKey,
    msgId: `${msg.hookId}:${deliveryKey}`,
    event: `notice:${notice}`,
    ...(context ? { context: withoutAuthoredText(context) } : {}),
    notice
  }
}

/** The envelope minus every field an actor authored or is identified by; what stays names the thread. */
function withoutAuthoredText(context: NonNullable<RdMsgHook['context']>): NonNullable<RdMsgHook['context']> {
  const {
    bodyExcerpt: _excerpt,
    body: _body,
    title: _title,
    senderLogin: _sender,
    senderAvatarUrl: _avatar,
    authorAssociation: _association,
    subject: _subject,
    ...bare
  } = context
  return bare
}

/** Replace the rolling snapshot as one unit. Deleting first is important: a
 * newly incomplete rule must not inherit optional fence fields from the first
 * attempt when the stable message fields are spread. */
function messageForRetry(rule: RcHookAssign, msg: RdMsgHook): RdMsgHook {
  const stable = { ...msg }
  delete stable.configRevision
  delete stable.dispatchRevision
  delete stable.dispatchDaemonId
  delete stable.reviewPolicy
  delete stable.reportingMode
  delete stable.gateMode
  // A notice never regains the snapshot a retry would otherwise refresh: without one, nothing can project it.
  if (msg.notice !== undefined) return { ...stable, agentId: rule.agentId }
  return {
    ...stable,
    agentId: rule.agentId,
    ...hookSnapshotForDelivery(rule)
  }
}

function reportBase(rule: RcHookAssign, msg: RdMsgHook): Omit<RcRunReport, 'status' | 'reason'> {
  // A notice run's row must be inert to every code-host projection: no snapshot (nothing may
  // project without one) and no subject metadata (no pull number, revision or head for a Check,
  // note or status repair to key it by), so it can never displace the actionable state the
  // refused revision itself left behind.
  const notice = msg.notice !== undefined
  return {
    hookId: rule.hookId,
    deliveryKey: msg.deliveryKey,
    firedAt: msg.firedAt,
    agentId: rule.agentId,
    daemonId: rule.daemonId,
    ...(notice ? {} : hookSnapshotForDelivery(rule)),
    ...(msg.event ? { event: msg.event } : {}),
    ...(notice ? {} : pickCodeHostHookMembers(msg))
  }
}

/**
 * Dispatch one queued fire to its daemon and report the delivery verdict.
 * Exported for unit tests; never throws (the verdict IS the error channel).
 */
export async function dispatchHookFire(
  deps: Pick<HookIngressDeps, 'table' | 'daemons' | 'report' | 'clock' | 'log'>,
  capturedRule: RcHookAssign,
  msg: RdMsgHook
): Promise<void> {
  await new Promise<void>((resolve) => {
    let attemptIndex = 0
    let rejectionIndex = 0

    const attempt = (): void => {
      // Re-read every attempt, an installation rule as this fire's filled-in rule: a change revokes, a complete fence may move it.
      const rule = capturedRule.github
        ? githubRuleByHookId(deps.table, capturedRule.hookId, {
            repoId: capturedRule.github.repoId,
            repoFullName: capturedRule.github.repoFullName
          })
        : deps.table.getByHookId(capturedRule.hookId)
      if (!rule || !retryRuleIsAuthorized(capturedRule, rule)) {
        deps.log.info(`hook dispatch: cancelled changed rule ${capturedRule.hookId}:${msg.deliveryKey}`)
        resolve()
        return
      }

      const dispatchMsg = messageForRetry(rule, msg)
      const base = reportBase(rule, dispatchMsg)
      const conn = deps.daemons()?.get(rule.daemonId)
      if (!conn) {
        if (attemptIndex === HOOK_DISPATCH_RETRY_DELAYS_MS.length - 1) {
          deps.report({ ...base, status: 'failed', reason: HOOK_DELIVERY_REASON_DAEMON_OFFLINE })
          resolve()
          return
        }
        attemptIndex += 1
        deps.clock.setTimeout(attempt, HOOK_DISPATCH_RETRY_DELAYS_MS[attemptIndex]!)
        return
      }

      // Fenced on the live connection and re-read on every attempt: an advertisement changes under a standing rule, and a rollout heals without a convergence pass.
      const host = codeHostHookMetadataOf(dispatchMsg)
      const required = [
        ...(host ? requiredDaemonFeatures(host, dispatchMsg.event) : []),
        // A daemon without the notice slice would run this as an ordinary prompt — for the
        // very actor it was refused as. Host-neutral, because the post is.
        ...(dispatchMsg.notice !== undefined ? [RD_HOOK_NOTICE_V1] : []),
        // A daemon without it would ignore the instructions and run the payload as the instruction.
        ...(dispatchMsg.instructions !== undefined ? [RD_HOOK_INSTRUCTIONS_V1] : []),
        // A daemon without it would ignore the thread and open a new anchor post instead.
        ...(dispatchMsg.targetThread !== undefined ? [RD_HOOK_TARGET_THREAD_V1] : [])
      ]
      if (required.some((feature) => !conn.supports(feature))) {
        deps.report({ ...base, status: 'failed', reason: 'rejected:unsupported' })
        resolve()
        return
      }

      // A throw is ambiguous delivery, never re-sent; a rejection is final unless it refuses only for now.
      let ack: ReturnType<typeof conn.sendMsg>
      try {
        ack = conn.sendMsg(dispatchMsg)
      } catch {
        deps.report({ ...base, status: 'failed', reason: HOOK_DELIVERY_REASON_DISPATCH_TIMEOUT })
        resolve()
        return
      }
      void ack.then(
        (result) => {
          const delay = HOOK_REJECTION_RETRY_DELAYS_MS[rejectionIndex]
          if (!result.accepted && RETRYABLE_HOOK_REJECTIONS.has(result.reason ?? '') && delay !== undefined) {
            deps.log.info(
              `hook dispatch: ${rule.hookId}:${msg.deliveryKey} refused (${result.reason}) — retrying in ${delay}ms`
            )
            rejectionIndex += 1
            // The next holder may still be connecting: give its lookup the missing-connection cadence afresh.
            attemptIndex = 0
            deps.clock.setTimeout(attempt, delay)
            return
          }
          if (result.accepted) deps.report({ ...base, status: 'accepted' })
          else deps.report({ ...base, status: 'failed', reason: `rejected:${result.reason ?? 'unknown'}` })
          resolve()
        },
        () => {
          // Correlator timeout / socket died mid-flight — the daemon may or may
          // not have run it. Record the ambiguity terminally; an exact-fence
          // late daemon completion may still converge the run.
          deps.report({ ...base, status: 'failed', reason: HOOK_DELIVERY_REASON_DISPATCH_TIMEOUT })
          resolve()
        }
      )
    }

    attempt()
  })
}

export function registerHookIngress(app: FastifyInstance, deps: HookIngressDeps): void {
  // Own plugin scope: the buffer content parser (raw bytes for HMAC) must not
  // leak onto the relay's other JSON surfaces (health probes).
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: HOOK_BODY_LIMIT },
      (_req, body, done) => done(null, body)
    )

    scope.post<{ Params: { token: string } }>(
      '/webhooks/in/:token',
      { bodyLimit: HOOK_BODY_LIMIT },
      async (req, reply) => {
        const rule = deps.table.getByToken(req.params.token)
        if (!rule || rule.kind !== 'webhook' || !rule.webhook) return notFound(reply)

        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        // Second capability layer when configured: signature failure reads
        // exactly like an unknown token (uniform 404, no oracle).
        if (
          rule.webhook.hmacSecret &&
          !verifySha256Header(rule.webhook.hmacSecret, raw, req.headers['x-ac-signature'] as string)
        )
          return notFound(reply)

        if (!deps.limiter.allow(rule.hookId)) {
          return reply.code(429).send({ error: 'Too Many Requests', statusCode: 429 })
        }

        const headerKey = req.headers['x-ac-delivery-key']
        const deliveryKey =
          typeof headerKey === 'string' && headerKey.length > 0 && headerKey.length <= 200 ? headerKey : randomUUID()
        // Session affinity (perSubject mode), NOT idempotency: msgId keeps the delivery key, so a
        // retried delivery still dedups while distinct deliveries of one subject share a session.
        const headerSubject = req.headers['x-ac-session-key']
        const subjectKey =
          typeof headerSubject === 'string' && headerSubject.length > 0 && headerSubject.length <= 200
            ? headerSubject
            : undefined

        // #3674: a thread inside the hook's target channel. The caller never picks the channel, so a
        // hook with no target has no thread to continue and refuses one rather than run it elsewhere.
        const headerThread = req.headers['x-ac-thread']
        let targetThread: string | undefined
        if (headerThread !== undefined) {
          if (typeof headerThread !== 'string' || headerThread.length === 0 || headerThread.length > HOOK_KEY_MAX)
            return reply.code(400).send({ error: 'Bad Request', message: 'invalid X-AC-Thread', statusCode: 400 })
          if (!rule.target?.channel)
            return reply.code(400).send({
              error: 'Bad Request',
              message: 'X-AC-Thread needs a hook with a target channel',
              statusCode: 400
            })
          targetThread = headerThread
        }

        const text = raw.toString('utf8')
        const truncated = text.length > HOOK_BODY_EXCERPT_MAX
        const msg: RdMsgHook = {
          source: 'hook',
          agentId: rule.agentId,
          sessionKey: sessionKeyFor(rule, deliveryKey, subjectKey),
          msgId: `${rule.hookId}:${deliveryKey}`,
          hookId: rule.hookId,
          deliveryKey,
          firedAt: new Date(deps.clock.now()).toISOString(),
          ...hookSnapshotForDelivery(rule),
          context: {
            source: 'webhook',
            body: truncated ? text.slice(0, HOOK_BODY_EXCERPT_MAX) : text,
            truncated
          },
          ...(rule.webhook.instructions !== undefined ? { instructions: rule.webhook.instructions } : {}),
          ...(rule.target ? { target: rule.target } : {}),
          ...(targetThread !== undefined ? { targetThread } : {})
        }

        // 202 now; the delivery verdict travels out-of-band (rc/run-report).
        void dispatchHookFire(deps, rule, msg)
        deps.log.info(`hook ingress: queued ${rule.hookId}:${deliveryKey}`)
        return reply.code(202).send({ deliveryKey })
      }
    )

    // #3674: the caller's read of one delivery — its status and, once the daemon reported it, the
    // target thread its turn ran in, so a later delivery can name that thread. Same capability URL,
    // same uniform 404 for an unknown token, a failed signature (over the delivery key: a GET has no
    // body) and a delivery the CP has no run for (yet). Its own rate key: polling never spends deliveries.
    scope.get<{ Params: { token: string; deliveryKey: string } }>(
      '/webhooks/in/:token/deliveries/:deliveryKey',
      async (req, reply) => {
        const rule = deps.table.getByToken(req.params.token)
        if (!rule || rule.kind !== 'webhook' || !rule.webhook || !deps.lookupRun) return notFound(reply)
        const { deliveryKey } = req.params
        if (deliveryKey.length === 0 || deliveryKey.length > HOOK_KEY_MAX) return notFound(reply)
        if (
          rule.webhook.hmacSecret &&
          !verifySha256Header(
            rule.webhook.hmacSecret,
            Buffer.from(deliveryKey, 'utf8'),
            req.headers['x-ac-signature'] as string
          )
        )
          return notFound(reply)
        if (!deps.limiter.allow(`read:${rule.hookId}`)) {
          return reply.code(429).send({ error: 'Too Many Requests', statusCode: 429 })
        }
        let found: RcHookRunLookupOk
        try {
          found = await deps.lookupRun({ hookId: rule.hookId, deliveryKey })
        } catch {
          return reply.code(503).send({ error: 'Service Unavailable', statusCode: 503 })
        }
        if (!found.run) return notFound(reply)
        return reply.code(200).send({
          deliveryKey,
          status: found.run.status,
          ...(found.run.anchor ? { anchor: found.run.anchor } : {})
        })
      }
    )
  })
}
