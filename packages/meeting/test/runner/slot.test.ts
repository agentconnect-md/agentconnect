import { PassThrough } from 'node:stream'
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { MeetingChatError } from '../../src/join.js'
import type { NumberedFrame } from '../../src/runner/link.js'
import { AUDIO_LINES } from '../../src/runner/audio-switch.js'
import { SCREEN_LINES } from '../../src/runner/screen-switch.js'
import { JOIN_FAILURE_REASONS } from '../../src/runner/slot.js'
import type { JoinFailureReason } from '../../src/status.js'
import { A1, A2, CHAT, FakeFfmpeg, flush, slotHarness, startFrame } from './slot-fakes.js'

async function inCall(h: ReturnType<typeof slotHarness>, attemptId = A1) {
  h.slot.handle(startFrame(attemptId))
  await flush()
  const join = h.joins.at(-1)!
  join.signedIn()
  join.move('waiting')
  join.move('in_call')
  await flush()
  return join
}

describe('a slot running an attempt (§12.3–§12.5)', () => {
  it("reports the browser's step within signing in and joining once each, and clears it on a state change", async () => {
    const h = slotHarness()
    h.slot.handle(startFrame(A1))
    await flush()
    const join = h.joins.at(-1)!
    join.step('sign_in')
    join.step('sign_in')
    join.step('prejoin')
    join.signedIn()
    join.step('opening')
    join.step('prejoin')
    join.move('waiting')
    join.step('prejoin')
    await flush()
    const steps = h.frames('slot/state').map((f) => {
      const s = f as { state: string; step?: string }
      return s.step ? `${s.state}/${s.step}` : s.state
    })
    expect(steps).toEqual(['signing_in/browser', 'signing_in/sign_in', 'joining/opening', 'joining/prejoin', 'waiting'])
  })

  it('signs in through the IdP, reports each state, records from admission, and ends on a leave after storing the file', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    expect(join.options).toMatchObject({
      code: 'https://meet.google.com/abc-defg-hij',
      signIn: {
        email: 'notetaker@bots.example.test',
        idpUrl: 'https://meeting-idp.example.test',
        ticket: 'tkt_0123456789abcdef',
        idpSpki: ['c3BraQ=='],
        timeoutMs: 30_000
      },
      devtools: 'pipe',
      size: { width: 1280, height: 720 },
      env: { PULSE_SINK: 'meeting_6c1f9a2e' },
      chromeArgs: ['--no-sandbox'],
      admitTimeoutMs: 600_000
    })
    expect(h.states()).toEqual(['signing_in', 'joining', 'waiting', 'in_call'])
    const recording = h.recordings[0]!
    expect(recording.started).toBe(1)
    expect(recording.hooks.chunkMs).toBe(10_000)
    // A service that asks for fixed chunks gets them unnamed, and the captions stay off.
    expect(recording.hooks.utterances).toBeUndefined()
    expect(join.options.onCaptions).toBeUndefined()
    const t0 = h.clock.now()
    recording.hooks.onChunk({ seq: 1, startedAt: t0 + 5, durationMs: 10_000, data: Buffer.from('ogg-1') })
    recording.hooks.onChunk({ seq: 3, startedAt: t0 + 20_005, durationMs: 10_000, data: Buffer.from('ogg-3') })
    recording.hooks.onFile(Buffer.from('OggS'))
    expect(h.sent.filter((s) => s.frame.type === 'slot/audio').map((s) => [s.frame, s.data?.toString()])).toEqual([
      [
        { type: 'slot/audio', attemptId: A1, seq: 1, startMs: 5, durationMs: 10_000, bytes: 5, source: 'mixed' },
        'ogg-1'
      ],
      [
        { type: 'slot/audio', attemptId: A1, seq: 3, startMs: 20_005, durationMs: 10_000, bytes: 5, source: 'mixed' },
        'ogg-3'
      ]
    ])
    expect(h.uploads[0]!.data).toEqual(['OggS'])
    expect(h.slot.attempt()).toEqual({ attemptId: A1, state: 'in_call' })
    expect(h.slot.heartbeat()).toEqual({ attemptId: A1, state: 'in_call' })

    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(join.leaves).toBe(1)
    expect(recording.stopped).toBe(1)
    // §12.5: the file is stored before the end is reported, and the slot is cleaned after.
    expect(h.events.slice(-3)).toEqual(['upload-finished', 'state:ended', 'media-closed'])
    expect(h.states().at(-1)).toBe('ended:left')
    expect(h.sweeps()).toBe(1)
    expect(h.slot.heartbeat()).toEqual({ state: 'idle' })
    expect(h.slot.attempt()).toEqual({ attemptId: A1, state: 'ended' })
  })

  it('joins as a guest without signing in when the start carries no account (§9.4)', async () => {
    const h = slotHarness()
    const { account: _a, ticket: _t, idpUrl: _u, idpSpki: _s, ...rest } = startFrame()
    h.slot.handle(rest)
    await flush()
    const join = h.joins[0]!
    expect(join.options.signIn).toBeUndefined()
    expect(join.options).toMatchObject({ displayName: 'AgentConnect Notetaker', attempts: 1 })
    join.move('waiting')
    join.move('in_call')
    await flush()
    expect(h.states()).toEqual(['joining', 'waiting', 'in_call'])
  })

  it.each([
    [{ state: 'ended' as const, detail: "You've been removed from the meeting" }, 'ended:removed'],
    [{ state: 'ended' as const, detail: 'The call ended' }, 'ended:meeting_ended'],
    [{ state: 'ended' as const, detail: 'Your host ended the meeting' }, 'ended:meeting_ended'],
    [{ state: 'ended' as const, detail: 'One of the participants removed you' }, 'ended:removed'],
    [{ state: 'ended' as const, detail: 'the call controls disappeared' }, 'ended:meeting_ended'],
    [{ state: 'failed' as const, reason: 'sign_in_failed' as const }, 'failed:sign_in_failed'],
    [{ state: 'failed' as const, reason: 'idp_unreachable' as const }, 'failed:idp_unreachable'],
    [{ state: 'failed' as const, reason: 'network_error' as const }, 'failed:network_error'],
    [{ state: 'failed' as const, reason: 'signed_out' as const }, 'failed:signed_out'],
    [{ state: 'failed' as const, reason: 'account_challenged' as const }, 'failed:account_challenged'],
    [{ state: 'failed' as const, reason: 'admit_timeout' as const }, 'failed:waiting_timeout'],
    [{ state: 'failed' as const, reason: 'denied' as const }, 'failed:denied'],
    [{ state: 'failed' as const, reason: 'refused' as const }, 'failed:refused'],
    [{ state: 'failed' as const, reason: 'invalid_meeting' as const }, 'failed:meeting_not_found'],
    [{ state: 'failed' as const, reason: 'internal' as const }, 'failed:join_timeout']
  ])('reports a join that ends as %o with %s', async (status, expected) => {
    const h = slotHarness()
    h.slot.handle(startFrame())
    await flush()
    h.joins[0]!.end(status)
    await h.slot.idle()
    expect(h.states()).toEqual(['signing_in', expected])
    expect(h.closed).toEqual([A1])
  })

  it('asks the service for one more ticket when Google asks for the account again, out of the waiting room meanwhile (§12.3)', async () => {
    const h = slotHarness()
    h.slot.handle(startFrame())
    await flush()
    const join = h.joins[0]!
    join.signedIn()
    join.move('waiting')
    join.move('joining')
    await flush()
    expect(h.states()).toEqual(['signing_in', 'joining', 'waiting', 'joining'])
    const next = join.options.signIn!.nextTicket!
    const answered = next()
    expect(h.sent.at(-1)!.frame).toEqual({ type: 'slot/reauth', attemptId: A1, at: h.clock.now() })
    // Another attempt's answer is not this one's.
    h.slot.handle({ type: 'slot/ticket', attemptId: A2, ticket: 'tkt_other' })
    h.slot.handle({ type: 'slot/ticket', attemptId: A1, ticket: 'tkt_second' })
    await expect(answered).resolves.toBe('tkt_second')
    const refused = next()
    h.slot.handle({ type: 'slot/ticket', attemptId: A1 })
    await expect(refused).resolves.toBeUndefined()
    const unanswered = next()
    await h.advance(15_000)
    await expect(unanswered).resolves.toBeUndefined()
    // A late answer to a request that gave up is dropped.
    h.slot.handle({ type: 'slot/ticket', attemptId: A1, ticket: 'tkt_late' })
    expect(h.slot.attempt()).toEqual({ attemptId: A1, state: 'joining' })
  })

  it("starts a retry's browser only after the service's wait, reporting the attempt at once", async () => {
    const h = slotHarness()
    h.slot.handle({ ...startFrame(), waitMs: 30_000 })
    await flush()
    expect(h.states()).toEqual(['signing_in'])
    await h.advance(29_000)
    expect(h.joins).toHaveLength(0)
    await h.advance(1000)
    expect(h.joins).toHaveLength(1)
    // The join's own deadline counts from its browser, not from the wait.
    await h.advance(119_000)
    expect(h.states()).toEqual(['signing_in'])
  })

  it('ends an attempt asked to leave during the wait at once, with no browser started', async () => {
    const h = slotHarness()
    h.slot.handle({ ...startFrame(), waitMs: 30_000 })
    await flush()
    await h.advance(5000)
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(h.joins).toHaveLength(0)
    expect(h.states()).toEqual(['signing_in', 'ended:left'])
    expect(h.clock.now() - 1_700_000_000_000).toBeLessThan(10_000)
    expect(h.sweeps()).toBe(1)
  })

  it('stops waiting on shutdown without a final report', async () => {
    const h = slotHarness()
    h.slot.handle({ ...startFrame(), waitMs: 30_000 })
    await flush()
    await h.slot.shutdown()
    expect(h.joins).toHaveLength(0)
    expect(h.states()).toEqual(['signing_in'])
  })

  it('maps every failure of the join library deliberately', () => {
    const reasons = Object.keys(JOIN_FAILURE_REASONS) as JoinFailureReason[]
    expect(reasons.sort()).toEqual(
      [
        'account_challenged',
        'admit_timeout',
        'browser_lost',
        'call_lost',
        'denied',
        'idp_unreachable',
        'internal',
        'invalid_meeting',
        'network_error',
        'no_guests',
        'refused',
        'sign_in_failed',
        'signed_out',
        'unsupported'
      ].sort()
    )
    expect(JOIN_FAILURE_REASONS.browser_lost).toBe('crash')
  })

  it('leaves with the reason a stale leave gives, and ignores a leave for another attempt', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    h.slot.handle({ type: 'slot/leave', attemptId: A2, reason: 'left' })
    expect(join.leaves).toBe(0)
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'stale' })
    await h.slot.idle()
    expect(h.states().at(-1)).toBe('ended:stale')
  })

  it('fails a join that reaches neither the waiting room nor the call in time', async () => {
    const h = slotHarness()
    h.slot.handle(startFrame())
    await flush()
    h.joins[0]!.signedIn()
    await h.advance(120_000, 10_000)
    await h.slot.idle()
    expect(h.joins[0]!.leaves).toBe(1)
    expect(h.states()).toEqual(['signing_in', 'joining', 'failed:join_timeout'])
  })

  it('ignores a start for the attempt it runs, and runs one for the next attempt after the current ends', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    h.slot.handle(startFrame(A1))
    h.slot.handle(startFrame(A2))
    await flush()
    expect(h.joins).toHaveLength(1)
    join.end({ state: 'ended', detail: 'The call ended' })
    await flush()
    expect(h.states()).toContain('ended:meeting_ended')
    expect(h.joins).toHaveLength(2)
    expect(h.slot.attempt()).toEqual({ attemptId: A2, state: 'signing_in' })
    h.slot.handle(startFrame(A1))
    await flush()
    expect(h.joins).toHaveLength(2)
  })

  it('ignores the start, leave and chat the service sends again for work it already has', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    const lines: string[] = []
    join.chat = async (text) => void lines.push(text)
    h.slot.handle(startFrame(A1))
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: CHAT, text: 'hello' })
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: CHAT, text: 'hello' })
    await flush()
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    h.slot.handle(startFrame(A1))
    await h.slot.idle()
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    h.slot.handle(startFrame(A1))
    await flush()
    expect(h.joins).toHaveLength(1)
    expect(join.leaves).toBe(1)
    expect(lines).toEqual(['hello'])
    expect(h.frames('slot/chat/result')).toHaveLength(1)
    expect(h.states().filter((s) => s.startsWith('ended'))).toEqual(['ended:left'])
  })

  it('reports the end of a queued attempt that is told to leave before it started', async () => {
    const h = slotHarness()
    await inCall(h)
    h.slot.handle(startFrame(A2))
    h.slot.handle({ type: 'slot/leave', attemptId: A2, reason: 'left' })
    expect(h.frames('slot/state').at(-1)).toMatchObject({ attemptId: A2, state: 'ended', reason: 'left' })
  })
})

