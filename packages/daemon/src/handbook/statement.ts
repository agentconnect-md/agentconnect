// A fact stated in a live turn (organization-handbook.md §6.3): `suggestKnowledge` where the daemon writes to the Handbook.
import { z } from 'zod'
import {
  HANDBOOK_NEW_TOPIC_NAME,
  HANDBOOK_NEW_TOPIC_NAME_MAX,
  HANDBOOK_OBSERVATION_MAX_BYTES,
  HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES,
  type HandbookObserveReason,
  type HandbookObserveResult,
  type HandbookTurn
} from '@agentconnect.md/protocol'
import { optionalString, requiredString } from '../mcp/ops/args.js'
import type { MessageAudience } from '../messages/provenance.js'
import type { WitnessVerdict } from '../messages/witness-verifier.js'

const ONE_LINE = /^[^\u0000-\u001f\u007f\u2028\u2029]+$/
const bytes = (text: string) => Buffer.byteLength(text)

/** `suggestKnowledge` arguments in a session that states to the Handbook: one sentence and its topic. */
export const HANDBOOK_STATEMENT_ARGS = z
  .object({
    text: requiredString('text')
      .transform((text) => text.trim())
      .refine((text) => ONE_LINE.test(text), 'text must be one line')
      .refine(
        (text) => bytes(text) <= HANDBOOK_OBSERVATION_MAX_BYTES,
        `text must be at most ${HANDBOOK_OBSERVATION_MAX_BYTES} bytes`
      ),
    topic: requiredString('topic')
      .transform((topic) => topic.trim())
      .refine(
        (topic) => ONE_LINE.test(topic) && topic.length <= 128,
        'topic must be one line of at most 128 characters'
      ),
    topicDescription: optionalString('topicDescription')
      .transform((description) => description?.trim() || undefined)
      .refine(
        (description) =>
          description === undefined ||
          (ONE_LINE.test(description) && bytes(description) <= HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES),
        `topicDescription must be one line of at most ${HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES} bytes`
      )
  })
  .refine(
    (args) =>
      args.topicDescription === undefined ||
      (HANDBOOK_NEW_TOPIC_NAME.test(args.topic) && args.topic.length <= HANDBOOK_NEW_TOPIC_NAME_MAX),
    {
      message: `a new topic's name is letters and digits joined by single hyphens, at most ${HANDBOOK_NEW_TOPIC_NAME_MAX} characters`
    }
  )
export type HandbookStatementInput = z.output<typeof HANDBOOK_STATEMENT_ARGS>

/** What the agent is told became of its statement. */
export interface HandbookStatementAnswer {
  status: 'in_handbook' | 'waiting' | 'evidence_added'
  message: string
}

const WAITING = 'Recorded, and no session reads it yet.'

export const HANDBOOK_STATEMENT_ANSWERS = {
  effective: {
    status: 'in_handbook',
    message: 'Recorded. It is a Handbook fact now, and every agent of the organization can read it.'
  },
  pending: {
    status: 'waiting',
    message: `${WAITING} It becomes a Handbook fact once a person says the same in a public channel of the organization’s members.`
  },
  daily_limit: {
    status: 'waiting',
    message: `${WAITING} The organization reached its daily limit of new facts, so it is counted again later.`
  },
  needs_person: {
    status: 'waiting',
    message: `${WAITING} A person removed this fact from the Handbook before, so only a person adds it back.`
  },
  topic_full: { status: 'waiting', message: `${WAITING} Its topic page is full until an owner makes room.` },
  recorded: {
    status: 'evidence_added',
    message: 'Recorded as further evidence for a fact the Handbook already holds.'
  }
} as const satisfies Record<string, HandbookStatementAnswer>

const KEEP = "Keep the note in this conversation's memory instead."

/** Why a statement was not recorded: the turns §6.3 refuses, which the daemon refuses with nothing sent, then the Control Plane's reasons. */
export const HANDBOOK_STATEMENT_REFUSALS = {
  check: 'Not recorded: a follow-up check only reads. Mention it in your report instead.',
  nobody: `Not recorded: no person is behind this turn (a schedule that records no one, a hook, a task's report or another agent's message). ${KEEP}`,
  external: `Not recorded: this conversation includes people from outside the organization, so nothing from it reaches the Handbook. ${KEEP}`,
  code_host: `Not recorded: a code host's session is never a place to state a fact for the Handbook. ${KEEP}`,
  unverified: `Not recorded: the message that started this turn could not be verified as a person's in a place the organization confirms. ${KEEP}`,
  unavailable: `Not recorded: the Handbook could not be reached. ${KEEP}`,
  learning_off: `Not recorded: an owner has turned Handbook learning off for this organization. ${KEEP}`,
  topic_description_required:
    'Not recorded: no topic page has that name. Pass an existing topic’s name, or add `topicDescription` to open a new one.',
  topic_not_readable: `Not recorded: this agent does not read that topic, or may not open a new one. ${KEEP}`,
  pool_full: `Not recorded: this agent already has as many statements waiting as the Handbook holds for one agent. ${KEEP}`,
  credential_topic: 'Not recorded: the topic holds what looks like a credential. Name the page by its subject.',
  masked_too_long:
    'Not recorded: with its credential masked the text is too long. Say it again without the credential.',
  refused: `Not recorded: the Handbook did not take it. ${KEEP}`
} as const

