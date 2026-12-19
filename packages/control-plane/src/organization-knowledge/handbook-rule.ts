// The Handbook's counting (organization-handbook.md §6.3–§6.5, §8): which turn may submit what, what the Control Plane's own session row lets evidence count for, when evidence makes or retires a fact, and who is served a pool entry.
import { createHash } from 'node:crypto'
import { CODE_HOST_PROVIDERS } from '@agentconnect.md/protocol'
import type { HandbookSessionFacts } from '../persistence/ports.js'

/** Facts one agent's observations may become in any window (§6.4), the limit organization-knowledge.md §16.3 has. */
export const HANDBOOK_DAILY_FACT_LIMIT = 50
export const HANDBOOK_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000
/** An observation that has not taken effect in this many days is deleted, text included (§6.4). */
export const HANDBOOK_OBSERVATION_TTL_DAYS = 30
/** Pieces of evidence, from different conversations, that make an observation a fact or retire one (§6.4). */
export const HANDBOOK_EVIDENCE_NEEDED = 2
/** Pending observations one agent may have at rest; the design names no number. */
export const HANDBOOK_POOL_MAX_PENDING_PER_AGENT = 200

export type EvidenceClass = 'stated' | 'witness' | 'private-share' | 'imported'
export type EvidenceSide = 'for' | 'against'

/** One stored piece of evidence as the rule sees it. */
export interface EvidencePiece {
  class: EvidenceClass
  /** Taken from the Control Plane's own session row; null counts as no conversation at all. */
  conversation: string | null
}

/** Whether a piece is a person's message in a members-only public channel: a witness, or the message a statement was made on. */
export const isWitness = (piece: Pick<EvidencePiece, 'class'>) => piece.class === 'witness' || piece.class === 'stated'

/** §6.4's rule for one target and one side: a person stated it, or two pieces from different conversations, at least one a witness, the second a witness or, in support only, a person's private share. */
export function ruleMet(pieces: readonly EvidencePiece[], side: EvidenceSide): boolean {
  if (pieces.some((piece) => piece.class === 'stated')) return true
  const witnesses = pieces.filter((piece) => piece.class === 'witness' && piece.conversation !== null)
  const seconds =
    side === 'for'
      ? pieces.filter(
          (piece) => (piece.class === 'witness' || piece.class === 'private-share') && piece.conversation !== null
        )
      : witnesses
  // HANDBOOK_EVIDENCE_NEEDED is two: one witness with any second piece from another conversation is the whole rule.
  return witnesses.some((witness) => seconds.some((second) => second.conversation !== witness.conversation))
}

/** Whether evidence against a fact marks it disputed (§6.5): one witness does, a private share or a lead never does. */
export function disputes(pieces: readonly EvidencePiece[]): boolean {
  return pieces.some(isWitness)
}

/** What evidence against a fact does to it (§6.5, §7): a person's line is never retired, only marked. */
export function againstVerdict(
  fact: { status: 'active' | 'disputed' | 'stale' | 'retired'; protectedBy: string | null },
  pieces: readonly EvidencePiece[]
): 'retire' | 'dispute' | 'none' {
  if (fact.status === 'retired' || !disputes(pieces)) return 'none'
  if (!fact.protectedBy && ruleMet(pieces, 'against')) return 'retire'
  return fact.status === 'disputed' ? 'none' : 'dispute'
}

/** The columns of a session row the counting reads. */
export type SessionFacts = HandbookSessionFacts

/** What a session's own row says about evidence from it; only `ok` counts. */
export type SessionStanding = 'ok' | 'unknown' | 'code-host' | 'hook' | 'dream' | 'outsiders'

const CODE_HOSTS: readonly string[] = CODE_HOST_PROVIDERS

