import { z } from 'zod'
import {
  CodeHostExternalId,
  CodeHostProviderString,
  HOOK_KINDS,
  type CodeHostProvider,
  type CodeHostRepoRef
} from '../code-host.js'

/** Decimal wire form for Prisma/GitHub bigint values. */
export const HookBigIntString = z.string().regex(/^(?:0|[1-9]\d*)$/)
export type HookBigIntString = z.infer<typeof HookBigIntString>

/** A generic webhook's owner-authored instructions, put ahead of each fenced delivery payload. */
export const HOOK_INSTRUCTIONS_MAX = 8000
export const HookInstructions = z.string().min(1).max(HOOK_INSTRUCTIONS_MAX)

/** The highest formal-review event one hook permits. */
export const HookReviewPolicy = z.enum(['off', 'comment', 'request_changes', 'full'])
export type HookReviewPolicy = z.infer<typeof HookReviewPolicy>

/** External run-reporting transport. `status` is reserved for the later R3. */
export const HookReportingMode = z.enum(['off', 'check', 'status'])
export type HookReportingMode = z.infer<typeof HookReportingMode>

/** R2a only admits informational; `required` remains a fail-closed future mode. */
export const HookGateMode = z.enum(['informational', 'required'])
export type HookGateMode = z.infer<typeof HookGateMode>

/**
 * Exact config + dispatch identity captured when the CP compiles a hook fire.
 *
 * The relay-facing frames expose these fields individually at top level so an
 * older CP/relay can omit them without making the whole fire undecodable. A
 * consumer MUST have every field before enabling review/reporting; absence is
 * not filled with a revision and therefore fails closed. Action-time RPCs use
 * this complete object so a partially rolled-out tuple cannot authorize an
 * effect.
 */
export const HookConfigSnapshot = z.object({
  configRevision: HookBigIntString,
  dispatchRevision: HookBigIntString,
  dispatchDaemonId: z.string().uuid(),
  reviewPolicy: HookReviewPolicy,
  reportingMode: HookReportingMode,
  gateMode: HookGateMode
})
export type HookConfigSnapshot = z.infer<typeof HookConfigSnapshot>

/** Optional top-level form used only on rolling-compatible delivery frames. */
export const OptionalHookConfigSnapshot = HookConfigSnapshot.partial()
export type OptionalHookConfigSnapshot = z.infer<typeof OptionalHookConfigSnapshot>

/** Signature-verified, body-free GitHub subject/revision metadata; optional review and comment ids preserve mixed-version decoding. */
export const GithubHookMetadata = z
  .object({
    repoId: HookBigIntString,
    repoFullName: z.string().min(1),
    sourceInstallationId: HookBigIntString,
    subjectKind: z.enum(['issue', 'pull_request']),
    pullNumber: z.number().int().positive().optional(),
    headSha: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    reportSha: z.string().min(1).optional(),
    headRepoFullName: z.string().min(1).optional(),
    mergeCommitSha: z.string().min(1).optional(),
    isDraft: z.boolean().optional(),
    baseChanged: z.boolean().optional(),
    // Relay-derived: an authorized workflow approval asks for the waiting review, which reopens the review generation.
    explicitReviewRequest: z.boolean().optional(),
    // Relay-derived: an authorized PR-conversation mention under a rule that enables formal reviews; the Agent decides whether to review, and the body stays off the CP wire.
    optionalReview: z.boolean().optional(),
    pullRequestReviewId: HookBigIntString.refine((value) => value !== '0').optional(),
    reviewCommentId: HookBigIntString.optional(),
    reviewThreadRootCommentId: HookBigIntString.optional(),
    // The `issue_comment` delivery's own comment id — the exact acknowledgement-reaction
    // target. `reviewCommentId` above is the same fact for an inline review comment; a
    // delivery with neither was fired by the subject itself.
    issueCommentId: HookBigIntString.optional()
  })
  .superRefine((value, ctx) => {
    if (value.subjectKind === 'pull_request' && value.pullNumber === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['pullNumber'],
        message: 'pullNumber is required for a pull_request subject'
      })
    }
    if (value.reportSha !== undefined && value.headSha === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reportSha'],
        message: 'reportSha requires an authoritative headSha'
      })
    }
    if (value.reportSha !== undefined && value.headSha !== undefined && value.reportSha !== value.headSha) {
      ctx.addIssue({
        code: 'custom',
        path: ['reportSha'],
        message: 'R2a reports only the authoritative pull head SHA'
      })
    }
  })
