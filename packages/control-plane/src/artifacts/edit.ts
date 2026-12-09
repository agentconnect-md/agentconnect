// The Edit button (artifacts.md §11.7, D29): what the console offers on an artifact; Edit always opens a new web session.

export type ArtifactEditAction = 'edit' | 'fork' | 'none'
/** Why `agentId` is null and the person picks an agent, for Edit and Fork alike; an older revision is always Fork, which the console decides. */
export type ArtifactEditReason = 'agent-deleted' | 'agent-unavailable'

/** What decides the button: the caller's view, their right to update, and whether they may use the producing agent. */
export interface ArtifactEditFacts {
  canView: boolean
  mayChange: boolean
  agent: 'usable' | 'deleted' | 'unavailable'
}

/** Neither button without a view; Edit for the owner and editors, Fork for viewers; a producing agent they cannot use only asks for a pick. */
export function artifactEditAction(facts: ArtifactEditFacts): {
  action: ArtifactEditAction
  reason: ArtifactEditReason | null
} {
  if (!facts.canView) return { action: 'none', reason: null }
  const reason =
    facts.agent === 'deleted' ? 'agent-deleted' : facts.agent === 'unavailable' ? 'agent-unavailable' : null
  return { action: facts.mayChange ? 'edit' : 'fork', reason }
}
