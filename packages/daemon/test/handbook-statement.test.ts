// A live turn's statement (organization-handbook.md §6.3): which turns may state a fact, as what, and what the agent is told.
import { describe, expect, it, vi } from 'vitest'
import type { HandbookObserveResult } from '@agentconnect.md/protocol'
import {
  HANDBOOK_STATEMENT_ANSWERS,
  HANDBOOK_STATEMENT_ARGS,
  HANDBOOK_STATEMENT_REFUSALS,
  maskStatement,
  statementAnswer,
  statementTurn,
  type StatementTurn
} from '../src/handbook/statement.js'
import { messageReference } from '../src/messages/provenance.js'
import type { WitnessVerdict } from '../src/messages/witness-verifier.js'

const REF = messageReference({ platform: 'slack', channel: 'C1', messageId: '100.1' })
const SESSION = 'ses-1'
const person: StatementTurn = {
  check: false,
  live: true,
  starter: 'person',
  nobody: false,
  headless: false,
  conversation: true,
  audience: 'members'
}
const verdict = (over: Partial<WitnessVerdict>): WitnessVerdict => ({
  witness: false,
  authorClass: 'person',
  sessionId: SESSION,
  reference: REF,
  ...over
})
const witness = verdict({ witness: true, supports: 'witness', audience: 'members' })
const never = vi.fn(async (): Promise<WitnessVerdict> => {
  throw new Error('no message is checked for this turn')
})

describe('the turn a statement is sent with', () => {
  it.each<[string, Partial<StatementTurn>, WitnessVerdict, unknown]>([
    [
      'a person in a members-only public channel',
      {},
      witness,
      { sessionId: SESSION, starter: 'person', place: 'members', messageRef: REF }
    ],
    [
      'a person in a DM, webchat, a private channel or a group DM',
      { audience: 'private' },
      verdict({ supports: 'private-share', audience: 'private' }),
      { sessionId: SESSION, starter: 'person', place: 'private', messageRef: REF }
    ],
    [
      'a person in a group the organization does not confirm',
      { audience: 'unconfirmed' },
      verdict({ supports: 'private-share', audience: 'unconfirmed' }),
      { sessionId: SESSION, starter: 'person', place: 'unconfirmed', messageRef: REF }
    ],
    [
      'a person whose channel the daemon read as members-only while the stored message says otherwise',
      {},
      verdict({ supports: 'private-share', audience: 'unconfirmed' }),
      { sessionId: SESSION, starter: 'person', place: 'unconfirmed', messageRef: REF }
    ]
  ])('%s', async (_name, over, checked, turn) => {
    expect(await statementTurn({ ...person, ...over }, SESSION, async () => checked)).toEqual(turn)
  })

  it.each<[string, Partial<StatementTurn>, WitnessVerdict | undefined, string]>([
    ['a follow-up check', { check: true }, undefined, HANDBOOK_STATEMENT_REFUSALS.check],
    ['no live turn', { live: false }, undefined, HANDBOOK_STATEMENT_REFUSALS.nobody],
    ['a turn nobody is behind', { nobody: true }, undefined, HANDBOOK_STATEMENT_REFUSALS.nobody],
    [
      'a hook, a task report or another agent’s message',
      { starter: 'other' },
      undefined,
      HANDBOOK_STATEMENT_REFUSALS.nobody
    ],
    [
      'a schedule that records no person',
      { starter: 'schedule', nobody: true },
      undefined,
      HANDBOOK_STATEMENT_REFUSALS.nobody
    ],
    ['a code host’s session', { conversation: false }, undefined, HANDBOOK_STATEMENT_REFUSALS.code_host],
    ['a place with people from outside', { audience: 'external' }, undefined, HANDBOOK_STATEMENT_REFUSALS.external],
    [
      'a schedule anchored to people from outside',
      { starter: 'schedule', audience: 'external' },
      undefined,
      HANDBOOK_STATEMENT_REFUSALS.external
    ],
    [
      'a place the daemon learns is shared outside only at the check',
      {},
      verdict({ refusal: 'audience', audience: 'external' }),
      HANDBOOK_STATEMENT_REFUSALS.external
    ],
    [
      'a message the daemon does not hold',
      {},
      verdict({ refusal: 'unknown-message' }),
      HANDBOOK_STATEMENT_REFUSALS.unverified
    ],
    [
      'a message its platform does not vouch a person wrote',
      {},
      verdict({ refusal: 'author', authorClass: 'unknown' }),
      HANDBOOK_STATEMENT_REFUSALS.unverified
    ],
    [
      'a verdict with no reference to send',
      {},
      { witness: true, supports: 'witness', authorClass: 'person', audience: 'members' },
      HANDBOOK_STATEMENT_REFUSALS.unverified
    ]
  ])('refuses %s with nothing sent', async (_name, over, checked, refusal) => {
    const check = checked ? async () => checked : never
    expect(await statementTurn({ ...person, ...over }, SESSION, check)).toEqual({ refusal })
    if (!checked) expect(never).not.toHaveBeenCalled()
  })

  it('sends a schedule that reads as a person as a lead, with the place it is anchored to and no message', async () => {
    const schedule: StatementTurn = { ...person, starter: 'schedule' }
    expect(await statementTurn(schedule, SESSION, never)).toEqual({
      sessionId: SESSION,
      starter: 'schedule-person',
      place: 'members'
    })
    expect(await statementTurn({ ...schedule, audience: 'private' }, SESSION, never)).toMatchObject({
      place: 'private'
    })
    const unplaced: StatementTurn = { ...schedule }
    delete unplaced.audience
    expect(await statementTurn(unplaced, SESSION, never)).toMatchObject({ place: 'unconfirmed' })
    // A headless schedule is anchored to no conversation, whatever its session's platform is.
    expect(await statementTurn({ ...unplaced, headless: true, conversation: false }, SESSION, never)).toEqual({
      sessionId: SESSION,
      starter: 'schedule-person',
      place: 'none'
    })
    expect(never).not.toHaveBeenCalled()
  })
})