export type GithubHookMetadata = z.infer<typeof GithubHookMetadata>

/** A signed `changes.base` makes `pull_request:edited` a revision; `ready_for_review` passes only a draft-skipping rule. */
export function isGithubPullRequestRevisionEvent(
  event: string | undefined,
  github?: Pick<GithubHookMetadata, 'baseChanged'>
): boolean {
  return (
    event === 'pull_request:opened' ||
    event === 'pull_request:synchronize' ||
    event === 'pull_request:ready_for_review' ||
    (event === 'pull_request:edited' && github?.baseChanged === true)
  )
}

/** Actions `release:*` skips: `created` saves a draft or precedes `published`; `released`/`prereleased` restate a publish or an edit. */
export const GITHUB_RELEASE_RESTATED_EVENTS: ReadonlySet<string> = new Set([
  'release:created',
  'release:released',
  'release:prereleased'
])

/** One GitLab hook subject: issue/MR by IID, or a standalone push ref (gitlab-com-integration.md §17.2). */
export const GitlabHookTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('issue'), iid: z.number().int().positive() }),
  z.object({
    kind: z.literal('merge_request'),
    iid: z.number().int().positive(),
    // Source-project + revision facts, present when the verified payload carries them.
    sourceProjectId: HookBigIntString.optional(),
    headSha: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    isDraft: z.boolean().optional(),
    // Relay-derived trusted routing fact (reviewer request / authorized mention);
    // authored text stays off the CP wire, exactly like explicitReviewRequest above.
    explicitReviewRequest: z.boolean().optional()
  }),
  z.object({ kind: z.literal('push'), ref: z.string().min(1) }),
  // Every release of the repository continues one session; an older daemon cannot decode this member (RD_CODEHOST_RELEASE_V1).
  z.object({ kind: z.literal('release'), tag: z.string().min(1) })
])
export type GitlabHookTarget = z.infer<typeof GitlabHookTarget>

/** Signature-verified, body-free GitLab subject metadata — the trusted normalization
 *  discriminator the daemon recomputes session keys from; never inferred from model-visible text. */
export const GitlabHookMetadata = z.object({
  projectId: HookBigIntString,
  projectPath: z.string().min(1), // current namespaced path — display only, never a match key
  webhookId: HookBigIntString.optional(),
  // The instance this delivery came from, copied from the compiled rule and never read
  // off the payload (§24.4). The turn-time fence: a delivery whose host disagrees with the
  // session's spec-carried host is refused, never re-targeted. Absent means GitLab.com.
  host: z.string().optional(),
  target: GitlabHookTarget,
  // The note delivery's own id — GitLab's counterpart of `issueCommentId`, and the exact
  // acknowledgement-reaction target. Absent ⇒ the subject itself fired this delivery.
  noteId: HookBigIntString.optional()
})
export type GitlabHookMetadata = z.infer<typeof GitlabHookMetadata>

/** One Gitea hook subject (gitea-integration.md §8): issues and pull requests share one index space, so the subject kind is the discriminator. */
export const GiteaHookTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('issue'), index: z.number().int().positive() }),
  z.object({
    kind: z.literal('pull'),
    index: z.number().int().positive(),
    // Source-repository + revision facts, present when the verified payload carries them.
    sourceRepoId: HookBigIntString.optional(),
    headSha: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    isDraft: z.boolean().optional(),
    // Relay-derived trusted routing fact (reviewer request / authorized mention); authored text stays off the CP wire.
    explicitReviewRequest: z.boolean().optional()
  }),
  z.object({ kind: z.literal('push'), ref: z.string().min(1) }),
  // Every release of the repository continues one session; an older daemon cannot decode this member (RD_CODEHOST_RELEASE_V1).
  z.object({ kind: z.literal('release'), tag: z.string().min(1) })
])
export type GiteaHookTarget = z.infer<typeof GiteaHookTarget>

