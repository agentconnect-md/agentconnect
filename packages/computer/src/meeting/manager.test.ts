import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MeetingAudio } from '@agentconnect.md/protocol/meetings'
import { MAX_LIVE_MEETINGS, MEETING_GRANT_LAPSE_MS } from './manager.js'
import { harness } from './testing.js'

const MEETING = '00000000-0000-4000-8000-00000000aaaa'
const AGENT = '00000000-0000-4000-8000-0000000000bb'
const caller = { client: `${AGENT}/sess-1`, agent: { agentId: AGENT, sessionId: 'sess-1' } }
const start = (meetingId = MEETING, chatLine?: string) => ({
  meetingId,
  code: 'abc-defg-hij',
  displayName: 'Notetaker',
  ...(chatLine ? { chatLine } : {})
})

const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('meeting manager (meeting-notetaker.md §4.1)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("starts one join per meetingId with the launcher's browser, and repeats return its status", async () => {
    const { meetings, joins } = harness()
    expect(meetings.start(start(), caller)).toEqual({ meetingId: MEETING, state: 'joining', attempts: 1 })
    expect(joins).toHaveLength(1)
    expect(joins[0]!.options).toMatchObject({
      code: 'abc-defg-hij',
      displayName: 'Notetaker',
      chrome: '/usr/bin/google-chrome-stable',
      chromeArgs: ['--no-sandbox']
    })
    joins[0]!.emit({ state: 'waiting', knockedAt: '2026-12-15T10:00:00.000Z' })
    expect(meetings.start(start(), caller)).toMatchObject({ state: 'waiting', knockedAt: '2026-12-15T10:00:00.000Z' })
    expect(joins).toHaveLength(1)
    expect(meetings.state(MEETING)).toMatchObject({ meetingId: MEETING, state: 'waiting' })
  })

  it('posts the chat line once in the call, and only logs a failure to post it', async () => {
    const { meetings, joins, lines } = harness()
    meetings.start(start(MEETING, "I'm the notetaker agent, transcribing this meeting"), caller)
    joins[0]!.emit({ state: 'in_call', joinedAt: new Date().toISOString() })
    joins[0]!.emit({ state: 'in_call' })
    await flush()
    expect(joins[0]!.chats).toEqual(["I'm the notetaker agent, transcribing this meeting"])

    const other = '00000000-0000-4000-8000-00000000bbbb'
    meetings.start(start(other, 'hello'), caller)
    joins[1]!.chatFails = true
    joins[1]!.emit({ state: 'in_call' })
    await flush()
    expect(lines.some((line) => line.includes('chat line not posted'))).toBe(true)
    expect(meetings.state(other).state).toBe('in_call')
  })

  it('leaves on request and keeps the final status readable', async () => {
    const { meetings, joins } = harness()
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    expect(await meetings.leave(MEETING)).toMatchObject({ state: 'ended', detail: 'left' })
    expect(meetings.state(MEETING)).toMatchObject({ state: 'ended' })
    // Idempotent: a repeated start does not join again.
    expect(meetings.start(start(), caller).state).toBe('ended')
    expect(joins).toHaveLength(1)
    expect(meetings.liveIds()).toEqual([])
  })

  it('reads a meeting it does not hold as stopped', async () => {
    const { meetings } = harness()
    expect(meetings.state(MEETING)).toMatchObject({ state: 'failed', reason: 'computer_stopped', attempts: 0 })
    expect(await meetings.leave(MEETING)).toMatchObject({ state: 'failed', reason: 'computer_stopped' })
  })

  it('answers unsupported where it cannot join, and stopped while the Computer is', () => {
    const off = harness({ launch: { unsupported: 'this Computer joins meetings on Linux only' } })
    expect(off.meetings.start(start(), caller)).toMatchObject({
      state: 'failed',
      reason: 'unsupported',
      detail: 'this Computer joins meetings on Linux only'
    })
    expect(off.joins).toHaveLength(0)
    const paused = harness({ halted: () => 'the owner paused this computer' })
    expect(paused.meetings.start(start(), caller)).toMatchObject({ state: 'failed', reason: 'computer_stopped' })
    expect(paused.joins).toHaveLength(0)
    expect(paused.records).toEqual([
      expect.objectContaining({ tool: 'meeting_join', outcome: 'error', code: 'computer_stopped', agentId: AGENT })
    ])
  })

  it(`runs at most ${MAX_LIVE_MEETINGS} meetings at once`, () => {
    const { meetings, joins } = harness()
    for (let i = 0; i < MAX_LIVE_MEETINGS; i++) meetings.start(start(`00000000-0000-4000-8000-00000000000${i}`), caller)
    expect(meetings.start(start(), caller)).toMatchObject({ state: 'failed', reason: 'computer_unavailable' })
    expect(joins).toHaveLength(MAX_LIVE_MEETINGS)
  })

  it("ends every live meeting as failed computer_stopped with the control's reason", async () => {
    const { meetings, joins } = harness()
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    await meetings.stopAll('stopped from the console; resume it there')
    expect(joins[0]!.leaves).toBe(1)
    expect(meetings.state(MEETING)).toMatchObject({
      state: 'failed',
      reason: 'computer_stopped',
      detail: 'the Computer ended the meeting: stopped from the console; resume it there'
    })
    // A finished meeting is not ended again.
    await meetings.stopAll('computer revoked')
    expect(meetings.state(MEETING).detail).toMatch(/console/)
  })

  it('leaves all meetings when the daemon stops', async () => {
    const { meetings, joins } = harness()
    meetings.start(start(), caller)
    await meetings.close()
    expect(meetings.state(MEETING)).toMatchObject({
      reason: 'computer_stopped',
      detail: expect.stringMatching(/stopping/)
    })
    expect(joins[0]!.leaves).toBe(1)
  })

  it('leaves a meeting whose grant lapsed, and every call holds it off', async () => {
    const { meetings, joins } = harness()
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    await vi.advanceTimersByTimeAsync(MEETING_GRANT_LAPSE_MS - 1000)
    meetings.state(MEETING)
    await vi.advanceTimersByTimeAsync(MEETING_GRANT_LAPSE_MS - 1000)
    expect(joins[0]!.leaves).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(joins[0]!.leaves).toBe(1)
    expect(meetings.state(MEETING)).toMatchObject({
      state: 'failed',
      reason: 'computer_stopped',
      detail: expect.stringMatching(/grant lapsed/)
    })
  })

  it('audits the join and the leave with the final state and the call context', async () => {
    const { meetings, joins, records } = harness()
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    joins[0]!.finish({ state: 'ended', detail: 'the meeting ended' })
    await flush()
    expect(records).toEqual([
      expect.objectContaining({
        tool: 'meeting_join',
        client: caller.client,
        agentId: AGENT,
        sessionId: 'sess-1',
        outcome: 'ok',
        args: { meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Notetaker' }
      }),
      expect.objectContaining({
        tool: 'meeting_leave',
        agentId: AGENT,
        sessionId: 'sess-1',
        outcome: 'ok',
        args: expect.objectContaining({ meetingId: MEETING, state: 'ended', detail: 'the meeting ended' })
      })
    ])
    meetings.start(start('00000000-0000-4000-8000-00000000cccc'), caller)
    joins[1]!.finish({ state: 'failed', reason: 'denied', detail: 'the host denied entry' })
    await flush()
    expect(records.at(-1)).toMatchObject({ tool: 'meeting_leave', outcome: 'error', code: 'denied' })
  })
})