describe('what the agent is told', () => {
  const result = (over: Partial<HandbookObserveResult>): HandbookObserveResult => ({
    key: 's1',
    outcome: 'pending',
    counted: 1,
    ...over
  })

  it('says what became of a statement the Control Plane took', () => {
    expect(statementAnswer(true, result({ outcome: 'effective' }))).toBe(HANDBOOK_STATEMENT_ANSWERS.effective)
    expect(statementAnswer(true, result({ outcome: 'recorded' }))).toBe(HANDBOOK_STATEMENT_ANSWERS.recorded)
    expect(statementAnswer(true, result({ reason: 'needs_evidence' }))).toBe(HANDBOOK_STATEMENT_ANSWERS.pending)
    expect(statementAnswer(true, result({}))).toBe(HANDBOOK_STATEMENT_ANSWERS.pending)
    for (const reason of ['daily_limit', 'needs_person', 'topic_full'] as const)
      expect(statementAnswer(true, result({ reason }))).toBe(HANDBOOK_STATEMENT_ANSWERS[reason])
  })

  it('says why a refused one was refused, and never claims it was recorded', () => {
    const refused = (reason?: HandbookObserveResult['reason']) => () =>
      statementAnswer(true, result({ outcome: 'refused', counted: 0, ...(reason ? { reason } : {}) }))
    expect(refused('turn_outsiders')).toThrow(HANDBOOK_STATEMENT_REFUSALS.external)
    expect(refused('turn_code_host')).toThrow(HANDBOOK_STATEMENT_REFUSALS.code_host)
    expect(refused('turn_no_person')).toThrow(HANDBOOK_STATEMENT_REFUSALS.nobody)
    expect(refused('turn_follow_up')).toThrow(HANDBOOK_STATEMENT_REFUSALS.check)
    expect(refused('no_witness')).toThrow(HANDBOOK_STATEMENT_REFUSALS.unverified)
    expect(refused('unknown_session')).toThrow(HANDBOOK_STATEMENT_REFUSALS.unverified)
    expect(refused('topic_description_required')).toThrow(HANDBOOK_STATEMENT_REFUSALS.topic_description_required)
    expect(refused('topic_not_readable')).toThrow(HANDBOOK_STATEMENT_REFUSALS.topic_not_readable)
    expect(refused('pool_full')).toThrow(HANDBOOK_STATEMENT_REFUSALS.pool_full)
    expect(refused('bad_shape')).toThrow(HANDBOOK_STATEMENT_REFUSALS.refused)
    expect(refused()).toThrow(HANDBOOK_STATEMENT_REFUSALS.refused)
    expect(() => statementAnswer(true, undefined)).toThrow(HANDBOOK_STATEMENT_REFUSALS.refused)
    // Learning off wins over whatever the item says.
    expect(() => statementAnswer(false, result({ outcome: 'effective' }))).toThrow(
      HANDBOOK_STATEMENT_REFUSALS.learning_off
    )
    for (const sentence of Object.values(HANDBOOK_STATEMENT_REFUSALS))
      expect(sentence.startsWith('Not recorded: ')).toBe(true)
  })
})

