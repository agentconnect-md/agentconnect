import { describe, expect, it } from 'vitest'
import { AnyFrame } from '../frame.js'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_NEW_TOPIC_NAME,
  HANDBOOK_OBSERVATION_MAX_BYTES,
  HANDBOOK_OBSERVE_MAX_ITEMS,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HandbookObserveOk,
  HandbookObserveReq,
  HandbookOutcomesOk,
  HandbookOutcomesReq,
  HandbookPoolOk,
  HandbookPoolReq
} from './handbook.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const FACT = '33333333-3333-4333-8333-333333333333'
const OBSERVATION = '55555555-5555-4555-8555-555555555555'
const REF = 'mr1_AAAAAAAAAAAAAAAAAAAAAA'
const OTHER_REF = 'mr1_BBBBBBBBBBBBBBBBBBBBBB'
const witness = { sessionId: 'session-1', messageRef: REF, class: 'witness' }
const observe = {
  kind: 'observe',
  key: 'a',
  text: 'Production releases are cut on Tuesdays',
  topic: 'releases',
  source: '#release-train',
  evidence: [witness]
}
const dream = (items: object[]) => ({ agentId: AGENT, items })
const turn = { sessionId: 'session-1', starter: 'person', place: 'members', messageRef: REF }

describe('the Handbook write frames', () => {
  it('are advertised under their own feature, apart from the reads', () => {
    expect(HANDBOOK_WRITE_FEATURE).toBe('handbook-write-v1')
    expect(HANDBOOK_WRITE_FEATURE).not.toBe(HANDBOOK_FEATURE)
  })

  it('let a Dream cite a session it observed with no message, under a feature of its own', () => {
    expect(HANDBOOK_SESSION_EVIDENCE_FEATURE).not.toBe(HANDBOOK_WRITE_FEATURE)
    const session = { sessionId: 'session-1', class: 'observed' }
    expect(HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [session] }])).success).toBe(true)
    // An observed session names no message, and a witness or a share always names one.
    expect(
      HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [{ ...session, messageRef: REF }] }])).success
    ).toBe(false)
    const { messageRef: _dropped, ...unnamed } = witness
    expect(HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [unnamed] }])).success).toBe(false)
  })

  it('take one sentence: a single line, no control character, inside the byte limit', () => {
    expect(HandbookObserveReq.safeParse(dream([observe])).success).toBe(true)
    const withText = (text: string) => HandbookObserveReq.safeParse(dream([{ ...observe, text }])).success
    expect(withText('a\nb')).toBe(false)
    expect(withText('#!/bin/sh\u0000')).toBe(false)
    expect(withText(' padded ')).toBe(false)
    expect(withText('')).toBe(false)
    expect(withText('x'.repeat(HANDBOOK_OBSERVATION_MAX_BYTES))).toBe(true)
    expect(withText('x'.repeat(HANDBOOK_OBSERVATION_MAX_BYTES + 1))).toBe(false)
    // The limit is bytes, so text without word boundaries is not given three times the room.
    expect(withText('发'.repeat(134))).toBe(false)
    expect(withText('发'.repeat(133))).toBe(true)
  })

  it('take a source the fact line can carry', () => {
    const withSource = (source: string) => HandbookObserveReq.safeParse(dream([{ ...observe, source }])).success
    expect(withSource('"Release process"')).toBe(true)
    expect(withSource('example-org/example-service runbook')).toBe(true)
    expect(withSource('a (b)')).toBe(false)
    expect(withSource('say "hi"')).toBe(false)
  })

  it("want a Dream's observe to cite a message, and its batch to name each item once", () => {
    expect(HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [] }])).success).toBe(false)
    expect(HandbookObserveReq.safeParse(dream([observe, { ...observe }])).success).toBe(false)
    expect(HandbookObserveReq.safeParse(dream([])).success).toBe(false)
    const many = Array.from({ length: HANDBOOK_OBSERVE_MAX_ITEMS + 1 }, (_, i) => ({ ...observe, key: `k${i}` }))
    expect(HandbookObserveReq.safeParse(dream(many)).success).toBe(false)
    expect(
      HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [{ ...witness, class: 'stated' }] }])).success
    ).toBe(false)
    expect(
      HandbookObserveReq.safeParse(dream([{ ...observe, evidence: [{ ...witness, messageRef: 'has space' }] }])).success
    ).toBe(false)
  })

  it('let a confirm name one target and a contradict carry its correction', () => {
    const confirm = { kind: 'confirm', key: 'c', evidence: [witness] }
    expect(HandbookObserveReq.safeParse(dream([{ ...confirm, observationId: OBSERVATION }])).success).toBe(true)
    expect(HandbookObserveReq.safeParse(dream([{ ...confirm, factId: FACT }])).success).toBe(true)
    expect(HandbookObserveReq.safeParse(dream([confirm])).success).toBe(false)
    expect(
      HandbookObserveReq.safeParse(dream([{ ...confirm, factId: FACT, observationId: OBSERVATION }])).success
    ).toBe(false)
    expect(HandbookObserveReq.safeParse(dream([{ ...confirm, factId: FACT, evidence: [] }])).success).toBe(false)
    const contradict = { kind: 'contradict', key: 'd', factId: FACT, evidence: [witness] }
    expect(HandbookObserveReq.safeParse(dream([contradict])).success).toBe(true)
    expect(
      HandbookObserveReq.safeParse(
        dream([{ ...contradict, correction: { text: 'Releases are cut on Wednesdays', source: '#release-train' } }])
      ).success
    ).toBe(true)
    expect(HandbookObserveReq.safeParse(dream([{ ...contradict, correction: { text: 'x' } }])).success).toBe(false)
  })

  it('take a turn as the daemon knows it, with the message that started it and nothing an item cites', () => {
    const stated = { ...observe, evidence: [] }
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, turn, items: [stated] }).success).toBe(true)
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, turn, items: [observe] }).success).toBe(false)
    expect(
      HandbookObserveReq.safeParse({
        agentId: AGENT,
        turn,
        items: [{ kind: 'confirm', key: 'c', factId: FACT, evidence: [witness] }]
      }).success
    ).toBe(false)
    const { messageRef: _unused, ...noMessage } = turn
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, turn: noMessage, items: [stated] }).success).toBe(false)
    expect(
      HandbookObserveReq.safeParse({
        agentId: AGENT,
        turn: { sessionId: 'session-1', starter: 'schedule-person', place: 'none' },
        items: [stated]
      }).success
    ).toBe(true)
    expect(
      HandbookObserveReq.safeParse({ agentId: AGENT, turn: { ...turn, place: 'everyone' }, items: [stated] }).success
    ).toBe(false)
    // A model never supplies an organization, and no field widens the turn.
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, orgId: 'o', turn, items: [stated] }).success).toBe(false)
  })

  it('name a new topic with letters and digits joined by single hyphens', () => {
    for (const name of ['releases', 'on-call', '发布流程', 'q4-2026'])
      expect(HANDBOOK_NEW_TOPIC_NAME.test(name)).toBe(true)
    for (const name of ['on call', '-x', 'x-', 'a--b', 'a/b', ''])
      expect(HANDBOOK_NEW_TOPIC_NAME.test(name)).toBe(false)
  })

  it('answer each item, and say when learning is off', () => {
    const ok = {
      learning: true,
      items: [
        { key: 'a', outcome: 'effective', observationId: OBSERVATION, factId: FACT, counted: 1 },
        { key: 'b', outcome: 'pending', reason: 'needs_evidence', observationId: OBSERVATION, counted: 1 },
        { key: 'c', outcome: 'recorded', target: { factId: FACT, status: 'disputed' }, counted: 1 },
        { key: 'd', outcome: 'refused', reason: 'no_witness', counted: 0 }
      ]
    }
    expect(HandbookObserveOk.parse(ok)).toEqual(ok)
    expect(
      HandbookObserveOk.parse({
        learning: false,
        items: [{ key: 'a', outcome: 'refused', reason: 'learning_off', counted: 0 }]
      }).learning
    ).toBe(false)
    expect(HandbookObserveOk.safeParse({ items: [] }).success).toBe(false)
    expect(
      HandbookObserveOk.safeParse({ learning: true, items: [{ key: 'a', outcome: 'refused', text: 'x', counted: 0 }] })
        .success
    ).toBe(false)
  })

  it('bound the pool read and serve entries with what an agent needs to compare', () => {
    expect(HandbookPoolReq.parse({ agentId: AGENT })).toEqual({ agentId: AGENT, limit: 50 })
    expect(HandbookPoolReq.safeParse({ agentId: AGENT, topics: [] }).success).toBe(false)
    expect(HandbookPoolReq.safeParse({ agentId: AGENT, limit: 101 }).success).toBe(false)
    expect(HandbookPoolReq.safeParse({ agentId: AGENT, entryIds: [FACT] }).success).toBe(false)
    const item = {
      id: OBSERVATION,
      text: 'Production releases are cut on Tuesdays',
      topic: 'releases',
      topicDescription: null,
      newTopic: false,
      source: '#release-train',
      date: '2026-12-10',
      origin: 'dream',
      own: false,
      replaces: null,
      witnesses: 1,
      createdAt: '2026-12-10T08:00:00.000Z',
      expiresAt: '2027-01-09T08:00:00.000Z'
    }
    expect(HandbookPoolOk.parse({ learning: true, observations: [item] }).observations).toHaveLength(1)
    expect(HandbookPoolOk.safeParse({ learning: true, observations: [{ ...item, sessionId: 's' }] }).success).toBe(
      false
    )
  })

  it('carry outcomes as statuses only, never a sentence', () => {
    expect(HandbookOutcomesReq.parse({ agentId: AGENT })).toEqual({ agentId: AGENT, limit: 100 })
    expect(HandbookOutcomesReq.safeParse({ agentId: AGENT, cursor: '' }).success).toBe(false)
    const outcome = { observationId: OBSERVATION, factId: FACT, topic: 'releases', status: 'disputed' }
    expect(HandbookOutcomesOk.parse({ items: [outcome], cursor: '12.x', more: false }).items).toEqual([outcome])
    expect(HandbookOutcomesOk.parse({ items: [], cursor: null, more: false }).cursor).toBeNull()
    expect(
      HandbookOutcomesOk.safeParse({
        items: [{ ...outcome, text: 'Releases are cut on Wednesdays' }],
        cursor: null,
        more: false
      }).success
    ).toBe(false)
    expect(
      HandbookOutcomesOk.safeParse({ items: [{ ...outcome, status: 'refuted' }], cursor: null, more: false }).success
    ).toBe(false)
  })

  it('are frames of the connection, request and reply', () => {
    const envelope = { v: 1, id: '44444444-4444-4444-8444-444444444444', ts: '2026-12-10T08:00:00.000Z' }
    const frames = [
      {
        type: 'handbook/observe',
        payload: dream([observe, { ...observe, key: 'b', evidence: [{ ...witness, messageRef: OTHER_REF }] }])
      },
      { type: 'handbook/observe/ok', payload: { learning: true, items: [] } },
      { type: 'handbook/pool', payload: { agentId: AGENT, topics: ['releases'], query: 'tuesday', limit: 10 } },
      { type: 'handbook/pool/ok', payload: { learning: false, observations: [] } },
      { type: 'handbook/outcomes', payload: { agentId: AGENT, cursor: '12.x', limit: 10 } },
      { type: 'handbook/outcomes/ok', payload: { items: [], cursor: null, more: false } }
    ]
    for (const frame of frames) {
      const parsed = AnyFrame.safeParse({ ...envelope, ...frame })
      expect(parsed.success, frame.type).toBe(true)
    }
  })
})