/** Signature-verified, body-free Gitea subject metadata — the trusted normalization
 *  discriminator the daemon recomputes session keys from; never inferred from model-visible text. */
export const GiteaHookMetadata = z.object({
  repoId: HookBigIntString,
  repoPath: z.string().min(1), // current owner/repo — display only, never a match key
  webhookId: HookBigIntString.optional(),
  // The instance this delivery came from, copied from the compiled rule and never read off the
  // payload (gitea-integration.md §3). The turn-time fence: a delivery whose host disagrees with
  // the session's spec-carried host is refused, never re-targeted. Absent means gitea.com.
  host: z.string().optional(),
  target: GiteaHookTarget,
  // The comment delivery's own id — Gitea's counterpart of `issueCommentId`, and the exact
  // acknowledgement-reaction target. Absent means the subject itself fired this delivery.
  commentId: HookBigIntString.optional()
})
export type GiteaHookMetadata = z.infer<typeof GiteaHookMetadata>

/** What one Azure DevOps service hook subscription delivers (azure-devops-integration.md §11.2); an update's kind is not in its body, so the subscription names it. */
export const AZURE_DEVOPS_DELIVERY_KINDS = [
  'opened',
  'revision',
  'reviewers',
  'state',
  'merged',
  'comment',
  'push'
] as const
export const AzureDevOpsDeliveryKind = z.enum(AZURE_DEVOPS_DELIVERY_KINDS)
export type AzureDevOpsDeliveryKind = z.infer<typeof AzureDevOpsDeliveryKind>

/** One Azure DevOps hook subject (§11.4): a pull request by id, or one pushed ref; there are no issues or releases. */
export const AzureDevOpsHookTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pull'),
    pullRequestId: z.number().int().positive(),
    // The source commit an opened delivery's full resource names; the update kinds carry only the id, and the daemon reads the rest.
    headSha: z.string().min(1).optional(),
    isDraft: z.boolean().optional(),
    // A state delivery only: this rule starts a turn if the daemon's read finds the pull request reopened; otherwise it is cleanup alone.
    admitsReopened: z.boolean().optional()
  }),
  z.object({ kind: z.literal('push'), ref: z.string().min(1) })
])
export type AzureDevOpsHookTarget = z.infer<typeof AzureDevOpsHookTarget>

/** Credential-verified, body-free Azure DevOps subject metadata, copied from the compiled rule and the checked resource; never inferred from model-visible text. */
export const AzureDevOpsHookMetadata = z.object({
  repoId: HookBigIntString, // the surrogate repository id — the match key
  repoPath: z.string().min(1), // organization/project/repository — display only, never a match key
  organization: z.string().min(1),
  projectId: z.guid().toLowerCase(),
  repositoryId: z.guid().toLowerCase(),
  // The subscription's kind: the daemon classifies an update on its own read of the pull request, never on the body.
  deliveryKind: AzureDevOpsDeliveryKind,
  target: AzureDevOpsHookTarget,
  // A comment delivery's thread and comment: the reply thread and the acknowledgement target.
  threadId: HookBigIntString.optional(),
  commentId: HookBigIntString.optional()
})
export type AzureDevOpsHookMetadata = z.infer<typeof AzureDevOpsHookMetadata>

/** The wire shape every code-host member reader accepts: one optional member per provider, named by its id. */
export interface CodeHostHookMembers {
  github?: GithubHookMetadata | undefined
  gitlab?: GitlabHookMetadata | undefined
  gitea?: GiteaHookMetadata | undefined
  azureDevOps?: AzureDevOpsHookMetadata | undefined
}

