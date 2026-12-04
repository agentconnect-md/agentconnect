// A follow-up that comes back to its conversation once, at a set time, for an agent outside assistant mode (assistant-mode.md §5.12).
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import {
  COME_BACK_GIVE_UP_MS,
  COME_BACK_LATE_MAX_MS,
  COME_BACK_SESSION_MAX,
  COME_BACK_SWEEP_MAX
} from '../src/assistant/come-back.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { askerIdentity } from '../src/mcp/ops/assistant-items.js'
import { coordinatorCoordinate } from '../src/session/append-coordinate.js'
import { subsessionCoordinate } from '../src/session/subsession-coordinate.js'
import { sessionKey } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-come-back-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', 'bot-a')
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: 'int-bot-a',
          platform: 'slack',
          // C1 is Per thread; C2 runs a coordinator; C3 is one session.
          core: {
            bindRules: [{ match: { kind: 'dm' } }, { match: { kind: 'mention' } }],
            sessionModes: [
              { channel: 'C2', mode: 'auto' },
              { channel: 'C3', mode: 'append' }
            ]
          },
          config: { botToken: 'xoxb', appToken: 'xapp', botUserId: 'U_FAKE_BOT' }
        }
      ],
      output: { mode: 'low' }
    })
  )
  return root
}

type Admission = { accepted: boolean; reason?: string }

