// A meeting's approval requests over the REST surface (google-meeting-service.md §8.5, §9.3): whoever can open the notes, passed to the daemon and kept nowhere.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MEETING_SESSION_FEATURE,
  type ChatActions,
  type MeetingApproval,
  type MeetingApprovalDecision,
  type MeetingApprovalDecisionResult,
  type MeetingApprovalsRequest,
  type MeetingApprovalsResult
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { makeUser } from '../fixtures/artifacts.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import type { HttpDeps } from '../../src/http/deps.js'
import { NoConnection, type ControlSender } from '../../src/orchestrator/outbound.js'
import type { DaemonLiveness } from '../../src/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const AT = { createdAt: '2026-12-24T09:10:40.000Z', expiresAt: '2026-12-24T09:20:40.000Z' }

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()))
})

/** The daemon's side, recording what the Control Plane asks of it. */
class DaemonSpy {
  asked: MeetingApprovalsRequest[] = []
  decisions: MeetingApprovalDecision[] = []
  answer: MeetingApprovalsResult = { ok: true, approvals: [] }
  decided: MeetingApprovalDecisionResult = { ok: true, state: 'approved' }
  failure: Error | null = null

  async meetingApprovals(_daemonId: string, orgId: string, req: MeetingApprovalsRequest) {
    expect(orgId).toBe(DEFAULT_ORG_ID)
    this.asked.push(req)
    if (this.failure) throw this.failure
    return this.answer
  }

  async meetingApprovalDecision(_daemonId: string, orgId: string, req: MeetingApprovalDecision) {
    expect(orgId).toBe(DEFAULT_ORG_ID)
    this.decisions.push(req)
    if (this.failure) throw this.failure
    return this.decided
  }
}

/** A meeting whose notes `readers` can open, sent by `requester`, with an agent others cannot see. */
async function world(chatActions: ChatActions = 'approve', features = [MEETING_SESSION_FEATURE]) {
  const user = (name: string, role: 'collaborator' | 'viewer') => makeUser(`${name}-${randomUUID()}`, role)
  const [requester, member, editor, stranger] = await Promise.all([
    user('requester', 'viewer'),
    user('member', 'viewer'),
    user('editor', 'collaborator'),
    user('stranger', 'collaborator')
  ])
  const daemonId = await seedDaemon(prisma, randomUUID(), {
    capabilities: { platforms: [], runtimes: ['claude'], acp: true, features }
  })
  const agentId = await seedAgent(prisma, randomUUID(), {
    daemonId,
    runtimeOverrides: { chatActions },
    visibility: 'restricted',
    createdByUserId: editor,
    sharedWith: [editor, requester]
  })
  const meetingId = randomUUID()
  const daemon = new DaemonSpy()
  const live: DaemonLiveness = {
    get: (id) => (id === daemonId ? { state: 'READY', reachable: true, sessionEpoch: 1 } : undefined)
  }
  const readers = [requester, member, editor]
  const artifacts = {
    meetingNotesPresent: async () => [],
    meetingNotesAgent: async (_org: string, who: { userId: string }, meeting: string) =>
      meeting === meetingId && readers.includes(who.userId) ? { agentId, memberUserIds: [requester] } : null
  } as unknown as HttpDeps['artifacts']
  const clock = { now: 1_800_000_000_000 }
  const as = (userId: string, enabled = true) => {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, live, daemon as unknown as ControlSender, {
      ...(enabled ? { meetingRecording: async () => null } : {}),
      artifacts,
      clock: { now: () => clock.now, setTimeout: () => 0 as never, clearTimeout: () => undefined }
    })
    opened.push(app)
    const url = `${ORG}/meetings/${meetingId}/approvals`
    return {
      list: () => app.app.inject({ method: 'GET', url }),
      decide: (id: string, payload: object) => app.app.inject({ method: 'POST', url: `${url}/${id}`, payload })
    }
  }
  return { as, daemon, clock, agentId, meetingId, requester, member, editor, stranger }
}

const answer = (over: Partial<MeetingApproval> = {}) =>
  ({
    id: randomUUID(),
    kind: 'answer',
    state: 'pending',
    ...AT,
    askedBy: ['Dana'],
    question: 'Is it merged?',
    answer: 'Yes.',
    ...over
  }) as MeetingApproval
const runtime = () => ({ ...answer(), kind: 'runtime', answer: undefined, runtime: { command: 'pnpm test' } }) as never

