// The Handbook's counting as pure functions (organization-handbook.md §6.3–§6.5, §8).
import { describe, expect, it } from 'vitest'
import {
  againstVerdict,
  conversationOf,
  dreamEvidenceCounts,
  HANDBOOK_DAILY_FACT_LIMIT,
  HANDBOOK_OBSERVATION_TTL_DAYS,
  observationExpiry,
  observations,
  outcomeStatus,
  poolServes,
  ruleMet,
  sessionStanding,
  turnVerdict,
  type EvidencePiece,
  type SessionFacts,
  type TurnPlace,
  type TurnStarter
} from './handbook-rule.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const ORG = 'org-1'
const OTHER = '22222222-2222-4222-8222-222222222222'
const piece =
  (kind: EvidencePiece['class']) =>
  (conversation: string | null, agentId = AGENT): EvidencePiece => ({ class: kind, agentId, conversation })
const witness = piece('witness')
const share = piece('private-share')
const stated = piece('stated')
const observed = piece('observed')
const lead = piece('lead')

function session(over: Partial<SessionFacts> = {}): SessionFacts {
  return {
    id: 'session-1',
    agentId: AGENT,
    orgId: ORG,
    platform: 'slack',
    tenantScope: 'T1',
    channel: 'C1',
    thread: '1700000000.000100',
    hookKind: null,
    triggeredBy: 'U1',
    externalProvider: null,
    ...over
  }
}

describe('the rule that makes an observation a fact (§6.4)', () => {
  it('is met at once when a person stated it', () => {
    expect(ruleMet([stated('a')])).toBe(true)
  })

  it('needs two independent observations: two conversations, or two agents', () => {
    expect(ruleMet([])).toBe(false)
    expect(ruleMet([observed('a')])).toBe(false)
    expect(ruleMet([observed('a'), observed('b')])).toBe(true)
    expect(ruleMet([observed('a'), observed('a', OTHER)])).toBe(true)
    // One agent in one conversation is one observation, whatever it cited.
    expect(ruleMet([witness('a'), observed('a')])).toBe(false)
    expect(observations([witness('a'), observed('a'), observed('a', OTHER), share('b')])).toBe(3)
  })

  it('counts a private share and a lead as one observation each, whatever the kind', () => {
    expect(ruleMet([share('a'), share('b')])).toBe(true)
    expect(ruleMet([lead('a'), observed('b', OTHER)])).toBe(true)
    expect(ruleMet([share('a')])).toBe(false)
  })

  it('counts nothing for evidence with no conversation, or of a class nothing writes', () => {
    expect(ruleMet([observed(null), observed('b')])).toBe(false)
    expect(ruleMet([{ class: 'imported', agentId: AGENT, conversation: 'a' }, observed('b')])).toBe(false)
  })
})

describe('evidence against a fact (§6.5)', () => {
  const active = { status: 'active' as const, protectedBy: null }
  it('retires a line two independent observations reject', () => {
    expect(againstVerdict(active, [observed('a'), observed('b')])).toBe('retire')
    expect(againstVerdict(active, [share('a'), lead('b', OTHER)])).toBe('retire')
  })

  it('marks it disputed on one observation, but never on a private share or a lead alone', () => {
    expect(againstVerdict(active, [observed('a')])).toBe('dispute')
    expect(againstVerdict(active, [witness('a')])).toBe('dispute')
    expect(againstVerdict(active, [share('a')])).toBe('none')
    expect(againstVerdict(active, [lead('a')])).toBe('none')
    expect(againstVerdict({ status: 'disputed', protectedBy: null }, [observed('a')])).toBe('none')
  })

  it("only marks a person's line, and leaves a retired one alone", () => {
    expect(againstVerdict({ status: 'active', protectedBy: 'user:u1' }, [observed('a'), observed('b')])).toBe('dispute')
    expect(againstVerdict({ status: 'retired', protectedBy: null }, [observed('a'), observed('b')])).toBe('none')
  })
})

describe("a Dream's evidence by the session it cites (§6.4)", () => {
  it("counts a mined code host's or hook's session as observed, and a message only in a conversation", () => {
    expect(dreamEvidenceCounts('ok', 'observed')).toBe(true)
    expect(dreamEvidenceCounts('ok', 'witness')).toBe(true)
    expect(dreamEvidenceCounts('code-host', 'observed')).toBe(true)
    expect(dreamEvidenceCounts('hook', 'observed')).toBe(true)
    expect(dreamEvidenceCounts('code-host', 'witness')).toBe(false)
    expect(dreamEvidenceCounts('dream', 'observed')).toBe(false)
    expect(dreamEvidenceCounts('unknown', 'observed')).toBe(false)
  })
})