describe('a crash (§5.5, §12.7)', () => {
  it('reports a browser that died as slot/crashed, cleans the slot, and waits for the next start', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    join.end({ state: 'failed', reason: 'browser_lost', detail: 'the browser closed during the call' })
    await h.slot.idle()
    expect(h.frames('slot/crashed')).toEqual([
      { type: 'slot/crashed', attemptId: A1, what: 'browser', at: h.clock.now() }
    ])
    expect(h.states()).toEqual(['signing_in', 'joining', 'waiting', 'in_call'])
    expect(h.recordings[0]!.stopped).toBe(1)
    expect(h.uploads[0]!.finished).toBe(1)
    expect(h.closed).toEqual([A1])
    expect(h.sweeps()).toBe(1)
    h.slot.handle(startFrame(A2))
    await flush()
    expect(h.joins).toHaveLength(2)
    expect(h.joins[1]!.options.signIn?.ticket).toBe('tkt_0123456789abcdef')
  })

  it('reports a lost call before its file is stored, and joins the next one as a rejoin', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    expect(join.options.rejoin).toBeUndefined()
    const upload = h.uploads[0]!
    let store!: () => void
    upload.finish = () => new Promise((resolve) => (store = () => resolve(true)))
    join.end({ state: 'failed', reason: 'call_lost' })
    await flush()
    expect(h.states().at(-1)).toBe('failed:call_lost')
    store()
    await h.slot.idle()
    h.slot.handle({ ...startFrame(A2), clockOffsetMs: 60_000, part: 2 })
    await flush()
    expect(h.joins[1]!.options.rejoin).toBe(true)
  })

  it('leaves the call and reports a recorder that died as slot/crashed', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    h.recordings[0]!.hooks.onCrash('the capture exited (1)')
    await h.slot.idle()
    expect(join.leaves).toBe(1)
    expect(h.frames('slot/crashed')).toEqual([
      { type: 'slot/crashed', attemptId: A1, what: 'recorder', at: h.clock.now() }
    ])
    expect(h.states().at(-1)).toBe('in_call')
  })

  it('reports a sink that cannot be made as a recorder crash', async () => {
    const h = slotHarness({
      media: async () => {
        throw new Error('the PulseAudio server did not answer in time')
      }
    })
    h.slot.handle(startFrame())
    await h.slot.idle()
    expect(h.joins).toHaveLength(0)
    expect(h.frames('slot/crashed')).toMatchObject([{ attemptId: A1, what: 'recorder' }])
  })
})