/** The statement with secrets masked out of every text that leaves; throws where the mask leaves nothing the Handbook can take. */
export function maskStatement(
  input: HandbookStatementInput,
  mask: (text: string) => string
): { text: string; topic: string; topicDescription?: string } {
  // A topic's name is its page's address, so it is refused rather than changed.
  if (mask(input.topic) !== input.topic) throw new Error(HANDBOOK_STATEMENT_REFUSALS.credential_topic)
  const text = mask(input.text)
  const topicDescription = input.topicDescription === undefined ? undefined : mask(input.topicDescription)
  if (
    bytes(text) > HANDBOOK_OBSERVATION_MAX_BYTES ||
    bytes(topicDescription ?? '') > HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES
  )
    throw new Error(HANDBOOK_STATEMENT_REFUSALS.masked_too_long)
  return { text, topic: input.topic, ...(topicDescription ? { topicDescription } : {}) }
}

const REFUSAL_OF: Partial<Record<HandbookObserveReason, string>> = {
  learning_off: HANDBOOK_STATEMENT_REFUSALS.learning_off,
  turn_outsiders: HANDBOOK_STATEMENT_REFUSALS.external,
  turn_code_host: HANDBOOK_STATEMENT_REFUSALS.code_host,
  turn_no_person: HANDBOOK_STATEMENT_REFUSALS.nobody,
  turn_follow_up: HANDBOOK_STATEMENT_REFUSALS.check,
  unknown_session: HANDBOOK_STATEMENT_REFUSALS.unverified,
  no_witness: HANDBOOK_STATEMENT_REFUSALS.unverified,
  topic_description_required: HANDBOOK_STATEMENT_REFUSALS.topic_description_required,
  topic_not_readable: HANDBOOK_STATEMENT_REFUSALS.topic_not_readable,
  pool_full: HANDBOOK_STATEMENT_REFUSALS.pool_full
}

/** The answer for one result; a refusal throws its sentence, as a refused suggestion always has. */
export function statementAnswer(learning: boolean, result: HandbookObserveResult | undefined): HandbookStatementAnswer {
  if (!learning) throw new Error(HANDBOOK_STATEMENT_REFUSALS.learning_off)
  if (!result || result.outcome === 'refused')
    throw new Error((result?.reason && REFUSAL_OF[result.reason]) ?? HANDBOOK_STATEMENT_REFUSALS.refused)
  if (result.outcome === 'effective') return HANDBOOK_STATEMENT_ANSWERS.effective
  if (result.outcome === 'recorded') return HANDBOOK_STATEMENT_ANSWERS.recorded
  const reason = result.reason
  return reason === 'daily_limit' || reason === 'needs_person' || reason === 'topic_full'
    ? HANDBOOK_STATEMENT_ANSWERS[reason]
    : HANDBOOK_STATEMENT_ANSWERS.pending
}

/** Who started a live turn and where, as the daemon holds it. */
export interface StatementTurn {
  /** A follow-up's check. */
  check: boolean
  /** Whether a turn is live at all. */
  live: boolean
  /** The message that started it: a person typed it, a schedule fired it, or anything else. */
  starter: 'person' | 'schedule' | 'other'
  /** Whether any person stands behind the turn, as its askers say. */
  nobody: boolean
  /** A schedule anchored to no conversation. */
  headless: boolean
  /** Whether the session is a conversation at all: never a code host's or a hook's. */
  conversation: boolean
  /** The place's audience now, as a message's provenance would record it; absent when nothing confirms one. */
  audience?: MessageAudience
}

/** The `turn` a statement is sent with, or the refusal the daemon answers with nothing sent (§6.3). */
export async function statementTurn(
  turn: StatementTurn,
  sessionId: string,
  witness: () => Promise<WitnessVerdict>
): Promise<HandbookTurn | { refusal: string }> {
  if (turn.check) return { refusal: HANDBOOK_STATEMENT_REFUSALS.check }
  if (!turn.live || turn.nobody || turn.starter === 'other') return { refusal: HANDBOOK_STATEMENT_REFUSALS.nobody }
  // A headless schedule is anchored to no conversation, so no place holds it back.
  if (turn.starter === 'schedule' && turn.headless) return { sessionId, starter: 'schedule-person', place: 'none' }
  if (!turn.conversation) return { refusal: HANDBOOK_STATEMENT_REFUSALS.code_host }
  if (turn.audience === 'external') return { refusal: HANDBOOK_STATEMENT_REFUSALS.external }
  if (turn.starter === 'schedule')
    return { sessionId, starter: 'schedule-person', place: turn.audience ?? 'unconfirmed' }
  // The same check a Dream's citation passes: a message the daemon cannot prove counts for nothing.
  const verdict = await witness()
  if (verdict.audience === 'external') return { refusal: HANDBOOK_STATEMENT_REFUSALS.external }
  if (!verdict.supports || !verdict.reference) return { refusal: HANDBOOK_STATEMENT_REFUSALS.unverified }
  return {
    sessionId,
    starter: 'person',
    place: verdict.supports === 'witness' ? 'members' : verdict.audience === 'private' ? 'private' : 'unconfirmed',
    messageRef: verdict.reference
  }
}