describe('what evidence against a fact does (§6.5, §7)', () => {
  const fact = (
    over: Partial<{ status: 'active' | 'disputed' | 'stale' | 'retired'; protectedBy: string | null }> = {}
  ) => ({
    status: 'active' as const,
    protectedBy: null,
    ...over
  })

  it('marks it disputed on one witness and retires it when the rule is met', () => {
    expect(againstVerdict(fact(), [witness('a')])).toBe('dispute')
    expect(againstVerdict(fact({ status: 'disputed' }), [witness('a')])).toBe('none')
    expect(againstVerdict(fact({ status: 'disputed' }), [witness('a'), witness('b')])).toBe('retire')
    expect(againstVerdict(fact(), [stated('a')])).toBe('retire')
    expect(againstVerdict(fact({ status: 'stale' }), [witness('a')])).toBe('dispute')
  })

  it("never retires a person's line, whatever the evidence, and still marks it", () => {
    const theirs = fact({ protectedBy: 'user-1' })
    expect(againstVerdict(theirs, [witness('a'), witness('b'), witness('c')])).toBe('dispute')
    expect(againstVerdict(theirs, [stated('a')])).toBe('dispute')
    expect(againstVerdict({ ...theirs, status: 'disputed' }, [witness('a'), witness('b')])).toBe('none')
  })

  it('does nothing to a retired fact, or on a private share alone', () => {
    expect(againstVerdict(fact({ status: 'retired' }), [witness('a'), witness('b')])).toBe('none')
    expect(againstVerdict(fact(), [share('a')])).toBe('none')
  })
})

describe("a session's standing from the Control Plane's own row (§6.4)", () => {
  it('counts a conversation the agent had in its own organization', () => {
    expect(sessionStanding(session(), AGENT, ORG)).toBe('ok')
    expect(sessionStanding(session({ platform: 'webchat' }), AGENT, ORG)).toBe('ok')
    // A schedule's run delivered into a conversation can hold a person's later messages.
    expect(sessionStanding(session({ triggeredBy: 'cron:1' }), AGENT, ORG)).toBe('ok')
  })

  it('counts nothing for a session it cannot find for that agent and organization', () => {
    expect(sessionStanding(undefined, AGENT, ORG)).toBe('unknown')
    expect(sessionStanding(session({ agentId: '22222222-2222-4222-8222-222222222222' }), AGENT, ORG)).toBe('unknown')
    expect(sessionStanding(session({ orgId: 'org-2' }), AGENT, ORG)).toBe('unknown')
  })

  it("counts nothing for a code host's or a hook's session, or a Dream's own", () => {
    expect(sessionStanding(session({ platform: 'hook', hookKind: 'webhook' }), AGENT, ORG)).toBe('hook')
    expect(sessionStanding(session({ platform: 'hook', hookKind: null }), AGENT, ORG)).toBe('hook')
    expect(sessionStanding(session({ triggeredBy: 'hook:abc' }), AGENT, ORG)).toBe('hook')
    expect(sessionStanding(session({ platform: 'hook', hookKind: 'github' }), AGENT, ORG)).toBe('code-host')
    expect(sessionStanding(session({ platform: 'hook', hookKind: 'azure_devops' }), AGENT, ORG)).toBe('code-host')
    expect(sessionStanding(session({ externalProvider: 'gitlab' }), AGENT, ORG)).toBe('code-host')
    for (const triggeredBy of ['manual', 'schedule', 'auto'])
      expect(sessionStanding(session({ platform: 'dream', triggeredBy }), AGENT, ORG)).toBe('dream')
  })

  it('counts a chat platform\u2019s channel, which every real one is bound to whoever is in it', () => {
    for (const externalProvider of ['slack', 'feishu', 'discord'])
      expect(sessionStanding(session({ externalProvider }), AGENT, ORG)).toBe('ok')
  })

  it('takes the conversation from the row: two sessions of one thread are one, two threads are two', () => {
    const one = conversationOf(session())
    expect(conversationOf(session({ id: 'session-2' }))).toBe(one)
    expect(conversationOf(session({ thread: '1700000000.000200' }))).not.toBe(one)
    expect(conversationOf(session({ channel: 'C2' }))).not.toBe(one)
    expect(conversationOf(session({ tenantScope: 'T2' }))).not.toBe(one)
    // A row with no place is a conversation of its own.
    const bare = conversationOf(session({ channel: null, thread: null }))
    expect(bare).not.toBe(conversationOf(session({ id: 'session-2', channel: null, thread: null })))
    expect(one).toMatch(/^c1:[0-9a-f]{64}$/)
  })
})