describe('a meeting that is transcribed only (§7.5)', () => {
  const start = (attemptId = A1, more: Partial<ReturnType<typeof startFrame>> = {}) => ({
    ...startFrame(attemptId),
    record: 'none' as const,
    audio: { on: false, ons: 0 },
    ...more
  })
  const audio = (h: ReturnType<typeof slotHarness>) =>
    h.frames('slot/audio/switch').map(({ type: _, attemptId: _a, ...f }) => f)
  /** Puts the slot's next browser in the call; its lines go to `lines`. */
  async function enter(
    h: ReturnType<typeof slotHarness>,
    frame: ReturnType<typeof startFrame>,
    chat?: () => Promise<void>
  ) {
    h.slot.handle(frame)
    await flush()
    const join = h.joins.at(-1)!
    const lines: string[] = []
    join.chat = async (text) => {
      await chat?.()
      lines.push(text)
    }
    join.move('in_call')
    await flush()
    return { join, lines, sound: () => h.recordings.at(-1)!.hooks.sound(), upload: h.uploads.at(-1)! }
  }
  const off = async (): Promise<void> => {
    throw new MeetingChatError('chat_disabled', 'off')
  }

  it('keeps no sound and sends no file, and still sends its audio live and hears silence', async () => {
    const h = slotHarness()
    const { lines, sound, upload } = await enter(h, start())
    expect(lines).toEqual([startFrame().notices.none])
    expect(sound()).toBe(false)
    h.recordings[0]!.hooks.onChunk({
      seq: 1,
      startedAt: h.clock.now(),
      durationMs: 10_000,
      data: Buffer.from('ogg')
    })
    expect(h.frames('slot/audio')).toHaveLength(1)
    await h.advance(605_000, 5000)
    await h.slot.idle()
    expect(upload.begun).toBe(false)
    expect(audio(h)).toEqual([])
    expect(h.states().at(-1)).toBe('ended:silent')
  })

  it('keeps the sound from the start of a meeting that records audio, also when its line cannot be posted', async () => {
    const h = slotHarness()
    const { sound, upload } = await enter(h, startFrame(), off)
    expect(sound()).toBe(true)
    expect(upload.begun).toBe(true)
    expect(audio(h)).toEqual([{ on: true, by: 'join', at: 0 }])
  })

  it('turns audio on from a typed command once its line is seen, and off at once', async () => {
    const h = slotHarness()
    const { join, lines, sound, upload } = await enter(h, start())
    await h.advance(5000)
    join.options.onChatCommand!({ command: 'start_audio', at: h.clock.now(), place: 'popup' })
    expect(sound()).toBe(false)
    await flush()
    expect(sound()).toBe(true)
    expect(upload.begun).toBe(true)
    expect(join.seen).toEqual([AUDIO_LINES.on])
    await h.advance(3000)
    join.options.onChatCommand!({ command: 'stop_audio', at: h.clock.now(), place: 'popup' })
    expect(sound()).toBe(false)
    await flush()
    expect(lines.slice(1)).toEqual([AUDIO_LINES.on, AUDIO_LINES.off(false)])
    expect(audio(h)).toEqual([
      { on: true, by: 'chat', at: 5000 },
      { on: false, by: 'chat', at: 8000 }
    ])
  })

  it('takes the same from a spoken command, the agent and the console, by when it was asked for', async () => {
    const h = slotHarness()
    const { sound } = await enter(h, start())
    await h.advance(10_000)
    const turn = async (on: boolean, by: 'voice' | 'agent' | 'console', spokenAt?: number) => {
      h.slot.handle({ type: 'slot/audio/switch', attemptId: A1, on, by, ...(spokenAt ? { spokenAt } : {}) })
      await flush()
      return sound()
    }
    expect(await turn(true, 'voice', 7000)).toBe(true)
    expect(await turn(false, 'console')).toBe(false)
    // Said before the console's stop.
    expect(await turn(true, 'agent', 9000)).toBe(false)
    expect(await turn(true, 'agent', 11_000)).toBe(true)
  })

  it('keeps nothing after a crash and a restart in place when it was off, also when the service has not heard of the stop', async () => {
    const h = slotHarness()
    const first = await enter(h, startFrame())
    await h.advance(2000)
    first.join.options.onChatCommand!({ command: 'stop_all', at: h.clock.now(), place: 'popup' })
    h.recordings[0]!.hooks.onCrash('the capture exited (1)')
    await h.slot.idle()
    const again = {
      ...startFrame(A2),
      part: 2,
      clockOffsetMs: 60_000,
      audio: { on: true, ons: 0, tell: true as const, after: A1 }
    }
    const { lines, sound } = await enter(h, again)
    expect(sound()).toBe(false)
    expect(lines).toEqual([])
    expect(h.frames('slot/crashed')).toHaveLength(1)
  })

  it('goes on without a line after a restart in place when it was on', async () => {
    const h = slotHarness()
    await enter(h, startFrame())
    h.recordings[0]!.hooks.onCrash('the capture exited (1)')
    await h.slot.idle()
    const { lines, sound } = await enter(h, {
      ...startFrame(A2),
      part: 2,
      clockOffsetMs: 60_000,
      audio: { on: true, ons: 0, tell: true, after: A1 }
    })
    expect(sound()).toBe(true)
    expect(lines).toEqual([])
    expect(audio(h).at(-1)).toEqual({ on: true, by: 'join', at: 0 })
  })

  it('takes no memory of another call at the same link: that one was on, and this one, lost elsewhere, is off', async () => {
    const h = slotHarness()
    await enter(h, startFrame())
    h.recordings[0]!.hooks.onCrash('the capture exited (1)')
    await h.slot.idle()
    const other = '00000000-0000-4000-8000-0000000000ff'
    const { sound, upload } = await enter(h, {
      ...startFrame(A2),
      part: 2,
      clockOffsetMs: 60_000,
      record: 'none',
      audio: { on: false, ons: 0, after: other }
    })
    expect([sound(), upload.begun]).toEqual([false, false])
  })

  it.each([
    ['seen', undefined, [true, 'join']],
    ['not posted', off, [false, 'fault']]
  ])('after a restart elsewhere keeps the sound only once its line is seen: %s', async (_, chat, [on, by]) => {
    const h = slotHarness()
    const { sound, upload } = await enter(
      h,
      { ...startFrame(A2), part: 2, clockOffsetMs: 60_000, audio: { on: true, ons: 0, tell: true } },
      chat
    )
    expect(sound()).toBe(on)
    expect(upload.begun).toBe(on)
    expect(audio(h)).toMatchObject([{ on, by }])
  })
})

