/**
 * The daemon-side ordering fence for CP-owned agent configuration
 * (organization-secrets-and-variables.md §7).
 *
 * `AgentSpec.env` / `AgentSpec.secrets` are FULL resolved maps: applying an older
 * snapshot after a newer one silently reinstates a rotated or deleted value. The
 * CP coalesces its projection work per agent, but that is only a load
 * optimization — slow assembly, several CP publishers, retries, and reconnects
 * can all still deliver snapshots out of order. This module is the correctness
 * boundary: the greatest applied revision plus a digest of that revision's
 * CP-owned spec is tracked by the in-memory registry, and every apply is decided
 * against it:
 *
 *   - a GREATER revision      → apply normally;
 *   - an EQUAL revision, same digest    → idempotent retry, nothing to write;
 *   - an EQUAL revision, different digest → an invariant violation, refused;
 *   - a LOWER revision        → a stale no-op that is never applied.
 *
 * A spec with NO revision (an older CP, or a hand-authored/partial spec) is
 * always applied: the fence is opt-in per snapshot, and the CP gates placement of
 * an organization-bound agent on `agent-config-revision-v1` rather than relying
 * on lenient decoding.
 */
import { createHash } from 'node:crypto'
import type { AgentSpec } from '@agentconnect.md/protocol'

export interface AppliedConfigRevision {
  /** The greatest revision whose spec was applied. */
  revision: bigint
  /** `sha256:<hex>` over that revision's CP-owned spec (see {@link agentSpecDigest}). */
  digest: string
}

/** What the fence decided for one incoming snapshot. */
export type ConfigRevisionDecision =
  /** Apply it: a greater revision, or a spec that carries none. */
  | 'apply'
  /** Same revision, same content — already applied. */
  | 'idempotent'
  /** Lower revision: acknowledge, but never apply. */
  | 'stale'
  /** Same revision, different content — the CP broke its own invariant. */
  | 'conflict'

/**
 * `sha256:<hex>` over the CP-owned spec with `configRevision` REMOVED and object
 * keys sorted, so the digest is a stable function of the replicated content
 * alone. Values (including secret values) are hashed, never stored.
 */
export function agentSpecDigest(spec: AgentSpec): string {
  const { configRevision: _ignored, ...content } = spec
  // An empty hosted-routing list is the absent field, so a CP that starts shipping it does not conflict at an equal revision.
  if (content.hookRoutings?.length === 0) delete content.hookRoutings
  // A cleared repository selector is the absent field too, for the same reason.
  if (content.repositorySelector === null) delete content.repositorySelector
  // A Default coordinator model is the absent field too.
  if (content.coordinatorModel === null) delete content.coordinatorModel
  // A coordinator that is on is the absent field too.
  if (content.coordinatorDisabled === false) delete content.coordinatorDisabled
  // So is a removed coordinator filter.
  if (content.coordinatorFilter === null) delete content.coordinatorFilter
  // So is a cleared assistant mode.
  if (content.assistantMode === null) delete content.assistantMode
  // The onboarding record is write-once and lands with a new revision, so a daemon upgraded past it does not conflict.
  delete content.assistantOnboarding
  // The commit identity changes only with an App switch, which bumps the revision, so a CP that starts shipping it does not conflict.
  delete content.gitCommitIdentity
  // A GitHub credential beside `private` restates it, so a CP that starts shipping `credential` does not conflict either.
  if (content.skills?.some(restatesPrivate)) {
    content.skills = content.skills.map((entry) => {
      if (!restatesPrivate(entry)) return entry
      const { credential: _restated, ...rest } = entry
      return rest
    })
  }
  return 'sha256:' + createHash('sha256').update(canonicalJson(content)).digest('hex')
}

function restatesPrivate(entry: AgentSpec['skills'][number]): boolean {
  const credential = entry.credential as { provider?: unknown } | undefined
  return (
    entry.private === true &&
    typeof credential === 'object' &&
    credential !== null &&
    credential.provider === 'github' &&
    Object.keys(credential).length === 1
  )
}

/** Deterministic JSON: objects emit their keys in sorted order, arrays keep theirs. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/**
 * Parse the wire field. Absent ⇒ undefined (unfenced). The protocol already
 * constrains the shape; a value that somehow fails it is treated as absent
 * rather than throwing, so one malformed roster entry cannot fail a handshake.
 */
export function parseConfigRevision(spec: AgentSpec): bigint | undefined {
  const raw = spec.configRevision
  if (raw === undefined || !/^(0|[1-9][0-9]*)$/.test(raw)) return undefined
  return BigInt(raw)
}

/** Decides one incoming snapshot against the revision already applied. */
export function compareConfigRevision(
  applied: AppliedConfigRevision | undefined,
  incoming: { revision: bigint | undefined; digest: string }
): ConfigRevisionDecision {
  // An unfenced snapshot (older CP / hand-authored spec) always applies.
  if (incoming.revision === undefined) return 'apply'
  if (!applied) return 'apply'
  if (incoming.revision > applied.revision) return 'apply'
  if (incoming.revision < applied.revision) return 'stale'
  return incoming.digest === applied.digest ? 'idempotent' : 'conflict'
}