/** The trusted member each provider's wire member carries; a provider missing here fails to compile below. */
interface CodeHostHookMetadataByProvider {
  github: GithubHookMetadata
  gitlab: GitlabHookMetadata
  gitea: GiteaHookMetadata
  'azure-devops': AzureDevOpsHookMetadata
}

/** The trusted member typed for one provider. */
export type CodeHostHookMetadataOf<P extends CodeHostProvider> = CodeHostHookMetadataByProvider[P]

/** Decode-time view of a frame's trusted member (gitea-integration.md §13): one provider-keyed arm over the optional wire siblings, plus the rename-stable repo key. */
export type CodeHostHookMetadata<P extends CodeHostProvider = CodeHostProvider> = {
  [K in P]: { provider: K; repo: Required<CodeHostRepoRef>; metadata: CodeHostHookMetadataOf<K> }
}[P]

/** Every member a frame carries, in provider order — a well-formed frame carries at most one; a new provider adds its arm here. */
function codeHostHookMembers(frame: CodeHostHookMembers): CodeHostHookMetadata[] {
  const members: CodeHostHookMetadata[] = []
  if (frame.github) {
    const { repoId: externalId, repoFullName: path } = frame.github
    members.push({ provider: 'github', repo: { provider: 'github', externalId, path }, metadata: frame.github })
  }
  if (frame.gitlab) {
    const { projectId: externalId, projectPath: path } = frame.gitlab
    members.push({ provider: 'gitlab', repo: { provider: 'gitlab', externalId, path }, metadata: frame.gitlab })
  }
  if (frame.gitea) {
    const { repoId: externalId, repoPath: path } = frame.gitea
    members.push({ provider: 'gitea', repo: { provider: 'gitea', externalId, path }, metadata: frame.gitea })
  }
  if (frame.azureDevOps) {
    const { repoId: externalId, repoPath: path } = frame.azureDevOps
    const repo = { provider: 'azure-devops', externalId, path } as const
    members.push({ provider: 'azure-devops', repo, metadata: frame.azureDevOps })
  }
  return members
}

/** The one provider member a frame carries; undefined for none or (malformed) several, so a consumer fails closed on both. */
export function codeHostHookMetadataOf(frame: CodeHostHookMembers): CodeHostHookMetadata | undefined {
  const members = codeHostHookMembers(frame)
  return members.length === 1 ? members[0] : undefined
}

/** The pull/merge-request revision a trusted member carries; undefined for an issue, a push, or a head-less subject. */
export function codeHostHookRevisionOf(
  member: CodeHostHookMetadata
): { headSha: string; baseSha?: string } | undefined {
  let headSha: string | undefined
  let baseSha: string | undefined
  if (member.provider === 'github') {
    if (member.metadata.subjectKind !== 'pull_request') return undefined
    ;({ headSha, baseSha } = member.metadata)
  } else if (member.provider === 'gitlab') {
    if (member.metadata.target.kind !== 'merge_request') return undefined
    ;({ headSha, baseSha } = member.metadata.target)
  } else if (member.provider === 'gitea') {
    if (member.metadata.target.kind !== 'pull') return undefined
    ;({ headSha, baseSha } = member.metadata.target)
  } else {
    if (member.metadata.target.kind !== 'pull') return undefined
    ;({ headSha } = member.metadata.target)
  }
  return headSha ? { headSha, ...(baseSha ? { baseSha } : {}) } : undefined
}

/** A frame's provider members copied forward as they are, for a frame that forwards trusted metadata rather than reading it. */
export function pickCodeHostHookMembers(frame: CodeHostHookMembers): CodeHostHookMembers {
  return {
    ...(frame.github ? { github: frame.github } : {}),
    ...(frame.gitlab ? { gitlab: frame.gitlab } : {}),
    ...(frame.gitea ? { gitea: frame.gitea } : {}),
    ...(frame.azureDevOps ? { azureDevOps: frame.azureDevOps } : {})
  }
}

export const HookReviewEvent = z.enum(['COMMENT', 'REQUEST_CHANGES', 'APPROVE'])
export type HookReviewEvent = z.infer<typeof HookReviewEvent>