/** A session's standing for the agent that cites it (§6.4): the Control Plane must hold it for that agent and organization, and it is no code host's, hook's or Dream's session and has no people from outside. */
export function sessionStanding(session: SessionFacts | undefined, agentId: string, orgId: string): SessionStanding {
  if (!session || session.agentId !== agentId || session.orgId !== orgId) return 'unknown'
  const hook = session.platform === 'hook' || session.hookKind !== null || session.triggeredBy?.startsWith('hook:')
  if (
    (session.externalProvider !== null && CODE_HOSTS.includes(session.externalProvider)) ||
    (session.hookKind !== null && session.hookKind !== 'webhook')
  )
    return 'code-host'
  if (hook) return 'hook'
  if (session.triggeredBy?.startsWith('dream:')) return 'dream'
  // A row bound to a provider audience, settled or not, is read as one with people from outside.
  if (session.visibility === 'external' || session.externalProvider !== null) return 'outsiders'
  return 'ok'
}

/** The conversation a session belongs to, from its own row: the platform's place and thread, or the session alone where it has none. */
export function conversationOf(
  session: Pick<SessionFacts, 'id' | 'platform' | 'tenantScope' | 'channel' | 'thread'>
): string {
  const parts =
    session.channel && session.thread
      ? ['place', session.platform ?? 'slack', session.tenantScope ?? '', session.channel, session.thread]
      : ['session', session.id]
  return `c1:${createHash('sha256').update(parts.join('\u0000')).digest('hex')}`
}

export type TurnStarter = 'person' | 'schedule-person' | 'schedule' | 'hook' | 'task-report' | 'agent' | 'follow-up'
export type TurnPlace = 'members' | 'private' | 'unconfirmed' | 'external' | 'code-host' | 'none'
export type TurnRefusal = 'turn_outsiders' | 'turn_code_host' | 'turn_no_person' | 'turn_follow_up' | 'unknown_session'
/** What a turn's observation is: a statement that takes effect at once, a person's private share, or a lead with no evidence. */
export type TurnVerdict = { submit: 'stated' | 'private-share' | 'lead' } | { refused: TurnRefusal }

/** §6.3's table, read from the daemon's report of the turn and narrowed by the Control Plane's own session row. */
export function turnVerdict(turn: { starter: TurnStarter; place: TurnPlace }, standing: SessionStanding): TurnVerdict {
  if (turn.place === 'external' || standing === 'outsiders') return { refused: 'turn_outsiders' }
  if (turn.place === 'code-host' || standing === 'code-host') return { refused: 'turn_code_host' }
  if (standing === 'unknown') return { refused: 'unknown_session' }
  if (turn.starter === 'follow-up') return { refused: 'turn_follow_up' }
  if (standing === 'hook' || standing === 'dream') return { refused: 'turn_no_person' }
  switch (turn.starter) {
    case 'person':
      return { submit: turn.place === 'members' ? 'stated' : 'private-share' }
    case 'schedule-person':
      return { submit: 'lead' }
    default:
      return { refused: 'turn_no_person' }
  }
}

/** §8's reader rule for one pending observation: the agent's own or one a witness stands behind, on a topic the agent reads or a new one when its scope is `all`. */
export function poolServes(input: {
  own: boolean
  witnesses: number
  /** The topic page of that name: readable, not readable, or none yet. */
  topic: 'readable' | 'unreadable' | 'new'
  scopeAll: boolean
}): boolean {
  if (!input.own && input.witnesses < 1) return false
  return input.topic === 'readable' || (input.topic === 'new' && input.scopeAll)
}

export type OutcomeStatus = 'pending' | 'effective' | 'disputed' | 'retired' | 'expired'

/** An observation's status for its agent (§8): its own while it waits, its fact's once it took effect. */
export function outcomeStatus(
  observation: 'pending' | 'effective' | 'expired' | 'refuted',
  fact: 'active' | 'disputed' | 'stale' | 'retired' | null
): OutcomeStatus {
  if (observation === 'pending' || observation === 'expired') return observation
  // A fact that is gone, with its page, reads as retired.
  if (fact === null || fact === 'retired') return 'retired'
  return fact === 'disputed' ? 'disputed' : 'effective'
}

/** When an observation submitted at `now` expires. */
export function observationExpiry(now: Date): Date {
  return new Date(now.getTime() + HANDBOOK_OBSERVATION_TTL_DAYS * 24 * 60 * 60 * 1000)
}