describe("§6.3's turn table", () => {
  const verdict = (starter: TurnStarter, place: TurnPlace, standing = sessionStanding(session(), AGENT, ORG)) =>
    turnVerdict({ starter, place }, standing)

  it("row 1: a person's turn in a members-only public channel states the fact at once", () => {
    expect(verdict('person', 'members')).toEqual({ submit: 'stated' })
  })

  it("row 2: a person's turn in a private or unconfirmed place enters the pool as a private share", () => {
    for (const place of ['private', 'unconfirmed', 'none'] as const)
      expect(verdict('person', place)).toEqual({ submit: 'private-share' })
  })

  it('row 3: a scheduled run that reads as a person leaves a lead', () => {
    for (const place of ['members', 'private', 'unconfirmed', 'none'] as const)
      expect(verdict('schedule-person', place)).toEqual({ submit: 'lead' })
  })

  it('row 4: a conversation with people from outside never submits, whoever started the turn', () => {
    for (const starter of ['person', 'schedule-person', 'schedule', 'hook', 'agent', 'follow-up'] as const)
      expect(verdict(starter, 'external')).toEqual({ refused: 'turn_outsiders' })
  })

  it("row 5: a code host's session never submits, whoever's comment started it", () => {
    expect(verdict('person', 'code-host')).toEqual({ refused: 'turn_code_host' })
    expect(verdict('person', 'members', 'code-host')).toEqual({ refused: 'turn_code_host' })
  })

  it('row 6: a run with no person behind it never submits', () => {
    for (const starter of ['schedule', 'hook', 'task-report', 'agent'] as const)
      expect(verdict(starter, 'members')).toEqual({ refused: 'turn_no_person' })
    // The Control Plane's own row can say so when the daemon does not.
    expect(verdict('person', 'members', 'hook')).toEqual({ refused: 'turn_no_person' })
    expect(verdict('person', 'private', 'dream')).toEqual({ refused: 'turn_no_person' })
  })

  it("row 7: a follow-up's check never submits", () => {
    expect(verdict('follow-up', 'members')).toEqual({ refused: 'turn_follow_up' })
  })

  it('refuses a turn whose session the Control Plane does not hold for the agent', () => {
    expect(verdict('person', 'members', 'unknown')).toEqual({ refused: 'unknown_session' })
    expect(verdict('schedule-person', 'none', 'unknown')).toEqual({ refused: 'unknown_session' })
  })
})

describe("the pool's reader rule (§8)", () => {
  it("serves an agent its own entries, and another's only when an observation other than a share or a lead stands behind it", () => {
    expect(poolServes({ own: true, shared: 0, topic: 'readable', scopeAll: true })).toBe(true)
    expect(poolServes({ own: false, shared: 1, topic: 'readable', scopeAll: true })).toBe(true)
    // Another agent's private share or lead is served to nobody but that agent.
    expect(poolServes({ own: false, shared: 0, topic: 'readable', scopeAll: true })).toBe(false)
  })

  it('serves a topic the agent reads, or a new one when its scope is all', () => {
    expect(poolServes({ own: false, shared: 2, topic: 'unreadable', scopeAll: true })).toBe(false)
    expect(poolServes({ own: true, shared: 0, topic: 'unreadable', scopeAll: true })).toBe(false)
    expect(poolServes({ own: false, shared: 1, topic: 'new', scopeAll: true })).toBe(true)
    expect(poolServes({ own: false, shared: 1, topic: 'new', scopeAll: false })).toBe(false)
    expect(poolServes({ own: true, shared: 0, topic: 'new', scopeAll: false })).toBe(false)
    expect(poolServes({ own: false, shared: 1, topic: 'readable', scopeAll: false })).toBe(true)
  })
})

describe('an outcome is a status and nothing else (§8)', () => {
  it('follows the observation while it waits and its fact once it took effect', () => {
    expect(outcomeStatus('pending', null)).toBe('pending')
    expect(outcomeStatus('expired', null)).toBe('expired')
    expect(outcomeStatus('effective', 'active')).toBe('effective')
    expect(outcomeStatus('effective', 'stale')).toBe('effective')
    expect(outcomeStatus('effective', 'disputed')).toBe('disputed')
    expect(outcomeStatus('effective', 'retired')).toBe('retired')
    expect(outcomeStatus('refuted', 'retired')).toBe('retired')
    // A fact a person brought back reads as effective again; one that is gone with its page as retired.
    expect(outcomeStatus('refuted', 'active')).toBe('effective')
    expect(outcomeStatus('effective', null)).toBe('retired')
  })
})

describe('the limits (§6.4)', () => {
  it('are the named constants', () => {
    expect(HANDBOOK_DAILY_FACT_LIMIT).toBe(50)
    expect(HANDBOOK_OBSERVATION_TTL_DAYS).toBe(30)
    expect(observationExpiry(new Date('2026-12-01T00:00:00Z')).toISOString()).toBe('2026-12-31T00:00:00.000Z')
  })
})