/** A daemon with one agent outside assistant mode, its dispatch replaced by a recorder that answers each admission as told. */
async function boot() {
  const daemon = new Daemon({
    root: scaffold(),
    hostFactory: () => ({ __started: true, start: vi.fn(), stop: vi.fn() }) as never,
    slackAppFactory: fakeSlackAppFactory()
  })
  await daemon.start()
  const d = daemon as any
  const scope: string = d.transportScopeForIntegrationIds(['int-bot-a'])
  const sent: NormalizedMessage[] = []
  let admission: Admission = { accepted: true }
  d.dispatch = vi.fn(
    async (_agentId: string, msg: NormalizedMessage, _int: unknown, _webchat: unknown, _meta: unknown, opts: any) => {
      sent.push(msg)
      opts?.onAdmission?.(admission)
      return null
    }
  )
  const told: string[] = []
  d.tellComeBack = vi.fn(async (_item: unknown, text: string) => void told.push(text))
  /** A thread session, as a message there under Per thread would start it, or as a task holding that thread is. */
  const thread = async (ts: string, channel = 'C1') => {
    const key = sessionKey('slack', channel, ts, 'bot-a', scope)
    await d.store.upsertSession({
      key,
      agentId: 'bot-a',
      platform: 'slack',
      channel,
      thread: ts,
      transportScope: scope,
      acpSessionId: `acp-${ts}`,
      sessionId: `sid-${ts}`,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    return { key, sessionId: `sid-${ts}`, ts, channel }
  }
  /** A follow-up taken in a thread session to come back at `at`. */
  const take = async (at: { key: string; sessionId: string; ts: string; channel: string }, comeBackAt: number) =>
    (
      await d.followUpChecks.take({
        agentId: 'bot-a',
        origin: { platform: 'slack', channel: at.channel, transportScope: scope },
        caller: { sessionId: at.sessionId, key: at.key },
        title: 'Rerun the backfill',
        doneWhen: 'Rerun once and post the result here',
        comeBackAt,
        summary: 'Alice asked; job orders_backfill.',
        asker: `slack:${scope.split(':').at(-1)}:U1`,
        replyThread: at.ts
      })
    ).taskKey as string
  const item = async (taskKey: string) => await d.store.assistantWatchTasks.get('bot-a', taskKey)
  return {
    daemon,
    d,
    scope,
    sent,
    told,
    thread,
    take,
    item,
    answer: (next: Admission) => {
      admission = next
    }
  }
}

describe('a follow-up that comes back to its conversation', () => {
  it('is delivered once, as a daemon-made message, into the thread session that took it, and answers in its thread', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    await h.thread('200.1')
    const taskKey = await h.take(a, Date.now() - 60_000)
    expect(await h.item(taskKey)).toMatchObject({ status: 'waiting', nextAt: null, owner: { key: a.key } })

    await h.d.sweepComeBacks()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({
      source: 'system',
      platform: 'slack',
      channel: 'C1',
      thread: '100.1',
      followUpWake: { taskKey }
    })
    // The model reads the whole note; a webchat shows one line in its place, which the console words from the title it is given.
    expect(h.sent[0]!.turnBody?.followUpWake).toEqual({ title: 'Rerun the backfill' })
    expect(h.sent[0]!.turnBody?.prompt).toContain('Title: Rerun the backfill')
    expect(h.sent[0]!.turnBody?.prompt).toContain('Background: Alice asked; job orders_backfill.')
    expect(h.sent[0]!.text).toBe('It’s time to come back to this: Rerun the backfill')
    // No person sent it, so the turn it starts cannot take a follow-up of its own: it never re-arms itself.
    expect(askerIdentity(h.sent[0]!, 'T1')).toBeUndefined()
    expect(await h.item(taskKey)).toMatchObject({ status: 'done' })

    await h.d.sweepComeBacks()
    expect(h.sent).toHaveLength(1)
    await h.daemon.stop()
  })

  it('comes back to the task that took it under a coordinator, never to the coordinator, and stays that task’s to list and end', async () => {
    const h = await boot()
    const place = { platform: 'slack', channel: 'C2', transportScope: h.scope }
    const coordinate: string = await h.d.resolveCoordinator('bot-a', place)
    const coordinatorKey = sessionKey('slack', 'C2', coordinate, 'bot-a', h.scope)
    await h.d.store.upsertSession({
      key: coordinatorKey,
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C2',
      thread: coordinate,
      transportScope: h.scope,
      acpSessionId: 'acp-coordinator',
      sessionId: 'sid-coordinator',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    // The place keeps a long session, its coordinator, which owns a watched follow-up there.
    expect((await h.d.longSessionInForce('bot-a', place))?.rec.key).toBe(coordinatorKey)
    const task = await h.thread('300.1', 'C2')
    const taskKey = await h.take(task, Date.now() - 60_000)
    const taken = await h.item(taskKey)
    expect(taken.owner.key).toBe(task.key)

    // Settling the place's owners adopts watched follow-ups only: this one stays with its task.
    await h.d.settleFollowUpOwners('bot-a', place)
    expect((await h.item(taskKey)).owner.key).toBe(task.key)
    expect(await h.d.ownsFollowUp('bot-a', task.key, taken)).toBe(true)
    // The conversation is one: its coordinator may end what a task of it took, though it is never the one woken.
    expect(await h.d.ownsFollowUp('bot-a', coordinatorKey, taken)).toBe(true)

    await h.d.sweepComeBacks()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ channel: 'C2', thread: '300.1', followUpWake: { taskKey } })
    await h.daemon.stop()
  })

  it('follows its place’s append session across a rotation, and wakes no other session when its taker is gone', async () => {
    const h = await boot()
    const first: string = await h.d.store.resolveAppendCoordinate('bot-a', 'C3', h.scope, 1)
    const old = await h.thread(first, 'C3')
    const taskKey = await h.take(old, Date.now() - 60_000)
    // A second one, taken by a thread session left over from before the place became one session.
    const stray = await h.thread('400.1', 'C3')
    const strayKey = await h.take(stray, Date.now() - 60_000)

    const next: string = await h.d.store.advanceAppendCoordinate('bot-a', 'C3', first, h.scope, 2)
    await h.thread(next, 'C3')
    await h.d.store.deleteSession(stray.key)

    await h.d.sweepComeBacks()
    // The one the append session took comes back to the append session in force now.
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ channel: 'C3', sessionThread: next, followUpWake: { taskKey } })
    expect(await h.item(taskKey)).toMatchObject({ status: 'done' })
    // The other is not handed to that session, which never heard the promise: it ends with its reason.
    const ended = await h.item(strayKey)
    expect(ended).toMatchObject({ status: 'dropped' })
    expect(ended.observations.at(-1).text).toBe('Did not come back: the session it was taken in is gone.')
    await h.daemon.stop()
  })

  it('stays due while its session cannot take it or the agent is paused, and is delivered late once it can', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    await h.thread('200.1')
    const taskKey = await h.take(a, Date.now() - 3 * 3_600_000)

    h.answer({ accepted: false, reason: 'busy' })
    await h.d.sweepComeBacks()
    expect(await h.item(taskKey)).toMatchObject({ status: 'waiting' })

    const paused = h.d.paused.bind(h.d)
    h.d.paused = () => true
    h.answer({ accepted: true })
    await h.d.sweepComeBacks()
    expect(h.sent).toHaveLength(1)
    expect(await h.item(taskKey)).toMatchObject({ status: 'waiting' })

    h.d.paused = paused
    await h.d.sweepComeBacks()
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.turnBody?.prompt).toMatch(/minutes ago; say that it is late/)
    expect(await h.item(taskKey)).toMatchObject({ status: 'done' })
    await h.daemon.stop()
  })

  it('is not carried out more than 24 hours late, and its conversation is told once', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    await h.thread('200.1')
    const taskKey = await h.take(a, Date.now() - COME_BACK_LATE_MAX_MS - 60_000)

    await h.d.sweepComeBacks()
    await h.d.sweepComeBacks()
    expect(h.sent).toEqual([])
    expect(h.told).toHaveLength(1)
    expect(h.told[0]).toContain('so it wasn’t done')
    const ended = await h.item(taskKey)
    expect(ended).toMatchObject({ status: 'dropped' })
    expect(ended.observations.at(-1).text).toBe('Did not come back: it was more than 24 hours late.')
    await h.daemon.stop()
  })

  it('waits for the connection before an ending that owes its thread a line, and stays silent where the agent is no longer enabled', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    await h.thread('200.1')
    const late = Date.now() - COME_BACK_LATE_MAX_MS - 60_000
    const first = await h.take(a, late)
    expect(h.d.comeBackReach(await h.item(first))).toBe('reachable')

    // Offline: the row is not ended, so the line is not lost; back online it ends and says so once.
    h.d.comeBackReach = () => 'offline'
    await h.d.sweepComeBacks()
    expect(await h.item(first)).toMatchObject({ status: 'waiting' })
    expect(h.told).toEqual([])
    h.d.comeBackReach = () => 'reachable'
    await h.d.sweepComeBacks()
    expect(await h.item(first)).toMatchObject({ status: 'dropped' })
    expect(h.told).toHaveLength(1)

    // No longer enabled there: it ends, and nothing is posted into that conversation.
    const second = await h.take(a, late)
    h.d.comeBackReach = () => 'silent'
    await h.d.sweepComeBacks()
    expect(await h.item(second)).toMatchObject({ status: 'dropped' })
    expect(h.told).toHaveLength(1)

    // A connection that never returns does not hold it forever: past the give-up time it ends untold.
    const third = await h.take(a, Date.now() - COME_BACK_GIVE_UP_MS - 60_000)
    h.d.comeBackReach = () => 'offline'
    await h.d.sweepComeBacks()
    expect(await h.item(third)).toMatchObject({ status: 'dropped' })
    expect(h.told).toHaveLength(1)
    await h.daemon.stop()
  })

  it('is not held back by older come-backs whose connection is down: those stay due and cost the sweep no place', async () => {
    const h = await boot()
    const stuck = await h.thread('100.1')
    await h.thread('200.1')
    const stuckKeys: string[] = []
    for (let n = 0; n < COME_BACK_SWEEP_MAX + 2; n += 1) stuckKeys.push(await h.take(stuck, Date.now() - 120_000 + n))
    const first: string = await h.d.store.resolveAppendCoordinate('bot-a', 'C3', h.scope, 1)
    const live = await h.thread(first, 'C3')
    const liveKey = await h.take(live, Date.now() - 60_000)
    // C1's connection is down; C3's is up.
    h.d.comeBackOnline = (item: { origin: { channel: string } }) => item.origin.channel !== 'C1'

    await h.d.sweepComeBacks()
    expect(h.sent.map((msg) => msg.followUpWake?.taskKey)).toEqual([liveKey])
    for (const key of stuckKeys) expect(await h.item(key)).toMatchObject({ status: 'waiting' })
    await h.daemon.stop()
  })

  it('ends with a recorded reason when the session that took it is gone', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    await h.thread('200.1')
    const taskKey = await h.take(a, Date.now() - 60_000)
    await h.d.store.deleteSession(a.key)

    await h.d.sweepComeBacks()
    expect(h.sent).toEqual([])
    const ended = await h.item(taskKey)
    expect(ended).toMatchObject({ status: 'dropped' })
    expect(ended.observations.at(-1).text).toBe('Did not come back: the session it was taken in is gone.')
    // Its row still knows the thread, so the people there are told once.
    expect(h.told).toEqual([
      expect.stringContaining('the session I promised it in no longer exists, so it wasn’t done')
    ])
    await h.daemon.stop()
  })

  it('is never run again once a restart cut it: it ends, and its conversation is told it may be partly done', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    const taskKey = await h.take(a, Date.now() - 60_000)

    await h.d.cutComeBack('bot-a', taskKey)
    expect(h.told).toEqual([expect.stringContaining('it won’t run again automatically, so it may be partly done')])
    expect(await h.item(taskKey)).toMatchObject({ status: 'done' })
    await h.d.sweepComeBacks()
    expect(h.sent).toEqual([])
    await h.daemon.stop()
  })

  it('is taken only by a conversation’s own session, within its limits, and keeps that session from being swept as idle', async () => {
    const h = await boot()
    const a = await h.thread('100.1')
    const ctx = {
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: '100.1',
      transportScope: h.scope,
      integrationId: 'int-bot-a'
    }
    // A conversation the daemon has no reply connection for cannot be woken later, so it is refused when taken.
    await expect(h.d.admitComeBack({ ...ctx, integrationId: 'int-without-reply-connection' }, a.key)).rejects.toThrow(
      'not available in this kind of conversation yet'
    )
    await expect(h.d.admitComeBack({ ...ctx, thread: coordinatorCoordinate(1) }, 'coordinator-key')).rejects.toThrow(
      'Hand this message to a task'
    )
    await expect(h.d.admitComeBack({ ...ctx, thread: subsessionCoordinate('1') }, 'background-key')).rejects.toThrow(
      'no conversation of its own to come back to'
    )
    await h.d.admitComeBack(ctx, a.key)

    expect(await h.d.store.assistantWatchTasks.holdsComeBack('bot-a', a.key)).toBe(false)
    const at = Date.now() + 3_600_000
    for (let n = 0; n < COME_BACK_SESSION_MAX; n += 1) await h.take(a, at + n)
    expect(await h.d.store.assistantWatchTasks.holdsComeBack('bot-a', a.key)).toBe(true)
    await expect(h.d.admitComeBack(ctx, a.key)).rejects.toThrow(
      `already has ${COME_BACK_SESSION_MAX} follow-ups waiting to come back`
    )
    // Not due yet, so a sweep leaves them alone.
    await h.d.sweepComeBacks()
    expect(h.sent).toEqual([])
    await h.daemon.stop()
  })
})