describe('chat (§12.4)', () => {
  it('posts a line and answers with its result', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    const lines: string[] = []
    join.chat = async (text) => void lines.push(text)
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: CHAT, text: 'hello' })
    await flush()
    join.chat = async () => {
      throw new MeetingChatError('chat_disabled', 'the host turned chat off')
    }
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: crypto.randomUUID(), text: 'again' })
    await flush()
    join.chat = async () => {
      throw new MeetingChatError('chat_failed', 'the meeting chat could not be opened')
    }
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: crypto.randomUUID(), text: 'again' })
    await flush()
    join.chat = async () => {
      throw new Error('page gone')
    }
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: crypto.randomUUID(), text: 'again' })
    h.slot.handle({ type: 'slot/chat', attemptId: A2, chatId: crypto.randomUUID(), text: 'elsewhere' })
    await flush()
    expect(lines).toEqual(['hello'])
    const results = h.frames('slot/chat/result') as Extract<NumberedFrame, { type: 'slot/chat/result' }>[]
    expect(results.map((f) => (f.code ? [f.ok, f.code] : [f.ok]))).toEqual([
      [true],
      [false, 'chat_disabled'],
      [false, 'failed'],
      [false, 'not_in_call'],
      [false, 'failed']
    ])
  })

  it('answers not_in_call before admission', async () => {
    const h = slotHarness()
    h.slot.handle(startFrame())
    await flush()
    h.slot.handle({ type: 'slot/chat', attemptId: A1, chatId: CHAT, text: 'hello' })
    await flush()
    expect(h.frames('slot/chat/result')).toEqual([
      { type: 'slot/chat/result', attemptId: A1, chatId: CHAT, ok: false, code: 'not_in_call' }
    ])
  })
})

describe('observations and the leave rules (§7.4)', () => {
  it('reports the panel and the level every 10 seconds and leaves after two minutes alone', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    await h.advance(10_000)
    expect(h.frames('slot/observation')).toEqual([
      {
        type: 'slot/observation',
        attemptId: A1,
        at: h.clock.now(),
        count: 3,
        participants: ['Ada', 'Grace', 'AgentConnect Notetaker'],
        levelDb: -30
      }
    ])
    join.name = 'Weekly planning'
    await h.advance(10_000)
    expect(h.frames('slot/observation').at(-1)).toMatchObject({ title: 'Weekly planning' })
    join.people = { count: 1, names: ['AgentConnect Notetaker'] }
    await h.advance(110_000)
    expect(join.leaves).toBe(0)
    await h.advance(20_000)
    await h.slot.idle()
    expect(join.leaves).toBe(1)
    expect(h.states().at(-1)).toBe('ended:alone')
  })

  it('keeps the bot in while sound is heard, and leaves after ten minutes of silence', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    join.people = { count: 1, names: ['AgentConnect Notetaker'] }
    const recording = h.recordings[0]!
    for (let i = 0; i < 18; i++) {
      recording.hooks.onLevel(h.clock.now(), -20)
      await h.advance(10_000)
    }
    expect(join.leaves).toBe(0)
    join.people = { count: null, names: null }
    await h.advance(600_000, 10_000)
    await h.slot.idle()
    expect(h.states().at(-1)).toBe('ended:silent')
    expect(h.frames('slot/observation').at(-1)).toMatchObject({ count: null, participants: null })
  })

  it('leaves at the maximum duration', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    const recording = h.recordings[0]!
    for (let t = 0; t < 4 * 3_600_000; t += 60_000) {
      recording.hooks.onLevel(h.clock.now(), -20)
      await h.advance(60_000, 10_000)
    }
    await h.slot.idle()
    expect(join.leaves).toBe(1)
    expect(h.states().at(-1)).toBe('ended:max_duration')
  })
})

describe('a rejoin and the joining line (§5.5, §6)', () => {
  it('posts the joining line once the first admission records, and not on a rejoin', async () => {
    const h = slotHarness()
    h.slot.handle(startFrame())
    await flush()
    const first = h.joins[0]!
    const posted: string[] = []
    first.chat = async (text) => void posted.push(text)
    first.signedIn()
    first.move('in_call')
    await flush()
    expect(posted).toEqual([startFrame().notices.audio])
    expect(h.recordings[0]!.started).toBe(1)
    expect(h.frames('slot/chat/result')).toEqual([])
    const second = slotHarness()
    second.slot.handle({ ...startFrame(), clockOffsetMs: 60_000, part: 2 })
    await flush()
    const rejoin = second.joins[0]!
    const lines: string[] = []
    rejoin.chat = async (text) => void lines.push(text)
    rejoin.signedIn()
    rejoin.move('in_call')
    await flush()
    expect(lines).toEqual([])
  })

  it('counts the duration cap from the first admission across a rejoin, time away included', async () => {
    const h = slotHarness()
    h.slot.handle({ ...startFrame(), clockOffsetMs: 4 * 3_600_000 - 30_000, part: 2 })
    await flush()
    const join = h.joins[0]!
    // Twenty seconds to sign in again and be admitted, then ten more in the call.
    await h.advance(20_000)
    join.signedIn()
    join.move('in_call')
    await flush()
    h.recordings[0]!.hooks.onLevel(h.clock.now(), -20)
    await h.advance(15_000)
    await h.slot.idle()
    expect(h.states().at(-1)).toBe('ended:max_duration')
  })

  it('never leaves alone on a stale count while a fresh panel read is pending', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    join.people = { count: 1, names: ['AgentConnect Notetaker'] }
    await h.advance(115_000, 5000)
    let answer: (read: typeof join.people) => void = () => undefined
    join.participants = () => new Promise((resolve) => (answer = resolve))
    await h.advance(30_000, 5000)
    expect(join.leaves).toBe(0)
    answer({ count: 3, names: ['Ada', 'Grace', 'AgentConnect Notetaker'] })
    await flush()
    expect(join.leaves).toBe(0)
    expect(h.states().at(-1)).toBe('in_call')
  })

  it('leaves for silence even while the page read never returns', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    join.participants = () => new Promise(() => undefined)
    await h.advance(600_000, 5000)
    await h.slot.idle()
    expect(h.states().at(-1)).toBe('ended:silent')
  })
})

describe('shutdown', () => {
  it('leaves the call and stores the file without reporting an end', async () => {
    const h = slotHarness()
    const join = await inCall(h)
    await h.slot.shutdown()
    expect(join.leaves).toBe(1)
    expect(h.uploads[0]!.finished).toBe(1)
    expect(h.states().at(-1)).toBe('in_call')
    expect(h.frames('slot/crashed')).toEqual([])
    h.slot.handle(startFrame(A2))
    expect(h.joins).toHaveLength(1)
  })
})

describe('utterances named from the captions (§7.2)', () => {
  const utteranceStart = () => {
    const start = startFrame(A1)
    return { ...start, limits: { ...start.limits, utteranceSilenceMs: 1500, utteranceMaxMs: 30_000 } }
  }
  const audio = (h: ReturnType<typeof slotHarness>) =>
    h.sent
      .filter((s) => s.frame.type === 'slot/audio')
      .map((s) => {
        const f = s.frame as Extract<NumberedFrame, { type: 'slot/audio' }>
        return [f.seq, f.startMs, f.speaker?.name ?? null]
      })

  it('cuts at pauses, turns captions on for names only, and sends each utterance in order once its captions settle or 3 s pass', async () => {
    const h = slotHarness()
    h.slot.handle(utteranceStart())
    await flush()
    const join = h.joins.at(-1)!
    join.signedIn()
    join.move('in_call')
    await flush()
    const recording = h.recordings[0]!
    expect(recording.hooks.utterances).toEqual({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 })
    expect(join.options.captionSilenceLeave).toBe(false)
    const t0 = h.clock.now()
    const iso = (ms: number) => new Date(t0 + ms).toISOString()
    recording.hooks.onChunk({ seq: 1, startedAt: t0 + 1000, durationMs: 4000, data: Buffer.from('ogg-1') })
    recording.hooks.onChunk({ seq: 2, startedAt: t0 + 6000, durationMs: 2000, data: Buffer.from('ogg-2') })
    // Nothing goes before the captions over it have settled.
    expect(audio(h)).toEqual([])
    join.options.onCaptions!({
      captions: [{ at: iso(1500), until: iso(4800), speaker: 'Ada', text: 'never kept' }],
      settledBefore: iso(5800)
    })
    expect(audio(h)).toEqual([[1, 1000, 'Ada']])
    // The second waits for captions that never come, then goes unnamed.
    await h.advance(2000, 500)
    expect(audio(h)).toHaveLength(1)
    await h.advance(1500, 500)
    expect(audio(h)).toEqual([
      [1, 1000, 'Ada'],
      [2, 6000, null]
    ])
    const frame = h.sent.find((s) => s.frame.type === 'slot/audio')!.frame
    expect(frame).toMatchObject({ source: 'mixed', speaker: { name: 'Ada', by: 'captions' } })
    expect(JSON.stringify(h.sent.map((s) => s.frame))).not.toContain('never kept')
  })

  it('sends what still waits when the attempt ends', async () => {
    const h = slotHarness()
    h.slot.handle(utteranceStart())
    await flush()
    const join = h.joins.at(-1)!
    join.signedIn()
    join.move('in_call')
    await flush()
    const t0 = h.clock.now()
    h.recordings[0]!.hooks.onChunk({ seq: 1, startedAt: t0, durationMs: 3000, data: Buffer.from('ogg-1') })
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(audio(h)).toEqual([[1, 0, null]])
    expect(h.events.indexOf('slot/audio')).toBeLessThan(h.events.indexOf('state:ended'))
  })
})

