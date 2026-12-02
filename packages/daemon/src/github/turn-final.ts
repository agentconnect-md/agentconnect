// GitHub's comment target, repository grant and pull-request lifecycle pairing (§6.5, §14.1).
import type {
  CodeHostDelivery,
  CodeHostReplySource,
  CodeHostEffectLease,
  CodeHostFinalPoster,
  CodeHostFinalPosterDeps,
  CodeHostThreadWorktreeCleanup,
  CodeHostTurnFinal
} from '../codehost/turn-final.js'
import type { CodeHostReplyTarget } from '../codehost/reply-target.js'
import { GithubFinalPoster } from './poster.js'
import { PULL_CONTEXT_COMMIT_LIMIT, readPullRequestContext, webhookPullRevision } from '../codehost/pull-context.js'
import { PULL_CONTEXT_FILE_LIMIT, restPullRequestFile } from '../codehost/pull-files.js'

/** The deployment's App speaks to github.com alone, so this root is not a per-turn fact. */
const GITHUB_API_BASE_URL = 'https://api.github.com'

/** What GitHub's members read back on the daemon — the repo-targeted gitcred mint and nothing wider. */
export interface GithubTurnFinalHost {
  /** Issues/PR write for this delivery's repo, no contents; the token never enters agent env. */
  getPostToken(agentId: string, repo: string, hookId: string): Promise<{ token: string }>
  invalidatePost(agentId: string, repo: string, presentedToken?: string): void
}

function replyTarget(msg: CodeHostReplySource): CodeHostReplyTarget | undefined {
  const github = msg.github
  // Inline coordinates and their PR target are one body-free trusted unit.
  if (
    github?.subjectKind === 'pull_request' &&
    github.pullNumber !== undefined &&
    github.reviewThreadRootCommentId !== undefined
  ) {
    return {
      hookId: msg.hookId,
      provider: 'github',
      repo: github.repoFullName,
      number: github.pullNumber,
      ...(github.reviewCommentId
        ? {
            reviewCommentId: github.reviewCommentId,
            triggerComment: { kind: 'review_comment' as const, id: github.reviewCommentId }
          }
        : {}),
      reviewThreadRootCommentId: github.reviewThreadRootCommentId
    }
  }
  // A mixed-version frame without that unit keeps the rolling-compatible ordinary
  // issue/PR comment path derived from HookContext.
  const c = msg.context
  if (!c?.repo || c.number === undefined) return undefined
  return {
    hookId: msg.hookId,
    provider: 'github',
    repo: c.repo,
    number: c.number,
    ...(github?.issueCommentId ? { triggerComment: { kind: 'issue_comment' as const, id: github.issueCommentId } } : {})
  }
}

/** Pair the normalized event with trusted subject metadata so an old or malformed frame cannot turn an ordinary hook into maintenance. */
function worktreeCleanup(delivery: CodeHostDelivery): CodeHostThreadWorktreeCleanup | undefined {
  const github = delivery.github
  if (delivery.event === 'pull_request:merged' && github?.subjectKind === 'pull_request') return 'pull_request_merged'
  if (delivery.event === 'issues:closed' && github?.subjectKind === 'issue') return 'issue_closed'
  if (delivery.event === 'issues:deleted' && github?.subjectKind === 'issue') return 'issue_deleted'
  return undefined
}

function effectLease(agentId: string, target: CodeHostReplyTarget, host: GithubTurnFinalHost): CodeHostEffectLease {
  return {
    token: async () => (await host.getPostToken(agentId, target.repo, target.hookId)).token,
    invalidateToken: (presented) => host.invalidatePost(agentId, target.repo, presented),
    apiBaseUrl: () => GITHUB_API_BASE_URL
  }
}

function finalPoster(target: CodeHostReplyTarget, deps: CodeHostFinalPosterDeps): CodeHostFinalPoster {
  return new GithubFinalPoster(
    { token: deps.token, invalidateToken: deps.invalidateToken, log: deps.log },
    target.repo,
    target.number,
    deps.attribution,
    target.reviewThreadRootCommentId
  )
}

export const githubTurnFinal: CodeHostTurnFinal<'github'> = {
  provider: 'github',
  replyTarget,
  // The App is bound to github.com, so a delivery names no instance that could disagree with the spec.
  hostFence: () => undefined,
  worktreeCleanup,
  effectLease,
  finalPoster,
  pullRequestContext: async (source, agentId, host, signal) => {
    const pr = source.github
    if (pr?.subjectKind !== 'pull_request' || pr.pullNumber === undefined) return undefined
    const target: CodeHostReplyTarget = {
      provider: 'github',
      hookId: source.hookId,
      repo: pr.repoFullName,
      number: pr.pullNumber
    }
    const repo = pr.repoFullName.split('/').map(encodeURIComponent).join('/')
    const path = `/repos/${repo}/pulls/${pr.pullNumber}`
    return readPullRequestContext(
      effectLease(agentId, target, host),
      {
        description: path,
        descriptionField: 'body',
        authorLoginPath: ['user', 'login'],
        baseShaPath: ['base', 'sha'],
        headShaPaths: [['head', 'sha']],
        commits: `${path}/commits?per_page=${PULL_CONTEXT_COMMIT_LIMIT}&page=1`,
        commitMessagePath: ['commit', 'message'],
        files: `${path}/files?per_page=${PULL_CONTEXT_FILE_LIMIT}&page=1`,
        fileCountPath: ['changed_files'],
        file: restPullRequestFile,
        revision: webhookPullRevision(source),
        subjectKnown: source.context?.subject?.body !== undefined
      },
      signal
    )
  },
  reportsAbsentOutput: false
}