describe('GET /meetings/:meetingId/approvals', () => {
  it('passes the daemon’s requests on, with the decider’s name and who may answer each', async () => {
    const w = await world()
    await prisma.user.update({ where: { id: w.editor }, data: { displayName: 'Grace' } })
    const tool = {
      ...answer({ state: 'declined', decidedByUserId: w.editor, decidedAt: AT.createdAt }),
      kind: 'tool',
      answer: undefined,
      tool: { name: 'create_issue', server: 'tracker', args: { title: 'Login', nested: { a: [1, null] } } }
    } as never
    w.daemon.answer = { ok: true, approvals: [tool, answer(), runtime()] }
    const res = await w.as(w.member).list()
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const { approvals } = res.json() as { approvals: Record<string, unknown>[] }
    expect(approvals.map((a) => [a.kind, a.mayDecide, a.decidedBy])).toEqual([
      ['tool', true, 'Grace'],
      ['answer', true, undefined],
      ['runtime', false, undefined]
    ])
    expect(approvals[0]!.tool).toEqual({
      name: 'create_issue',
      server: 'tracker',
      args: { title: 'Login', nested: { a: [1, null] } }
    })
    expect(res.body).not.toContain(w.editor)
    expect(w.daemon.asked).toEqual([{ agentId: w.agentId, meetingId: w.meetingId }])
  })

  it('lets a runtime request be answered as in every conversation of the agent (§8.5)', async () => {
    for (const [chatActions, requesterMay] of [
      ['approve', true],
      ['talk', false]
    ] as const) {
      const w = await world(chatActions)
      w.daemon.answer = { ok: true, approvals: [runtime()] }
      const may = async (userId: string) => (await w.as(userId).list()).json().approvals[0].mayDecide
      expect([await may(w.editor), await may(w.requester), await may(w.member)]).toEqual([true, requesterMay, false])
    }
  })

  it('shares one answer of the daemon for 2 seconds, and asks again after a decision', async () => {
    const w = await world()
    const page = w.as(w.member)
    await Promise.all([page.list(), page.list()])
    w.clock.now += 1_999
    await page.list()
    expect(w.daemon.asked).toHaveLength(1)
    w.clock.now += 1
    await page.list()
    expect(w.daemon.asked).toHaveLength(2)
    await page.decide(randomUUID(), { decision: 'approve' })
    await page.list()
    expect(w.daemon.asked).toHaveLength(3)
  })

  it('is absent for whoever cannot open the notes and without a meeting service, and unavailable without a current daemon', async () => {
    const w = await world()
    expect((await w.as(w.stranger).list()).statusCode).toBe(404)
    expect((await w.as(w.member, false).list()).json()).toMatchObject({ statusCode: 404, code: 'MEETINGS_NOT_ENABLED' })
    expect(w.daemon.asked).toEqual([])
    w.daemon.answer = { ok: false, code: 'not_found', message: 'no such meeting' }
    expect((await w.as(w.member).list()).statusCode).toBe(404)
    w.daemon.failure = new NoConnection('d')
    expect((await w.as(w.member).list()).statusCode).toBe(503)
    const old = await world('approve', [])
    expect((await old.as(old.member).list()).statusCode).toBe(503)
    expect(old.daemon.asked).toEqual([])
  })
})

describe('POST /meetings/:meetingId/approvals/:approvalId', () => {
  it('stamps who decided and whether the agent’s own rule admits them, never what the client says', async () => {
    const w = await world()
    await prisma.user.update({ where: { id: w.member }, data: { displayName: 'Ada' } })
    const id = randomUUID()
    const res = await w.as(w.member).decide(id, { decision: 'approve' })
    expect([res.statusCode, res.json()]).toEqual([200, { state: 'approved' }])
    await w.as(w.requester).decide(id, { decision: 'decline', optionId: 'reject' })
    expect(w.daemon.decisions).toMatchObject([
      {
        agentId: w.agentId,
        meetingId: w.meetingId,
        approvalId: id,
        userId: w.member,
        userName: 'Ada',
        agentRule: false
      },
      { decision: 'decline', optionId: 'reject', userId: w.requester, agentRule: true }
    ])
    expect((await w.as(w.member).decide(id, { decision: 'approve', agentRule: true })).statusCode).toBe(400)
    expect((await w.as(w.stranger).decide(id, { decision: 'approve' })).statusCode).toBe(404)
    expect(w.daemon.decisions).toHaveLength(2)
  })

  it('answers what the daemon refused, with the state of a settled request', async () => {
    const w = await world()
    const page = w.as(w.member)
    const refusal = async (decided: MeetingApprovalDecisionResult) => {
      w.daemon.decided = decided
      const { statusCode, code, state } = (await page.decide(randomUUID(), { decision: 'approve' })).json()
      return [statusCode, code, state]
    }
    const no = (code: 'not_found' | 'not_allowed' | 'unavailable') => ({ ok: false as const, code, message: 'no' })
    expect(await refusal({ ok: false, code: 'settled', message: 'settled', state: 'expired' })).toEqual([
      409,
      'APPROVAL_SETTLED',
      'expired'
    ])
    expect(await refusal(no('not_allowed'))).toEqual([403, 'APPROVAL_NOT_ALLOWED', undefined])
    expect(await refusal(no('not_found'))).toEqual([404, undefined, undefined])
    expect(await refusal(no('unavailable'))).toEqual([503, undefined, undefined])
  })
})
