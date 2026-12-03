import { createHash } from 'node:crypto'
import { organizationSuggestionCanonical, type OrganizationSuggestionContentBody } from '@agentconnect.md/protocol'
import type { OrganizationSuggestionRecord } from '../persistence/ports.js'

/** Stable token for every review-relevant field in an inspected suggestion.
 * `digest` + `contentBytes` bind the staged body; transport location and
 * timestamps are excluded so an identical candidate survives daemon reconnects. */
export function organizationSuggestionSnapshotToken(
  suggestion: Pick<
    OrganizationSuggestionRecord,
    | 'id'
    | 'orgId'
    | 'sourceAgentId'
    | 'dreamId'
    | 'candidateId'
    | 'kind'
    | 'operation'
    | 'targetArtifactId'
    | 'targetRevision'
    | 'title'
    | 'summary'
    | 'tags'
    | 'digest'
    | 'contentBytes'
    | 'sessionIds'
  >
): string {
  const canonical = JSON.stringify({
    id: suggestion.id,
    orgId: suggestion.orgId,
    sourceAgentId: suggestion.sourceAgentId,
    dreamId: suggestion.dreamId,
    candidateId: suggestion.candidateId,
    kind: suggestion.kind,
    operation: suggestion.operation,
    targetArtifactId: suggestion.targetArtifactId,
    targetRevision: suggestion.targetRevision,
    title: suggestion.title,
    summary: suggestion.summary,
    tags: suggestion.tags,
    digest: suggestion.digest,
    contentBytes: suggestion.contentBytes,
    sessionIds: suggestion.sessionIds
  })
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}

/** Whether a body read from the source daemon is the one the row indexed: identity, digest, size and display metadata (§7.3 step 3). */
export function suggestionContentMatches(
  suggestion: OrganizationSuggestionRecord,
  digest: string,
  body: OrganizationSuggestionContentBody
): boolean {
  if (digest !== suggestion.digest || body.kind !== suggestion.kind) return false
  const canonical = organizationSuggestionCanonical(body)
  if (Buffer.byteLength(canonical) !== suggestion.contentBytes) return false
  if (body.kind === 'knowledge') {
    return (
      (body.summary ?? null) === suggestion.summary &&
      JSON.stringify(body.tags ?? []) === JSON.stringify(suggestion.tags)
    )
  }
  return true
}
