// Open session and Fork (artifacts.md §11.7, D29, D49): which button a shown revision gets, the composer text, and fork refusals.
import { ApiError } from './api'
import { ARTIFACTS_NOT_ENABLED, type ArtifactEdit } from './artifact'
import { writeArtifactViewer } from './artifact-viewer-url'

/** Why the button is Fork: an older revision is shown, or the person only views the artifact (§11.7). */
export type ArtifactForkReason = 'older' | 'no-change'

/** Why Edit has no default agent: a person uploaded the file, the producing agent was deleted, or the person cannot use it. */
export type ArtifactEditPickReason = 'no-agent' | 'agent-deleted' | 'agent-unavailable'

export type ArtifactEditButton =
  | { kind: 'none' }
  /** Open session: back to `session`, else a new session whose agent the person picks when `agentId` is null, for `reason`. */
  | { kind: 'edit'; agentId: string | null; reason: ArtifactEditPickReason | null; session: ArtifactEdit['session'] }
  /** `agentId` null means the person picks the fork's agent. */
  | { kind: 'fork'; reason: ArtifactForkReason; agentId: string | null }

/** The button for `shown`: the CP's verdict on the latest revision, made Fork for an older one, for everyone. */
export function artifactEditButton(edit: ArtifactEdit, latestRevision: number, shown: number): ArtifactEditButton {
  if (edit.action === 'none') return { kind: 'none' }
  if (shown < latestRevision) return { kind: 'fork', reason: 'older', agentId: edit.agentId }
  if (edit.action === 'fork') return { kind: 'fork', reason: 'no-change', agentId: edit.agentId }
  // An editor whose producing agent is gone or not theirs still edits, with an agent they pick.
  if (!edit.agentId)
    return { kind: 'edit', agentId: null, reason: edit.reason ?? 'agent-unavailable', session: edit.session }
  return { kind: 'edit', agentId: edit.agentId, reason: null, session: edit.session }
}

/** The composer's text for a new session, from the id and revision number only, never from a title or link text. */
export function artifactEditPrompt(
  t: (key: 'prompt', values: { id: string; revision: number }) => string,
  artifact: { id: string; latestRevision: number }
): string {
  return t('prompt', { id: artifact.id, revision: artifact.latestRevision })
}

/** The session page Open session or a fork lands on; on a desktop it names the artifact, so the viewer opens in the dock beside it. */
export function artifactChatPath(sessionId: string, artifactId: string, beside: boolean): string {
  const path = `/sessions/${encodeURIComponent(sessionId)}`
  if (!beside) return path
  return `${path}?${writeArtifactViewer('', { artifactId, path: null, placement: 'dock' }).toString()}`
}

/** One idempotency key per fork confirmation, reused by every retry of it. */
export function newForkKey(): string {
  return crypto.randomUUID()
}

export type ForkRefusalMessage =
  | 'agentRequired'
  | 'agentInvalid'
  | 'changed'
  | 'sourceGone'
  | 'notFound'
  | 'orgLimit'
  | 'conflict'
  | 'notEnabled'
  | 'copyFailed'
  | 'failed'

/** What a failed fork shows: its message, whether retrying is offered, a fresh key, and the picker it now needs. */
export interface ForkRefusal {
  message: ForkRefusalMessage
  retry: boolean
  newKey: boolean
  pick: ArtifactEditPickReason | null
}

const refusal = (message: ForkRefusalMessage, over: Partial<Omit<ForkRefusal, 'message'>> = {}): ForkRefusal => ({
  message,
  retry: false,
  newKey: false,
  pick: null,
  ...over
})

/** `createArtifactFork`'s refusals; a failed copy or a lost answer retries with the same key, which returns the same fork. */
export function forkRefusal(error: unknown): ForkRefusal {
  if (!(error instanceof ApiError)) return refusal('failed', { retry: true })
  switch (error.code) {
    case 'ARTIFACT_FORK_AGENT_REQUIRED': {
      const reason = (error.details?.details as { reason?: unknown } | undefined)?.reason
      return refusal('agentRequired', {
        retry: true,
        pick: reason === 'agent-deleted' || reason === 'no-agent' ? reason : 'agent-unavailable'
      })
    }
    case 'ARTIFACT_FORK_AGENT_INVALID':
      return refusal('agentInvalid', { retry: true, pick: 'agent-unavailable' })
    case 'ARTIFACT_FORK_AGENT_FIXED':
      return refusal('changed')
    case 'ARTIFACT_FORK_SOURCE_GONE':
      return refusal('sourceGone')
    case 'ARTIFACT_ORG_LIMIT':
      return refusal('orgLimit')
    case 'ARTIFACT_IDEMPOTENCY_CONFLICT':
      return refusal('conflict', { retry: true, newKey: true })
    case ARTIFACTS_NOT_ENABLED:
      return refusal('notEnabled')
    case 'ARTIFACT_FORK_COPY_FAILED':
      return refusal('copyFailed', { retry: true })
  }
  if (error.status === 404) return refusal('notFound')
  return refusal('failed', { retry: true })
}