describe('the arguments', () => {
  const parse = (args: unknown) => HANDBOOK_STATEMENT_ARGS.safeParse(args)

  it('take one sentence and a topic, trimmed', () => {
    expect(parse({ text: '  Releases are cut on Tuesdays  ', topic: ' release-train ' }).data).toEqual({
      text: 'Releases are cut on Tuesdays',
      topic: 'release-train',
      topicDescription: undefined
    })
  })

  it('refuse more than a line, more than the wire takes, and a new topic whose name could not be a page’s', () => {
    expect(parse({ text: 'two\nlines', topic: 't' }).success).toBe(false)
    expect(parse({ text: 'é'.repeat(201), topic: 't' }).success).toBe(false)
    expect(parse({ text: 'é'.repeat(200), topic: 't' }).success).toBe(true)
    expect(parse({ text: 'x', topic: 'x'.repeat(129) }).success).toBe(false)
    expect(parse({ text: 'x' }).success).toBe(false)
    expect(parse({ text: 'x', topic: 'Release Train', topicDescription: 'How releases run' }).success).toBe(false)
    expect(parse({ text: 'x', topic: 'release-train', topicDescription: 'How releases run' }).success).toBe(true)
    expect(parse({ text: 'x', topic: 'release-train', topicDescription: 'y'.repeat(201) }).success).toBe(false)
    // An existing page may have any name; only a new one must fit the rule.
    expect(parse({ text: 'x', topic: 'Release Train' }).success).toBe(true)
  })
})

describe('masking a statement', () => {
  const mask = (text: string) => text.replaceAll('hunter', '[credential:redacted]')

  it('covers the sentence and a new topic’s description, and leaves the rest alone', () => {
    expect(maskStatement({ text: 'key hunter', topic: 't', topicDescription: 'about hunter' }, mask)).toEqual({
      text: 'key [credential:redacted]',
      topic: 't',
      topicDescription: 'about [credential:redacted]'
    })
    expect(maskStatement({ text: 'plain', topic: 't', topicDescription: undefined }, mask)).toEqual({
      text: 'plain',
      topic: 't'
    })
  })

  it('refuses a topic named by a secret, and a text the mask makes longer than the wire takes', () => {
    expect(() => maskStatement({ text: 'x', topic: 'hunter', topicDescription: undefined }, mask)).toThrow(
      HANDBOOK_STATEMENT_REFUSALS.credential_topic
    )
    const long = (bytes: number) => `${'y'.repeat(bytes - 6)}hunter`
    expect(() => maskStatement({ text: long(400), topic: 't', topicDescription: undefined }, mask)).toThrow(
      HANDBOOK_STATEMENT_REFUSALS.masked_too_long
    )
    expect(() => maskStatement({ text: 'x', topic: 't', topicDescription: long(200) }, mask)).toThrow(
      HANDBOOK_STATEMENT_REFUSALS.masked_too_long
    )
  })
})