describe('speaker audio from the page (§7.2)', () => {
  const speakerStart = () => {
    const start = startFrame(A1)
    return {
      ...start,
      limits: { ...start.limits, utteranceSilenceMs: 1500, utteranceMaxMs: 30_000, speakerAudio: true }
    }
  }
  const pcm = (ms: number) => {
    const out = Buffer.alloc(ms * 32)
    for (let i = 0; i < ms * 16; i++) out.writeInt16LE(i % 2 ? 3277 : -3277, i * 2)
    return out.toString('base64')
  }
  const sync = (deviceId: string, name: string) => {
    // UserInfoListResponse { 2: { 2: { 2: UserInfo { 1: deviceId, 2: name } } } }, written by hand.
    const str = (no: number, value: Buffer) => Buffer.concat([Buffer.from([(no << 3) | 2, value.length]), value])
    const info = Buffer.concat([str(1, Buffer.from(deviceId)), str(2, Buffer.from(name))])
    return str(2, str(2, str(2, info))).toString('base64')
  }
  const collections = (streamId: string, deviceId: string) => {
    const str = (no: number, value: Buffer) => Buffer.concat([Buffer.from([(no << 3) | 2, value.length]), value])
    const output = Buffer.concat([str(4, Buffer.from(streamId)), str(6, Buffer.from(deviceId))])
    return deflateSync(str(1, str(2, str(3, str(2, output))))).toString('base64')
  }
  async function speaking(
    h: ReturnType<typeof slotHarness>,
    before: (join: ReturnType<typeof slotHarness>['joins'][number]) => void = () => undefined
  ) {
    h.slot.handle(speakerStart())
    await flush()
    const join = h.joins.at(-1)!
    before(join)
    join.signedIn()
    join.move('in_call')
    await flush()
    const drain = (...items: unknown[]) =>
      join.options.pageScripts![0]!.onDrain(JSON.stringify({ v: 1, tracks: 2, items }))
    return { join, drain, t0: h.clock.now() }
  }
  /** Meet's list with the bot and `people`, each as id:name, a share as id:name:presenter. */
  const meetList = (...people: string[]) => {
    const str = (no: number, value: Buffer) => {
      const tag = (no << 3) | 2
      return Buffer.concat([
        Buffer.from(tag < 128 ? [tag] : [(tag & 127) | 128, tag >> 7]),
        Buffer.from([value.length]),
        value
      ])
    }
    const user = (id: string, name: string, ...extra: Buffer[]) =>
      str(2, Buffer.concat([str(1, Buffer.from(id)), str(2, Buffer.from(name)), Buffer.from([4 << 3, 1]), ...extra]))
    const users = people.map((person) => {
      const [id, name, parent] = person.split(':') as [string, string, string?]
      return user(id, name, ...(parent ? [str(21, Buffer.from(parent))] : []))
    })
    return {
      k: 's',
      t: str(2, str(2, Buffer.concat([user('9', 'Notetaker', str(7, Buffer.from('x'))), ...users]))).toString('base64')
    }
  }

  const audioFrames = (h: ReturnType<typeof slotHarness>) =>
    h.sent
      .filter((s) => s.frame.type === 'slot/audio' || s.frame.type === 'slot/missed')
      .map((s) => {
        const f = s.frame as Extract<NumberedFrame, { type: 'slot/audio' | 'slot/missed' }>
        return [
          f.type,
          f.seq,
          f.startMs,
          f.durationMs,
          f.source,
          f.speaker ? `${f.speaker.name}/${f.speaker.by}` : null
        ]
      })

  it("registers the page script, sends each speaker's utterance with Meet's name, and names an unnamed one from the captions", async () => {
    const h = slotHarness()
    const { join, drain, t0 } = await speaking(h)
    const script = join.options.pageScripts![0]!
    expect(script.source).toContain('https://meet.google.com')
    expect(script.drain).toMatch(/^\(\(\) => \{ const d = window\["_[0-9a-f]{24}"\]/)
    expect(h.recordings[0]!.hooks.holdMs).toBe(60_000)
    expect(join.options.soundGone!()).toBe(false)
    script.onDrain(JSON.stringify({ v: 1, tracks: 0, items: [] }))
    expect(join.options.soundGone!()).toBe(true)
    drain({ k: 's', t: sync('dev/1', 'Ana') }, { k: 'c', b: collections('11', 'dev/1') })
    drain({ k: 'a', s: 'c11', at: t0 + 1000, p: pcm(900) }, { k: 'a', s: 'r1', at: t0 + 1200, p: pcm(600) })
    join.options.onCaptions!({
      captions: [
        { at: new Date(t0 + 1300).toISOString(), until: new Date(t0 + 1800).toISOString(), speaker: 'Bo', text: 'x' }
      ],
      settledBefore: new Date(t0 + 10_000).toISOString()
    })
    await h.advance(4000, 500)
    expect(audioFrames(h)).toEqual([
      ['slot/audio', 1, 1000, 900, 'speaker', 'Ana/meet'],
      ['slot/audio', 2, 1200, 600, 'speaker', 'Bo/captions']
    ])
    expect(h.sent.find((s) => s.frame.type === 'slot/audio')!.data!.toString()).toBe(`ogg:${900 * 32}`)
  })

  it('reports what others type, once each and on the clock of the attempt, only where the chat is kept (§8.2)', async () => {
    for (const keepChat of [true, false]) {
      const h = slotHarness()
      h.slot.handle({ ...speakerStart(), ...(keepChat ? { keepChat: true as const } : {}) })
      await flush()
      const join = h.joins.at(-1)!
      join.signedIn()
      join.move('in_call')
      await flush()
      const t0 = h.clock.now()
      const vint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...vint(Math.floor(n / 128))])
      const str = (no: number, value: Buffer | string) => {
        const body = Buffer.from(value)
        return Buffer.concat([Buffer.from([(no << 3) | 2, ...vint(body.length)]), body])
      }
      const num = (no: number, value: number) => Buffer.from([no << 3, ...vint(value)])
      const typed = (id: string, device: string, text: string, at: number) =>
        str(
          2,
          Buffer.concat([
            str(1, id),
            str(2, device),
            str(4, Buffer.concat([num(1, Math.floor(at / 1000)), num(2, (at % 1000) * 1e6)])),
            str(5, str(1, text)),
            str(8, str(1, 'Cy'))
          ])
        )
      const chat = (...sent: Buffer[]) => ({
        k: 'c',
        b: deflateSync(str(1, str(2, str(13, str(4, Buffer.concat(sent)))))).toString('base64')
      })
      const drain = (...items: unknown[]) =>
        join.options.pageScripts![0]!.onDrain(JSON.stringify({ v: 1, tracks: 2, items }))
      await h.advance(5000, 500)
      drain(meetList('dev/2:Bo'))
      const first = typed('msg/1', 'dev/2', 'hello', t0 + 3000)
      drain(chat(first, typed('msg/2', '9', 'mine', t0 + 3000)))
      // Sent again with a change, from before the bot was in, and from a clock that runs ahead.
      drain(chat(first, typed('msg/3', 'dev/7', 'early', t0 - 60_000), typed('msg/4', 'dev/7', 'late', t0 + 60_000)))
      expect(h.sent.map((s) => s.frame).filter((f) => f.type === 'slot/chat/message')).toEqual(
        keepChat
          ? [
              { messageId: 'msg/1', sender: 'Bo', text: 'hello', at: 3000 },
              { messageId: 'msg/3', sender: 'Cy', text: 'early', at: 0 },
              { messageId: 'msg/4', sender: 'Cy', text: 'late', at: 5000 }
            ].map((f) => expect.objectContaining(f))
          : []
      )
    }
  })

  it("counts who is in the call from Meet's list without the panel, and reads the panel once the list stops", async () => {
    const logs: { event: string; fields?: Record<string, unknown> }[] = []
    const logged = (event: string) => logs.filter((l) => l.event === event).map((l) => l.fields)
    const h = slotHarness({ log: (event, fields) => logs.push({ event, ...(fields ? { fields } : {}) }) })
    const { join, drain } = await speaking(h)
    let panelReads = 0
    join.participants = async () => (panelReads++, { count: 3, names: ['Ada', 'Grace', 'AgentConnect Notetaker'] })
    const str = (no: number, value: Buffer) => Buffer.concat([Buffer.from([(no << 3) | 2, value.length]), value])
    const user = (id: string, name: string, self = false) =>
      str(
        2,
        Buffer.concat([
          str(1, Buffer.from(id)),
          str(2, Buffer.from(name)),
          Buffer.from([4 << 3, 1]),
          ...(self ? [str(7, Buffer.from('x'))] : [])
        ])
      )
    const list = (...users: Buffer[]) => ({ k: 's', t: str(2, str(2, Buffer.concat(users))).toString('base64') })
    drain(list(user('dev/1', 'Ana'), user('dev/9', 'Notetaker', true)))
    await h.advance(10_000)
    expect(h.frames('slot/observation').at(-1)).toMatchObject({ count: 2, participants: ['Ana'] })
    expect(panelReads).toBe(0)
    // The marks and the chat are logged once each until they change.
    expect(logged('participant-marks')).toHaveLength(1)
    join.shownMarks = {
      panel: null,
      outside: { visitor: 1, notSignedIn: 0, bot: 0, warned: 0 },
      indicator: true,
      chat: null
    }
    await h.advance(20_000, 10_000)
    expect(logged('participant-marks')).toMatchObject([
      { list: { self: null, others: [{ people: 1 }] }, page: null },
      { page: { panel: null, outside: { visitor: 1 }, indicator: true } }
    ])
    expect(logged('chat-read')).toHaveLength(1)
    expect(panelReads).toBe(0)
    // No list call since: past 90 s the panel is asked.
    await h.advance(90_000, 10_000)
    expect(panelReads).toBeGreaterThan(0)
    expect(h.frames('slot/observation').at(-1)).toMatchObject({ count: 3 })
    // Alone by the list for two minutes, its calls going on.
    for (let i = 0; i < 13; i++) {
      drain(list(user('dev/9', 'Notetaker', true)))
      await h.advance(10_000)
    }
    await h.slot.idle()
    expect(h.states().at(-1)).toBe('ended:alone')
  })

  it('tells the service who is in the call, shares and speaks, when that changes and the service is there (§8.5)', async () => {
    let connected = true
    const h = slotHarness({ connected: () => connected })
    const { drain } = await speaking(h)
    const told = () => h.frames('slot/call').map(({ type: _, attemptId: _a, ...call }) => call)
    await h.advance(1000)
    expect(told()).toEqual([{ people: null, sharing: null, speaking: null, outsiders: 'unknown' }])
    drain(meetList('1:Ana', '2:Bo'), { k: 'c', b: collections('11', '1') })
    drain({ k: 'a', s: 'c11', at: h.clock.now(), p: pcm(900) })
    await h.advance(1000)
    expect(told().at(-1)).toEqual({
      people: ['Ana', 'Bo'],
      sharing: [],
      speaking: ['Ana'],
      outsiders: 'unknown'
    })
    connected = false
    await h.advance(5000, 1000)
    drain(meetList('1:Ana', '2:Bo', '3:Bo:2'))
    await h.advance(2000, 1000)
    expect(told()).toHaveLength(2)
    connected = true
    await h.advance(3000, 1000)
    expect(told().slice(2)).toEqual([{ people: ['Ana', 'Bo'], sharing: ['Bo'], speaking: [], outsiders: 'unknown' }])
  })

  it('posts the joining line again for people who join later, together and seldom, and records on when it cannot', async () => {
    const h = slotHarness()
    const posted: number[] = []
    let refuse = false
    const { join, drain, t0 } = await speaking(h, (join) => {
      join.chat = async (text) => {
        expect(text).toBe(startFrame().notices.audio)
        posted.push(h.clock.now())
        if (refuse) throw new MeetingChatError('chat_failed', 'the chat could not be opened')
      }
    })
    const seconds = () => posted.map((at) => Math.round((at - t0) / 1000))
    const list = (...people: string[]) => drain(meetList(...people))
    const minutes = async (n: number, ...people: string[]) => {
      for (let i = 0; i < n * 6; i++) {
        list(...people)
        h.recordings[0]!.hooks.onLevel(h.clock.now(), -20)
        await h.advance(10_000)
      }
    }
    await minutes(6, '1:Ana')
    // Ana leaves, comes back on another device and shares her screen: nobody new.
    await minutes(1)
    await minutes(6, '2:Ana', '3:Ana (Presentation):2')
    expect(seconds()).toEqual([0])
    // Bo and, 20 s later, Cy: one line, 30 s after Bo is first read.
    await minutes(1 / 3, '2:Ana', '4:Bo')
    await minutes(1, '2:Ana', '4:Bo', '5:Cy')
    expect(seconds()).toEqual([0, 820])
    // Di a minute later waits out the five minutes; the refused post is tried again after five more.
    refuse = true
    await minutes(5, '2:Ana', '4:Bo', '5:Cy', '6:Di')
    refuse = false
    await minutes(12, '2:Ana', '4:Bo', '5:Cy', '6:Di')
    expect(seconds()).toEqual([0, 820, 1120, 1420])
    expect(h.states().at(-1)).toBe('in_call')
    expect([h.recordings[0]!.stopped, join.leaves]).toEqual([0, 0])
  })

  it('logs load every 5 s in the first minute and every 10 s after, in numbers only, until the attempt ends', async () => {
    const logs: { at: number; fields: Record<string, unknown> }[] = []
    let used = 0
    const h = slotHarness({
      cpuStat: () => `usage_usec ${(used += 2_500_000)}\nnr_periods 0\nnr_throttled 0\nthrottled_usec 0\n`,
      log: (event, fields = {}) => {
        if (event === 'load') logs.push({ at: h.clock.now() - t0At, fields })
      }
    })
    let t0At = 0
    const { join, t0 } = await speaking(h)
    t0At = t0
    const page = (second: number) =>
      join.options.pageScripts![0]!.onDrain(
        JSON.stringify({
          v: 1,
          tracks: 1,
          items: [],
          stats: [
            { i: 0, at: second * 1000, received: second * 36_000, concealed: 0, removed: 0, inserted: 0 },
            { i: 'x' }
          ]
        })
      )
    for (let second = 0; second < 80; second++) {
      page(second)
      await h.advance(1000)
    }
    expect(logs.map((l) => l.at / 1000)).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80])
    expect(logs[1]!.fields).toEqual({
      attempt: A1,
      ms: 5000,
      cores: 0.5,
      periods: 0,
      throttled: 0,
      throttledMs: 0,
      audio: [{ i: 0, ms: 5000, played: 3750, concealed: 0, removed: 0, inserted: 0 }],
      sharing: null
    })
    join.end({ state: 'ended' })
    await h.slot.idle()
    await h.advance(30_000)
    expect(logs).toHaveLength(14)
  })

  it('posts nothing more while the list is unknown', async () => {
    const h = slotHarness()
    let posts = 0
    await speaking(h, (join) => (join.chat = async () => void posts++))
    // The panel names people, the page's list does not.
    await h.advance(15 * 60_000, 10_000)
    expect(posts).toBe(1)
  })

  it('keeps the place of an utterance it could not encode as slot/missed', async () => {
    const h = slotHarness()
    const { drain, t0 } = await speaking(h)
    h.failEncodes()
    drain({ k: 'a', s: 'c11', at: t0 + 500, p: pcm(800) })
    // Ended by the quiet after it, then the captions are waited for, which never come.
    await h.advance(7000, 500)
    expect(audioFrames(h)).toEqual([['slot/missed', 1, 500, 800, 'speaker', null]])
  })

  it('falls back to the mixed audio when the page script never answers', async () => {
    const h = slotHarness()
    await speaking(h)
    await h.advance(19_000)
    expect(h.recordings[0]!.released).toEqual([])
    await h.advance(2000)
    expect(h.recordings[0]!.released).toEqual([[]])
  })

  it('falls back to what the last utterances left uncovered when the sink has sound the speaker audio does not cover', async () => {
    const h = slotHarness()
    const { drain, t0 } = await speaking(h)
    const recording = h.recordings[0]!
    drain({ k: 'a', s: 'c11', at: t0 + 200, p: pcm(800) })
    // Ten seconds of sound in the sink, the first covered by the utterance: not yet enough to judge.
    for (let i = 1; i <= 10; i++) {
      await h.advance(1000)
      recording.hooks.onLevel(h.clock.now(), -20)
      // The script runs, and its tracks carry silence.
      drain()
    }
    await h.advance(1000)
    expect(recording.released).toEqual([])
    recording.hooks.onLevel(h.clock.now(), -20)
    await h.advance(1000)
    expect(recording.released).toEqual([[{ from: t0 + 200, to: t0 + 1000 }]])
    // What the page sends afterwards is not used.
    drain({ k: 'a', s: 'c11', at: h.clock.now(), p: pcm(800) })
    await h.advance(3000)
    expect(audioFrames(h)).toHaveLength(1)
  })

  it('adds the recorder of shared screens when the start asks for it, switched off, also where audio is off', async () => {
    const scripts = async (extra: Partial<ReturnType<typeof startFrame>>) => {
      const h = slotHarness()
      h.slot.handle({ ...speakerStart(), ...extra })
      await flush()
      const join = h.joins.at(-1)!
      join.signedIn()
      join.move('in_call')
      await flush()
      return { h, all: join.options.pageScripts! }
    }
    expect((await scripts({})).all).toHaveLength(1)
    expect((await scripts({ screen: { asked: false }, record: 'none' })).all).toHaveLength(2)
    const { h, all } = await scripts({ screen: { asked: false } })
    expect(all).toHaveLength(2)
    const [track] = [{ i: 0, type: 'screenshare', ssrc: 1, sources: [], w: 1920, h: 1080, bytes: 9 }]
    all[1]!.onDrain(JSON.stringify({ v: 1, items: [], tracks: [track] }))
    await h.advance(20_000, 1000)
    expect((all[1]!.drain as () => string)()).toContain('d([])')
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(h.states().at(-1)).toMatch(/^ended/)
  })

  // A chat message as Meet's channel carries it.
  const typed = (text: string, id = text) => {
    const field = (no: number, body: Buffer) => Buffer.concat([Buffer.from([(no << 3) | 2, body.length]), body])
    const sent = Buffer.concat([field(1, Buffer.from(id)), field(5, field(1, Buffer.from(text)))])
    const message = field(1, field(2, field(13, field(4, field(2, sent)))))
    return { k: 'c', b: deflateSync(message).toString('base64') }
  }
  const screenNotice = startFrame().notices.both
  const idleFfmpeg = () => {
    let kill = (): void => undefined
    const exited = new Promise<null>((resolve) => (kill = () => resolve(null)))
    return { stdin: new PassThrough().resume(), stdout: new PassThrough(), exited, kill }
  }
  async function screensCall(extra: Partial<ReturnType<typeof startFrame>>, chat?: (text: string) => Promise<void>) {
    const logs: { event: string; fields?: Record<string, unknown> }[] = []
    const h = slotHarness({
      log: (event, fields) => logs.push({ event, ...(fields ? { fields } : {}) }),
      // The machine that runs the tests may be busy or have no ffmpeg, which would end the video.
      screens: { memory: () => 0.4, disk: async () => 5 * 1024 ** 3, ffmpeg: idleFfmpeg }
    })
    h.slot.handle({ ...speakerStart(), ...extra })
    await flush()
    const join = h.joins.at(-1)!
    const lines: string[] = []
    join.chat = chat ?? (async (text) => void lines.push(text))
    join.signedIn()
    join.move('in_call')
    await flush()
    const [speakers] = join.options.pageScripts!
    const say = async (...items: unknown[]) => {
      speakers!.onDrain(JSON.stringify({ v: 1, tracks: 1, items }))
      await flush()
    }
    return {
      h,
      join,
      lines,
      logs,
      say,
      turns: () => h.frames('slot/screen').map(({ type: _, attemptId: _a, ...f }) => f)
    }
  }

  it('starts with shared screens when the join asked for them, once the line that says so is posted (§7.6)', async () => {
    const screen = { asked: false, ons: 0 }
    const { h, join, lines, say, turns } = await screensCall({ record: 'screen', screen })
    expect(lines).toEqual([screenNotice])
    expect(join.seen).toEqual([screenNotice])
    expect(turns()).toEqual([{ on: true, by: 'join' }])
    await say(typed('stop video'))
    expect(turns().at(-1)).toEqual({ on: false, by: 'chat' })
    // Said while the video was still on, so it does not undo the typed stop.
    await h.advance(1000)
    h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by: 'voice', spokenAt: 0 })
    await flush()
    expect(turns()).toHaveLength(2)
    h.slot.handle({ type: 'slot/screen', attemptId: A2, on: true, by: 'console' })
    h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by: 'voice', spokenAt: 900 })
    await flush()
    expect(turns().at(-1)).toEqual({ on: true, by: 'voice' })
    // The agent's start for somebody who asked before a later stop comes too late, and one for the same wish changes nothing.
    await h.advance(1000)
    await say(typed('stop video', 'second'))
    h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by: 'agent', spokenAt: 1500 })
    await flush()
    expect(turns().at(-1)).toEqual({ on: false, by: 'chat' })
    await h.advance(1000)
    const posted = lines.length
    for (const by of ['voice', 'agent'] as const)
      h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by, spokenAt: 2500 })
    await flush()
    expect(turns().at(-1)).toEqual({ on: true, by: 'voice' })
    expect(lines).toHaveLength(posted + 1)
  })

  it('says one line when the agent is asked while a share is on, and one more only for a new share', async () => {
    const { h, join, lines, logs, say } = await screensCall({
      record: 'screen',
      screen: { asked: false, ons: 0 }
    })
    await say(typed('stop video'))
    const [, screens] = join.options.pageScripts!
    const pass = async (track: number, ...people: string[]) => {
      for (let i = 0; i < 5; i++) {
        await say(meetList(...people))
        const shown = {
          i: track,
          type: 'screenshare',
          ssrc: track,
          sources: [],
          w: 1920,
          h: 1080,
          bytes: h.clock.now()
        }
        screens!.onDrain(JSON.stringify({ v: 1, items: [], tracks: [shown] }))
        await h.advance(1000)
      }
    }
    await pass(1, '1:Ana', '2:Bo', '3:Bo:2')
    const before = lines.length
    h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by: 'agent', spokenAt: 4000 })
    await flush()
    await pass(1, '1:Ana', '2:Bo', '3:Bo:2')
    expect(lines.slice(before)).toEqual([SCREEN_LINES.on])
    expect(logs.some((l) => l.event === 'screen-announced')).toBe(false)
    await pass(1, '1:Ana', '2:Bo')
    await pass(2, '1:Ana', '2:Bo', '4:Ana:1')
    expect(lines.slice(before)).toEqual([SCREEN_LINES.on, SCREEN_LINES.share('Ana')])
  })

  it('obeys a stop that only the page showed, and says where a command came that the channel has in another form', async () => {
    const { h, join, logs, say, turns } = await screensCall({
      record: 'screen',
      screen: { asked: false }
    })
    const elsewhere = Buffer.concat([Buffer.from([(9 << 3) | 2, 10]), Buffer.from('stop video')])
    await say({ k: 'c', b: deflateSync(elsewhere).toString('base64') })
    expect(turns()).toHaveLength(1)
    expect(logs.filter((l) => l.event === 'chat-command-elsewhere')).toMatchObject([{ fields: { path: '9' } }])
    await h.advance(1000)
    join.options.onChatCommand!({ command: 'stop_video', at: h.clock.now(), place: 'popup' })
    await flush()
    expect(turns().at(-1)).toEqual({ on: false, by: 'chat' })
  })

  it('records audio alone when the line for shared screens cannot be posted', async () => {
    const { h, turns } = await screensCall({ record: 'screen', screen: { asked: false } }, async () => {
      throw new MeetingChatError('chat_disabled', 'off')
    })
    expect(turns()).toEqual([])
    expect(h.recordings[0]!.started).toBe(1)
    expect(h.states().at(-1)).toBe('in_call')
  })

  it('says after a restart that the video stopped, and leaves it off', async () => {
    const screen = { asked: true, ons: 1, stopped: true }
    const { lines, turns } = await screensCall({ record: 'screen', screen, part: 2, clockOffsetMs: 60_000 })
    expect(lines).toEqual([SCREEN_LINES.fault(true)])
    expect(turns()).toEqual([{ on: false, by: 'fault', reason: 'restart' }])
  })

  it('leaves the commands for shared screens alone where those may not be recorded, and takes the ones for audio', async () => {
    const { h, lines, say, turns } = await screensCall({})
    await say(typed('start video'))
    expect(lines).toHaveLength(1)
    await say(typed('stop recording'))
    expect(turns()).toEqual([])
    expect(lines.slice(1)).toEqual([AUDIO_LINES.off(false)])
    expect(h.recordings[0]!.hooks.sound()).toBe(false)
  })

  it('records shared screens in a meeting without audio, and says for each switch what still goes on', async () => {
    const none = { record: 'none' as const, audio: { on: false, ons: 0 }, screen: { asked: false, ons: 0 } }
    const { h, lines, say, turns } = await screensCall(none)
    const { notices } = startFrame()
    await h.advance(1000)
    await say(typed('start video'))
    expect(turns()).toEqual([{ on: true, by: 'chat' }])
    expect(h.uploads[0]!.begun).toBe(false)
    await h.advance(1000)
    await say(typed('start audio'))
    await h.advance(1000)
    await say(typed('stop audio'))
    await h.advance(1000)
    await say(typed('stop video'))
    expect(lines).toEqual([
      notices.none,
      SCREEN_LINES.on,
      AUDIO_LINES.on,
      AUDIO_LINES.off(true),
      SCREEN_LINES.off(false)
    ])
  })

  it('sends a silent audio file once the first video is stored, also when that is after the call', async () => {
    const stored: number[] = []
    const h = slotHarness({
      screens: { memory: () => 0.4, disk: async () => 5 * 1024 ** 3, ffmpeg: (args) => new FakeFfmpeg(args) },
      uploadVideo: async (_id, n) => {
        // Nothing of the audio is sent before the service has something recorded.
        expect(h.uploads[0]!.begun).toBe(false)
        stored.push(n)
        return true
      }
    })
    h.slot.handle({ ...speakerStart(), record: 'none', audio: { on: false, ons: 0 }, screen: { asked: false, ons: 0 } })
    await flush()
    const join = h.joins.at(-1)!
    join.move('in_call')
    await flush()
    const [speakers, screens] = join.options.pageScripts!
    h.slot.handle({ type: 'slot/screen', attemptId: A1, on: true, by: 'console' })
    await flush()
    const page = async (...items: unknown[]) => {
      speakers!.onDrain(JSON.stringify({ v: 1, tracks: 1, items: [meetList('1:Ana', '2:Ana:1')] }))
      const track = { i: 1, type: 'screenshare', ssrc: 1, sources: [], w: 1920, h: 1080, bytes: h.clock.now() }
      screens!.onDrain(JSON.stringify({ v: 1, items, tracks: [track] }))
      await h.advance(1000)
    }
    for (let i = 0; i < 5; i++) await page()
    await page({ k: 'start', rec: 1, at: h.clock.now() }, { k: 'data', rec: 1, b: 'AAAA' })
    expect(stored).toEqual([])
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(stored).toEqual([1])
    expect(h.uploads[0]).toMatchObject({ begun: true, finished: 1 })
  })

  it('stops both with one line, from the chat and from a spoken command', async () => {
    const { h, lines, say, turns } = await screensCall({ record: 'screen', screen: { asked: false, ons: 0 } })
    await h.advance(1000)
    await say(typed('stop recording'))
    expect(turns().at(-1)).toEqual({ on: false, by: 'chat' })
    expect(h.recordings[0]!.hooks.sound()).toBe(false)
    expect(lines.slice(1)).toEqual([AUDIO_LINES.both])
    // With none on it says nothing.
    await h.advance(1000)
    await say(typed('stop recording', 'again'))
    expect(lines).toHaveLength(2)
    await h.advance(1000)
    await say(typed('start audio'), typed('start video'))
    await h.advance(1000)
    h.slot.handle({ type: 'slot/audio/switch', attemptId: A1, on: false, by: 'voice', spokenAt: 3500, screens: true })
    await flush()
    expect(lines.at(-1)).toBe(AUDIO_LINES.both)
    expect(turns().at(-1)).toEqual({ on: false, by: 'voice' })
  })

  it('sends the utterances still in progress when the attempt ends', async () => {
    const h = slotHarness()
    const { drain, t0 } = await speaking(h)
    drain({ k: 'a', s: 'r0', at: t0 + 100, p: pcm(700) })
    h.slot.handle({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await h.slot.idle()
    expect(audioFrames(h)).toEqual([['slot/audio', 1, 100, 700, 'speaker', null]])
    expect(h.events.indexOf('slot/audio')).toBeLessThan(h.events.indexOf('state:ended'))
  })
})