describe('meeting audio (meeting-notetaker.md §4.1, §4.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("gives the browser the meeting's sink, waits for it, records from the call, and passes captions on", async () => {
    const { meetings, joins, audios } = harness({ audio: true })
    meetings.start(start(), caller)
    const options = joins[0]!.options
    expect(options.env).toEqual(audios[0]!.env)
    await expect(options.beforeLaunch!()).resolves.toBeUndefined()
    joins[0]!.emit({ state: 'waiting' })
    expect(audios[0]!.captures).toBe(0)
    joins[0]!.emit({ state: 'in_call' })
    expect(audios[0]!.captures).toBe(1)
    const batch = {
      captions: [{ at: '2026-12-15T10:00:01.000Z', speaker: 'Ada', text: 'Hello' }],
      settledBefore: '2026-12-15T10:00:05.000Z'
    }
    options.onCaptions!(batch)
    expect(audios[0]!.batches).toEqual([batch])
  })

  it('reads at most three chunks after the seq given, then final once the meeting is over and all is read', async () => {
    const { meetings, joins, audios } = harness({ audio: true })
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    const audio = audios[0]!
    for (const seq of [1, 2, 3, 5]) audio.chunk(seq)
    audio.addCaptions({
      captions: [{ at: '2026-12-15T10:00:01.000Z', speaker: 'Ada', text: 'Hi' }],
      settledBefore: '2026-12-15T10:00:02.000Z'
    })
    const first = MeetingAudio.parse(meetings.audio({ meetingId: MEETING, after: 0 }))
    expect(first.chunks.map((chunk) => chunk.seq)).toEqual([1, 2, 3])
    expect(first.chunks[0]).toEqual({
      seq: 1,
      startedAt: '2026-12-15T10:00:10.000Z',
      durationMs: 10_000,
      mime: 'audio/ogg',
      data: Buffer.from('ogg-1').toString('base64')
    })
    expect(first.captions).toEqual([{ at: '2026-12-15T10:00:01.000Z', speaker: 'Ada', text: 'Hi' }])
    expect(first.final).toBe(false)
    // Seq 4 was dropped: the reader sees the gap.
    expect(meetings.audio({ meetingId: MEETING, after: 3 })).toMatchObject({ chunks: [{ seq: 5 }], final: false })
    joins[0]!.finish({ state: 'ended', detail: 'the meeting ended' })
    await flush()
    audio.chunk(6)
    expect(meetings.audio({ meetingId: MEETING, after: 5 })).toMatchObject({ chunks: [{ seq: 6 }], final: true })
    expect(meetings.audio({ meetingId: MEETING, after: 6 })).toEqual({
      meetingId: MEETING,
      chunks: [],
      captions: [],
      final: true
    })
  })

  it('is final at once for a meeting it does not hold, and for one that never got audio', () => {
    expect(harness({ audio: true }).meetings.audio({ meetingId: MEETING, after: 0 })).toEqual({
      meetingId: MEETING,
      chunks: [],
      captions: [],
      final: true
    })
    const paused = harness({ audio: true, halted: () => 'the owner paused this computer' })
    paused.meetings.start(start(), caller)
    expect(paused.audios).toHaveLength(0)
    expect(paused.meetings.audio({ meetingId: MEETING, after: 0 }).final).toBe(true)
  })

  it('renews the grant with every read', async () => {
    const { meetings, joins } = harness({ audio: true })
    meetings.start(start(), caller)
    joins[0]!.emit({ state: 'in_call' })
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(MEETING_GRANT_LAPSE_MS - 1000)
      meetings.audio({ meetingId: MEETING, after: 0 })
    }
    expect(joins[0]!.leaves).toBe(0)
  })

  it('fails the join as internal when the sink cannot be made', async () => {
    const { meetings, joins, audios } = harness({ audio: new Error('Connection refused') })
    meetings.start(start(), caller)
    await joins[0]!.ended
    await flush()
    expect(meetings.state(MEETING)).toMatchObject({
      state: 'failed',
      reason: 'internal',
      detail: "the meeting's audio could not be set up: Connection refused"
    })
    expect(audios[0]!.closes).toBe(1)
  })

  const ends: [string, (h: ReturnType<typeof harness>) => Promise<unknown>][] = [
    ['the meeting ends', async (h) => h.joins[0]!.finish({ state: 'ended', detail: 'The call ended' })],
    ['the browser is lost', async (h) => h.joins[0]!.finish({ state: 'failed', reason: 'browser_lost' })],
    ['the agent leaves', (h) => h.meetings.leave(MEETING)],
    ['a control stops it', (h) => h.meetings.stopAll('the owner paused this computer')],
    ['its grant lapses', () => vi.advanceTimersByTimeAsync(MEETING_GRANT_LAPSE_MS)],
    ['the daemon stops', (h) => h.meetings.close()]
  ]
  it.each(ends)('closes the sink and capture before the meeting reads as over when %s', async (_name, end) => {
    const h = harness({ audio: true })
    h.meetings.start(start(), caller)
    h.joins[0]!.emit({ state: 'in_call' })
    await end(h)
    await flush()
    expect(h.audios[0]!.closes).toBe(1)
    expect(h.meetings.liveIds()).toEqual([])
    expect(h.meetings.audio({ meetingId: MEETING, after: 0 }).final).toBe(true)
  })
})