export const HookReviewVerdict = z.enum(['pass', 'fail', 'neutral'])
export type HookReviewVerdict = z.infer<typeof HookReviewVerdict>

/** Short machine code only; raw GitHub/runtime exception text never crosses to reporting. */
const HookReviewResultCode = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9_:-]+$/)

/**
 * Body-free outcome of one reserved formal-review attempt.
 *
 * `not_submitted` is only legal after a deterministic no-effect failure and
 * lets the CP release the reservation. An uncertain POST remains `ambiguous`
 * until marker reconciliation proves whether GitHub created it.
 */
export const HookReviewResult = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('submitted'),
    reviewId: z.string().min(1),
    event: HookReviewEvent,
    verdict: HookReviewVerdict,
    commitId: z.string().min(1)
  }),
  z.object({ state: z.literal('not_submitted'), code: HookReviewResultCode }),
  z.object({ state: z.literal('ambiguous'), code: HookReviewResultCode })
])
export type HookReviewResult = z.infer<typeof HookReviewResult>

/** A submitted review settles its reservation as the reserved event, or as the COMMENT GitHub downgrades the author's own verdict to. */
export function hookReviewEventSettles(reserved: string | null, published: HookReviewEvent): boolean {
  return reserved !== null && (reserved === published || published === 'COMMENT')
}

/** Body-free identity of the daemon's one fallback GitHub comment. */
export const GithubPublishedComment = z.object({
  kind: z.enum(['issue_comment', 'review_comment']),
  commentId: HookBigIntString
})
export type GithubPublishedComment = z.infer<typeof GithubPublishedComment>

/** Provider-neutral counterpart of GithubPublishedComment: the one published output's
 *  identity (e.g. a GitLab note id). `kind` is provider vocabulary, open by design. */
export const PublishedHookOutput = z.object({
  provider: CodeHostProviderString,
  kind: z.string().min(1), // e.g. 'note'
  externalId: CodeHostExternalId
})
export type PublishedHookOutput = z.infer<typeof PublishedHookOutput>

/**
 * Hook (inbound-webhook trigger) frames — webhook-triggers-and-github-events.md.
 *
 * A hook maps an inbound webhook delivery to ONE AGENT turn. The CP owns the
 * definition (`HookDef`) and compiles it into relay-side rules
 * (`rc/hook-assign`, frames/relay-cp.ts); the relay pool is the public ingress
 * that verifies + matches + dispatches the trigger to the target daemon as an
 * `rd/msg` `hook` member (frames/relay-daemon.ts). Event payloads never touch
 * the CP. R1/R2a add only metadata barriers and action-result control frames;
 * the model-visible body remains relay↔daemon.
 */

/**
 * The trimmed event envelope a fire carries — bounded excerpts only; the full
 * payload lives in relay/daemon memory for the duration of the dispatch and the
 * agent pulls source-of-truth content itself (gh / API) when it needs more.
 * The whole frame rides under the 256 KiB frame cap; these excerpt caps are far
 * below it. Trust differs by kind (design security boundary 1): a webhook `body` IS the
 * caller's message (the URL is a capability credential), while github excerpts
 * (P2) are untrusted third-party content the daemon fences in the prompt.
 */
