// A meeting's requests for approval (google-meeting-service.md §8.5): one row each, settled once, and done by the daemon itself.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MeetingApprovalDecisionResult, MeetingApprovalsResult } from '@agentconnect.md/protocol'
import {
  APPROVAL_CUT_OFF_MS,
  APPROVAL_SHOWN_MS,
  APPROVAL_WAITS_MS,
  MeetingApprovals,
  OUTCOME_UNKNOWN,
  type MeetingApprovalsPort,
  type RuntimeApproval
} from '../src/meetings/approvals.js'
import type { LocalStore } from '../src/store/local-store.js'
import { MEETING_APPROVAL_SCHEMA } from '../src/store/meeting-approvals.js'
import { MEETING_SERVICE_SCHEMA, type MeetingSession } from '../src/store/meeting-service.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const AT = { agentId: AGENT, meetingId: MEETING }
const KEY = 'webchat:m1:m1:agent'
const SESSION: MeetingSession = { ...AT, sessionKey: KEY, hosted: 'ours', notesArtifactId: 'notes-1' }
const T0 = Date.parse('2026-12-24T10:00:00Z')
const by = { userId: 'user-1', agentRule: false }

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

async function setup(over: Partial<MeetingApprovalsPort> = {}) {
  store = await openTestStore()
  const opened = store
  await opened.meetingService.openSession(SESSION, T0)
  const clock = { now: T0 }
  const posted: string[] = []
  const port: MeetingApprovalsPort = {
    store: () => opened.meetingApprovals,
    now: () => clock.now,
    sleep: async (ms) => void (clock.now += ms),
    session: (at) => opened.meetingService.sessionOf(at.agentId, at.meetingId),
    asked: () => ({ askedBy: ['Sam'], question: 'Nova, when is the launch?' }),
    link: (session) =>
      session.notesArtifactId ? `https://console.example.test/notes/${session.notesArtifactId}` : undefined,
    post: async (_session, text) => void posted.push(text),
    run: vi.fn(async () => ({ saved: true })),
    runtime: async () => [],
    decideRuntime: vi.fn(async () => ({ ok: true as const })),
    settled: vi.fn(),
    mask: (_agentId, value) => JSON.parse(JSON.stringify(value).replaceAll('sk-secret', '***')) as typeof value,
    log: { info: () => undefined, warn: () => undefined },
    ...over
  }
  const approvals = new MeetingApprovals(port)
  const listed = async () => {
    const result = MeetingApprovalsResult.parse(await approvals.list(AT))
    if (!result.ok) throw new Error(result.message)
    return result.approvals
  }
  const decide = async (approvalId: string, decision: 'approve' | 'decline', more: object = {}) =>
    MeetingApprovalDecisionResult.parse(await approvals.decide({ ...AT, approvalId, decision, ...by, ...more }))
  return { approvals, port, clock, posted, listed, decide, store: opened }
}

const settledState = async (listed: () => Promise<Array<{ state: string }>>, state: string) =>
  await vi.waitFor(async () => expect((await listed())[0]?.state).toBe(state))