export const HookContext = z.object({
  source: z.enum(HOOK_KINDS),
  // ── github (P2) ──
  event: z.string().optional(), // 'issues' | 'pull_request' | 'issue_comment' | 'deployment' | 'deployment_status' | 'release'
  action: z.string().optional(), // 'opened' | 'synchronize' | 'created' | … (a deployment_status carries its state here)
  repo: z.string().optional(), // 'owner/repo'
  number: z.number().int().optional(), // issue/PR number
  title: z.string().optional(),
  senderLogin: z.string().optional(),
  senderAvatarUrl: z.string().url().optional(),
  authorAssociation: z.string().optional(),
  labels: z.array(z.string()).optional(),
  htmlUrl: z.string().optional(),
  bodyExcerpt: z.string().optional(), // ≤4 KiB
  // The issue/PR itself; its description keeps both ends within 8 KiB (code-host-decisions.md §5).
  subject: z
    .object({
      authorLogin: z.string().optional(),
      authorType: z.string().optional(),
      authorAssociation: z.string().optional(),
      state: z.string().optional(),
      draft: z.boolean().optional(),
      body: z.string().optional(),
      bodyTruncated: z.boolean().optional()
    })
    .optional(),
  // ── github deployment (no thread: the environment is the subject) ──
  environment: z.string().optional(), // 'production'
  ref: z.string().optional(), // the deployed ref, as GitHub names it
  sha: z.string().optional(), // the deployed commit
  // ── code-host release (no thread: every release of the repository continues one session) ──
  release: z
    .object({
      tag: z.string(), // 'v1.2.0'
      target: z.string().optional(), // the branch or commit the tag was cut from
      prerelease: z.boolean().optional(),
      draft: z.boolean().optional()
    })
    .optional(),
  // ── webhook ──
  body: z.string().optional(), // raw body, truncated to ≤64 KiB
  truncated: z.boolean().optional()
})
export type HookContext = z.infer<typeof HookContext>

/** Normalized quota failure; the unfinished review Check remains non-passing. */
export const HOOK_REPORT_REASON_PROVIDER_QUOTA_EXHAUSTED = 'provider_quota_exhausted' as const

/** Normalized provider sign-in failure; the unfinished review Check remains non-passing. */
export const HOOK_REPORT_REASON_PROVIDER_AUTH_REQUIRED = 'provider_auth_required' as const

/** Normalized infrastructure interruption: the daemon stopped serving the agent mid-turn (a duty
 * handover, or a self-fence on an unrenewed lease). Distinct from a user stop because nothing was
 * judged and the same work can simply be run again. */
export const HOOK_REPORT_REASON_AGENT_HANDOVER = 'agent_handover' as const

/** The delivery's session is bound to another source, so its turn was refused before it ran. */
export const HOOK_REPORT_REASON_SESSION_SOURCE_MISMATCH = 'session_source_mismatch' as const

/** A session could not start because the daemon's `sandbox.mounts` configuration names a path its host cannot provide. */
export const HOOK_REPORT_REASON_SANDBOX_MOUNT_UNAVAILABLE = 'sandbox_mount_unavailable' as const

/** The hook's settings changed after dispatch, so `hook/start` refused the run (as `details.reason`) and no turn ran. */
export const HOOK_REPORT_REASON_HOOK_CHANGED = 'hook_changed' as const

/** A `notice` delivery posted its fixed text; the run row records a post, not a model turn. */
export const HOOK_REPORT_REASON_NOTICE_POSTED = 'notice_posted' as const
/** A `notice` delivery found its thread already carried one — a thread is told once. */
export const HOOK_REPORT_REASON_NOTICE_ALREADY_POSTED = 'notice_already_posted' as const
/** A delivery's `targetThread` is not a thread in its target channel, so no session started (`rejected:` on the run). */
export const HOOK_TARGET_THREAD_NOT_FOUND = 'target_thread_not_found' as const
/** The platform could not show the named thread now (a failed or missing read), so no session started. */
export const HOOK_TARGET_THREAD_UNCONFIRMED = 'target_thread_unconfirmed' as const

/**
 * `hook/report` (D→C REQ → generic `ack`) — the dispatched turn ended; closes
 * the `HookRun` row the relay's `rc/run-report` opened. Same discipline as
 * `cron/report`: scoped (the agent must be placed on the reporting daemon),
 * latest-wins, lost reports harvested by the HookRunReaper (late arrivals may
 * still overwrite `orphaned`). The daemon retains a metadata-only outbox entry
 * until ACK. Keyed by `(hookId, deliveryKey)`.
 */
/** Where a delivery's turn ran in its target: the anchor post's thread, or the thread the delivery named. No body crosses. */
export const HookAnchor = z.object({
  channel: z.string().min(1).max(200),
  thread: z.string().min(1).max(200)
})
export type HookAnchor = z.infer<typeof HookAnchor>

export const HookReport = z
  .object({
    hookId: z.string().uuid(),
    agentId: z.string().uuid(), // the owning agent — scopes the report to its daemon
    deliveryKey: z.string().min(1),
    // Rolling-compatible copy of the exact accepted dispatch tuple. Every field
    // is optional on the delivery frame, but review/report consumers require the
    // complete HookConfigSnapshot before taking an effect.
    ...OptionalHookConfigSnapshot.shape,
    event: z.string().min(1).optional(), // 'pull_request:synchronize', etc.
    github: GithubHookMetadata.optional(),
    gitlab: GitlabHookMetadata.optional(),
    gitea: GiteaHookMetadata.optional(),
    azureDevOps: AzureDevOpsHookMetadata.optional(),
    status: z.enum(['success', 'failed']),
    durationMs: z.number().int().nonnegative().optional(), // dispatch → turn end
    sessionId: z.string().optional(), // the session the run prompted, by its outward id (§1.1)
    reason: z.string().optional(), // short failure text (status "failed")
    // A submitted result is repeated here as recovery if the immediate
    // github/review-result request was lost. No review/comment body crosses CP.
    reviewAttemptId: z.string().uuid().optional(),
    reviewResult: HookReviewResult.optional(),
    // Exact public fallback location. The comment body remains daemon-owned.
    publishedComment: GithubPublishedComment.optional(),
    // Provider-neutral counterpart (one of the two, never both).
    publishedOutput: PublishedHookOutput.optional(),
    // The target thread the turn ran in, so a caller can name it on a later delivery (#3674).
    anchor: HookAnchor.optional()
  })
  .superRefine((report, ctx) => {
    if ((report.reviewAttemptId === undefined) !== (report.reviewResult === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: report.reviewAttemptId === undefined ? ['reviewAttemptId'] : ['reviewResult'],
        message: 'reviewAttemptId and reviewResult must be reported together'
      })
    }
    // An inline thread reply is not the top-level fallback: a verdict amendment may ride beside it.
    if (
      (report.publishedComment?.kind === 'issue_comment' || report.publishedOutput) &&
      report.reviewResult?.state === 'submitted'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [report.publishedComment ? 'publishedComment' : 'publishedOutput'],
        message: 'a submitted formal review and fallback comment are mutually exclusive'
      })
    }
    if (report.publishedComment && report.publishedOutput) {
      ctx.addIssue({
        code: 'custom',
        path: ['publishedOutput'],
        message: 'publishedComment and publishedOutput are mutually exclusive'
      })
    }
    const members = codeHostHookMembers(report)
    if (members.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: [members[1]!.provider],
        message: 'provider metadata members are mutually exclusive'
      })
    }
  })
export type HookReport = z.infer<typeof HookReport>

/** The daemon has begun preparing an accepted GitHub review, before a session exists. */
export const HookPreparing = z.object({
  hookId: z.string().uuid(),
  agentId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  ...HookConfigSnapshot.shape
})
export type HookPreparing = z.infer<typeof HookPreparing>
export const HookPreparingOk = z.object({ accepted: z.literal(true) })
export type HookPreparingOk = z.infer<typeof HookPreparingOk>

/** Why a formal review lost its exact checkout; a fixed enum so it can label a metric. */
export const ReviewCheckoutDegradedReason = z.enum([
  'no_review_root',
  'fetch_timeout',
  'sandbox_conflict',
  'authority_draining',
  'credential_unavailable',
  'revision_mismatch',
  'other'
])
export type ReviewCheckoutDegradedReason = z.infer<typeof ReviewCheckoutDegradedReason>

/** How a formal review's workspace was prepared: the exact verified checkout, or revision-only for a reason. */
export const ReviewCheckout = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('exact') }),
  z.object({ outcome: z.literal('degraded'), reason: ReviewCheckoutDegradedReason })
])
export type ReviewCheckout = z.infer<typeof ReviewCheckout>