describe('an answer that waits', () => {
  it('is announced with the link, shown in full, and posted once a member approves it', async () => {
    const { approvals, posted, listed, decide, port } = await setup()
    const id = (await approvals.ask(SESSION, { kind: 'answer', text: 'On 12 January.' }))!
    await vi.waitFor(() =>
      expect(posted).toEqual([
        'My answer needs approval from a member of the organization. Please review it here: https://console.example.test/notes/notes-1'
      ])
    )
    expect(await listed()).toEqual([
      {
        id,
        kind: 'answer',
        state: 'pending',
        createdAt: '2026-12-24T10:00:00.000Z',
        expiresAt: '2026-12-24T10:10:00.000Z',
        askedBy: ['Sam'],
        question: 'Nova, when is the launch?',
        answer: 'On 12 January.'
      }
    ])
    expect(await decide(id, 'approve')).toEqual({ ok: true, state: 'approved' })
    await settledState(listed, 'done')
    expect(posted[1]).toBe('On 12 January.')
    expect((await listed())[0]).toMatchObject({ decidedByUserId: 'user-1', decidedAt: '2026-12-24T10:00:00.000Z' })
    // The agent sees its own answer in the chat, so it is not woken for it.
    expect(port.settled).not.toHaveBeenCalled()
  })

  describe('approved within the chat’s interval', () => {
    const refusal = (code: string) => Object.assign(new Error(code), { code })

    /** A chat that takes the notice and then answers with `refusals`, one each. */
    async function approved(refusals: string[]) {
      const chat: string[] = []
      const all = await setup({
        post: async (_session, text) => {
          const code = text.includes('needs approval') ? undefined : refusals.shift()
          if (code) throw refusal(code)
          chat.push(text)
        }
      })
      const id = (await all.approvals.ask(SESSION, { kind: 'answer', text: 'On 12 January.' }))!
      await vi.waitFor(() => expect(chat).toHaveLength(1))
      expect(await all.decide(id, 'approve')).toEqual({ ok: true, state: 'approved' })
      return { ...all, chat }
    }

    it('is posted once the chat takes it', async () => {
      const { chat, listed, clock, port } = await approved(['rate_limited', 'rate_limited'])
      await settledState(listed, 'done')
      expect(chat.slice(1)).toEqual(['On 12 January.'])
      expect(clock.now).toBe(T0 + 20_000)
      expect(port.settled).not.toHaveBeenCalled()
    })

    it('fails when the call ends before, or the chat never takes it', async () => {
      const ended = await approved(['rate_limited', 'not_in_call'])
      await settledState(ended.listed, 'failed')
      expect((await ended.listed())[0]).toMatchObject({ error: 'not_in_call' })
      expect(ended.chat).toHaveLength(1)
      expect(ended.port.settled).toHaveBeenCalledOnce()
      await ended.store.close()
      const full = await approved(Array.from({ length: 50 }, () => 'rate_limited'))
      await settledState(full.listed, 'failed')
      expect(full.chat).toHaveLength(1)
    })
  })

  it('is settled once, whoever asks again', async () => {
    const { approvals, posted, listed, decide } = await setup()
    const id = (await approvals.ask(SESSION, { kind: 'answer', text: 'Yes.' }))!
    const both = await Promise.all([decide(id, 'approve'), decide(id, 'decline')])
    expect(both.filter((result) => result.ok)).toHaveLength(1)
    expect(both.find((result) => !result.ok)).toMatchObject({ code: 'settled' })
    if (both[0]!.ok) {
      await settledState(listed, 'done')
      expect(posted.filter((text) => text === 'Yes.')).toHaveLength(1)
    }
  })

  it('is not posted when it is declined, runs out, or the call ends', async () => {
    const { approvals, posted, clock, listed, decide, store } = await setup()
    const ask = async () => (await approvals.ask(SESSION, { kind: 'answer', text: 'No.' }))!
    const declined = await ask()
    expect(await decide(declined, 'decline')).toEqual({ ok: true, state: 'declined' })
    const late = await ask()
    clock.now += APPROVAL_WAITS_MS
    expect(await decide(late, 'approve')).toEqual({
      ok: false,
      code: 'settled',
      message: 'This request was settled before.',
      state: 'expired'
    })
    const open = await ask()
    await approvals.drop(AT)
    expect(await decide(open, 'approve')).toMatchObject({ code: 'settled', state: 'dropped' })
    expect(posted).not.toContain('No.')
    // The agent is told of each once.
    const { rows, told } = await approvals.outcomes(AT)
    expect(rows.map((row) => row.state).sort()).toEqual(['declined', 'dropped', 'expired'])
    await told()
    expect((await approvals.outcomes(AT)).rows).toEqual([])
    // A settled one leaves the box after a minute, and stays in the store.
    clock.now += APPROVAL_SHOWN_MS + 1
    expect(await listed()).toEqual([])
    expect((await store.meetingApprovals.get(AT, open))?.state).toBe('dropped')
  })

  it('still waits when it could not be announced, and is not asked for without a page', async () => {
    const { approvals, listed } = await setup({ post: async () => Promise.reject(new Error('chat_disabled')) })
    const id = await approvals.ask(SESSION, { kind: 'answer', text: 'Yes.' })
    expect((await listed()).map((row) => row.id)).toEqual([id])
    const { notesArtifactId: _none, ...noPage } = SESSION
    expect(await approvals.ask(noPage, { kind: 'answer', text: 'Yes.' })).toBeUndefined()
    expect(await listed()).toHaveLength(1)
  })
})