/**
 * `hook/start` (D→C REQ) — metadata barrier immediately before an accepted
 * GitHub hook enters the model prompt. A successful reply means the CP durably
 * attached the authoritative revision to the accepted HookRun and, for R2a,
 * advanced its informational projection to in_progress.
 */
export const HookStart = z
  .object({
    hookId: z.string().uuid(),
    agentId: z.string().uuid(),
    deliveryKey: z.string().min(1),
    sessionId: z.string().min(1).optional(), // the turn's session by its outward id (§1.1); rolling-compatible
    event: z.string().min(1).optional(),
    // Provider one-of: exactly one member carries the trusted subject metadata.
    // `github` was required pre-GitLab, so every existing sender stays valid.
    github: GithubHookMetadata.optional(),
    gitlab: GitlabHookMetadata.optional(),
    gitea: GiteaHookMetadata.optional(),
    azureDevOps: AzureDevOpsHookMetadata.optional(),
    reviewCheckout: ReviewCheckout.optional(), // only on a turn that prepared a formal review's workspace
    ...HookConfigSnapshot.shape
  })
  .superRefine((start, ctx) => {
    if (codeHostHookMembers(start).length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['github'],
        message: 'exactly one provider metadata member is required'
      })
    }
  })
export type HookStart = z.infer<typeof HookStart>

/** The sealed verdict a conversation turn may amend: this hook's latest on the turn's own revision. */
export const HookReviewAmendment = z.object({
  reportSha: z.string().min(1),
  event: HookReviewEvent,
  verdict: HookReviewVerdict
})
export type HookReviewAmendment = z.infer<typeof HookReviewAmendment>

// `amendment` names the one formal-review authority a `review_action_only` turn can hold; an older CP omits it.
export const HookStartOk = z.object({ accepted: z.literal(true), amendment: HookReviewAmendment.optional() })
export type HookStartOk = z.infer<typeof HookStartOk>

/** D→C action-time authorization for one formal GitHub review attempt. */
export const GithubReviewAuthorize = z.object({
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  attemptId: z.string().uuid(),
  requestedEvent: HookReviewEvent,
  requestedVerdict: HookReviewVerdict,
  snapshot: HookConfigSnapshot
})
export type GithubReviewAuthorize = z.infer<typeof GithubReviewAuthorize>

/** Trusted target echoed with a broker-only purpose token. Secret: never log. */
export const GithubReviewAuthorized = z.object({
  attemptId: z.string().uuid(),
  token: z.string().min(1),
  ttlSec: z.number().int().positive(),
  expiresAt: z.string().datetime(),
  repoId: HookBigIntString,
  repoFullName: z.string().min(1),
  pullNumber: z.number().int().positive(),
  expectedHeadSha: z.string().min(1),
  expectedBaseSha: z.string().min(1)
})
export type GithubReviewAuthorized = z.infer<typeof GithubReviewAuthorized>

/**
 * Immediate metadata-only convergence after the daemon's GitHub review POST.
 * Submitted metadata is also repeated on HookReport for lost-REP recovery.
 */
export const GithubReviewResultReport = z.object({
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  attemptId: z.string().uuid(),
  snapshot: HookConfigSnapshot,
  result: HookReviewResult
})
export type GithubReviewResultReport = z.infer<typeof GithubReviewResultReport>

export const GithubReviewResultOk = z.object({ accepted: z.literal(true) })
export type GithubReviewResultOk = z.infer<typeof GithubReviewResultOk>

/** D→C: the Agent declared it is starting the review a mention offered, so the Check can show it in progress. */
export const GithubReviewDeclare = z.object({
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  snapshot: HookConfigSnapshot
})
export type GithubReviewDeclare = z.infer<typeof GithubReviewDeclare>

export const GithubReviewDeclareOk = z.object({ accepted: z.literal(true) })
export type GithubReviewDeclareOk = z.infer<typeof GithubReviewDeclareOk>