describe('a tool that waits', () => {
  const tool = { name: 'createIssue', server: 'tracker', args: { title: 'Launch', token: 'sk-secret' } }

  it('runs with exactly the arguments asked for, whose secrets the box hides', async () => {
    const { approvals, posted, listed, decide, port } = await setup()
    const id = (await approvals.ask(SESSION, { kind: 'tool', tool }))!
    await vi.waitFor(() => expect(posted[0]).toMatch(/^An action needs approval from a member of the organization\. /))
    expect((await listed())[0]).toMatchObject({
      kind: 'tool',
      tool: { ...tool, args: { title: 'Launch', token: '***' } }
    })
    await decide(id, 'approve')
    await settledState(listed, 'done')
    expect(port.run).toHaveBeenCalledExactlyOnceWith(SESSION, { kind: 'tool', tool })
    expect(port.settled).toHaveBeenCalledOnce()
    expect((await approvals.outcomes(AT)).rows[0]).toMatchObject({ state: 'done', result: '{"saved":true}' })
  })

  it('says why it failed', async () => {
    const { approvals, listed, decide } = await setup({ run: async () => Promise.reject(new Error('no such project')) })
    const id = (await approvals.ask(SESSION, { kind: 'tool', tool }))!
    expect(await decide(id, 'approve')).toEqual({ ok: true, state: 'approved' })
    await settledState(listed, 'failed')
    expect((await listed())[0]).toMatchObject({ error: 'no such project' })
  })

  it('is never run again after a restart: its outcome is not known', async () => {
    const { approvals, clock, store, listed, posted } = await setup()
    const id = (await approvals.ask(SESSION, { kind: 'tool', tool }))!
    // Approved by a process that is gone.
    expect(await store.meetingApprovals.decide(AT, id, { state: 'approved', userId: 'user-1', now: clock.now })).toBe(
      true
    )
    expect((await listed())[0]?.state).toBe('approved')
    clock.now += APPROVAL_CUT_OFF_MS + 1
    expect((await listed())[0]).toMatchObject({ state: 'failed', error: OUTCOME_UNKNOWN })
    await listed()
    await vi.waitFor(() => expect(posted.slice(1)).toEqual(['It is not known whether the approved action was done.']))
  })
})

describe('the line about an approved action', () => {
  const tool = (name: string) => ({ kind: 'tool' as const, tool: { name, args: { title: 'Red kite' } } })
  const lines = (posted: string[]) => posted.filter((text) => !text.includes('needs approval'))

  it('is a fixed one, says nothing of the action, and comes for no decline or expiry', async () => {
    let fail = false
    const { approvals, posted, listed, decide, clock } = await setup({
      run: async () => (fail ? Promise.reject(new Error('no project Red kite')) : { saved: 'Red kite' })
    })
    await decide((await approvals.ask(SESSION, tool('createIssue')))!, 'approve')
    await vi.waitFor(() => expect(lines(posted)).toEqual(['The approved action is done.']))
    fail = true
    await decide((await approvals.ask(SESSION, tool('createIssue')))!, 'approve')
    await vi.waitFor(() => expect(lines(posted)).toHaveLength(2))
    expect(lines(posted)[1]).toBe('The approved action failed.')
    await decide((await approvals.ask(SESSION, tool('createIssue')))!, 'decline')
    await approvals.ask(SESSION, tool('createIssue'))
    clock.now += APPROVAL_WAITS_MS
    await listed()
    await new Promise((resolve) => setImmediate(resolve))
    expect(lines(posted)).toHaveLength(2)
  })

  it('waits out the chat’s interval, and is one for all that ended meanwhile', async () => {
    const posted: string[] = []
    let free = false
    let wake!: () => void
    const { approvals, decide, port } = await setup({
      post: async (_session, text) => {
        if (text.includes('needs approval')) return
        if (!free) throw Object.assign(new Error('Too many messages'), { code: 'rate_limited' })
        posted.push(text)
      },
      sleep: async () => await new Promise((resolve) => (wake = resolve)),
      run: vi.fn(async (_session, { tool }) => (tool.name === 'bad' ? Promise.reject(new Error('no')) : {}))
    })
    const ids: string[] = []
    for (const name of ['one', 'two', 'bad']) ids.push((await approvals.ask(SESSION, tool(name)))!)
    for (const id of ids) await decide(id, 'approve')
    await vi.waitFor(() => expect(port.settled).toHaveBeenCalledTimes(3))
    expect(posted).toEqual([])
    free = true
    wake()
    await vi.waitFor(() => expect(posted).toEqual(['Approved actions: 2 done, 1 failed.']))
  })

  it('is given up with a warning when the chat never takes it', async () => {
    const warn = vi.fn()
    const { approvals, decide } = await setup({
      post: async () => Promise.reject(Object.assign(new Error('Too many messages'), { code: 'rate_limited' })),
      log: { info: () => undefined, warn }
    })
    await decide((await approvals.ask(SESSION, tool('one')))!, 'approve')
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('was not told what waits or how an action ended'))
    )
  })
})

describe('the notice of a request', () => {
  const NOTES = 'https://console.example.test/notes/notes-1'
  const tool = { kind: 'tool' as const, tool: { name: 'createIssue', args: {} } }

  /** A chat that refuses everything until `open`, whose waits end by `wake`. */
  async function refusing(over: Partial<MeetingApprovalsPort> = {}) {
    const chat: string[] = []
    const gate = { open: false, wake: () => undefined as void }
    const slept = vi.fn()
    const all = await setup({
      post: async (_session, text) => {
        if (!gate.open) throw Object.assign(new Error('Too many messages'), { code: 'rate_limited' })
        chat.push(text)
      },
      sleep: async () => {
        await new Promise<void>((resolve) => {
          gate.wake = resolve
          slept()
        })
      },
      ...over
    })
    const free = () => {
      gate.open = true
      gate.wake()
    }
    return { ...all, chat, gate, slept, free }
  }

  it('waits out the chat’s interval, without holding the one who asks', async () => {
    const { approvals, chat, slept, free } = await refusing()
    await approvals.ask(SESSION, tool)
    await vi.waitFor(() => expect(slept).toHaveBeenCalledOnce())
    free()
    await vi.waitFor(() =>
      expect(chat).toEqual([
        `An action needs approval from a member of the organization. Please review it here: ${NOTES}`
      ])
    )
  })

  it('is one line for all that wait, after how an action ended', async () => {
    const { approvals, chat, slept, free, gate, decide, port } = await refusing()
    const first = (await approvals.ask(SESSION, tool))!
    await vi.waitFor(() => expect(slept).toHaveBeenCalledOnce())
    await approvals.ask(SESSION, tool)
    await approvals.ask(SESSION, { kind: 'answer', text: 'Yes.' })
    await decide(first, 'approve')
    await vi.waitFor(() => expect(port.settled).toHaveBeenCalledOnce())
    expect(gate.open).toBe(false)
    free()
    await vi.waitFor(() =>
      expect(chat).toEqual([
        `The approved action is done. 2 requests need approval from a member of the organization. Please review them here: ${NOTES}`
      ])
    )
  })

  it('is dropped when the request is decided, runs out or the call ends before it went out', async () => {
    const { approvals, chat, slept, free, gate, decide, clock, store } = await refusing()
    await decide((await approvals.ask(SESSION, tool))!, 'decline')
    const late = (await approvals.ask(SESSION, tool))!
    await vi.waitFor(() => expect(slept).toHaveBeenCalledOnce())
    clock.now += APPROVAL_WAITS_MS
    // Its time is over, though nobody has settled the row yet.
    expect((await store.meetingApprovals.get(AT, late))?.state).toBe('pending')
    await approvals.ask(SESSION, tool)
    await approvals.drop(AT)
    free()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(chat).toEqual([])
    // Nothing is left behind: the next one goes out by itself.
    expect(gate.open).toBe(true)
    await approvals.ask(SESSION, tool)
    await vi.waitFor(() => expect(chat).toEqual([expect.stringMatching(/^An action needs approval /)]))
  })

  it('is dropped for a request of the runtime that was answered meanwhile', async () => {
    const id = '00000000-0000-4000-8000-0000000000c2'
    let state: RuntimeApproval['state'] = 'pending'
    const { approvals, chat, slept, free } = await refusing({
      runtime: async () => [{ id, command: 'run the tests', state, createdAt: T0 }]
    })
    approvals.announce(SESSION, id, 'action')
    await vi.waitFor(() => expect(slept).toHaveBeenCalledOnce())
    state = 'approved'
    free()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(chat).toEqual([])
  })
})

describe('a request of the runtime', () => {
  const waiting: RuntimeApproval = {
    id: '00000000-0000-4000-8000-0000000000c1',
    command: 'run the tests',
    state: 'pending',
    createdAt: T0 + 5,
    options: [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }]
  }

  it('is shown beside the others, and answered only by whom the agent lets approve', async () => {
    const { approvals, listed, decide, port } = await setup({ runtime: async () => [waiting] })
    await approvals.ask(SESSION, { kind: 'answer', text: 'Yes.' })
    const [, shown] = await listed()
    expect(shown).toMatchObject({
      kind: 'runtime',
      expiresAt: '2026-12-24T10:05:00.005Z',
      runtime: { command: 'run the tests', options: waiting.options }
    })
    expect(await decide(waiting.id, 'approve')).toMatchObject({ ok: false, code: 'not_allowed' })
    expect(port.decideRuntime).not.toHaveBeenCalled()
    const optionId = 'always'
    expect(await decide(waiting.id, 'approve', { agentRule: true, optionId })).toEqual({ ok: true, state: 'approved' })
    expect(port.decideRuntime).toHaveBeenCalledExactlyOnceWith(SESSION, expect.objectContaining({ optionId }))
  })

  it('says how it was settled when another place answered first', async () => {
    let state: RuntimeApproval['state'] = 'pending'
    const { decide } = await setup({
      runtime: async () => [{ ...waiting, state }],
      decideRuntime: async () => {
        state = 'declined'
        return { ok: false, reason: 'permission request is no longer pending' }
      }
    })
    const rule = { agentRule: true }
    expect(await decide(waiting.id, 'approve', rule)).toMatchObject({ code: 'settled', state: 'declined' })
    expect(await decide(waiting.id, 'approve', rule)).toMatchObject({ code: 'settled', state: 'declined' })
  })
})

describe('the store', () => {
  it('keeps a meeting’s own session apart from the sessions that only started one', async () => {
    const { store, approvals } = await setup()
    const other = '00000000-0000-4000-8000-0000000000b2'
    await store.meetingService.remember(AGENT, 'slack:C1:1:agent', other, T0)
    expect(await store.meetingService.sessionOf(AGENT, other)).toBeUndefined()
    expect(await store.meetingService.sessionAt(AGENT, 'slack:C1:1:agent')).toBeUndefined()
    expect(await store.meetingService.sessionAt(AGENT, KEY)).toEqual(SESSION)
    expect(await approvals.list({ agentId: AGENT, meetingId: other })).toMatchObject({ ok: false, code: 'not_found' })
    expect(
      await approvals.decide({ agentId: AGENT, meetingId: other, approvalId: MEETING, decision: 'approve', ...by })
    ).toMatchObject({ code: 'not_found' })
  })

  it('deletes the requests with their session, their agent, and what is old', async () => {
    const { store, approvals } = await setup()
    const ask = async () => (await approvals.ask(SESSION, { kind: 'answer', text: 'Yes.' }))!
    const row = { key: KEY, agentId: AGENT, platform: 'webchat', channel: 'm1', thread: 'm1', acpSessionId: null }
    await store.upsertSession({ ...row, state: 'idle', lastDeliveredTs: null, updatedAt: 1 })
    const first = await ask()
    await store.deleteSession(KEY)
    expect(await store.meetingApprovals.get(AT, first)).toBeUndefined()
    const second = await ask()
    await store.meetingService.deleteForAgent(AGENT)
    expect(await store.meetingApprovals.get(AT, second)).toBeUndefined()
    const third = await ask()
    await store.meetingService.prune(0, T0 + 1)
    expect(await store.meetingApprovals.get(AT, third)).toBeUndefined()
  })

  it('names every camelCase column for PostgreSQL', () => {
    const columns = [
      ...`${MEETING_APPROVAL_SCHEMA}${MEETING_SERVICE_SCHEMA}`.matchAll(/^\s+([a-z]+[A-Z]\w*) (?:TEXT|INTEGER)/gm)
    ]
    expect(columns.length).toBeGreaterThan(10)
    for (const [, name] of columns) expect(canonicalColumns).toContain(name)
  })
})
