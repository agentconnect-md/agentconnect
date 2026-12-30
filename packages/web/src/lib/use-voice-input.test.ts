import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  VOICE_CUT_BYTES,
  VOICE_PAUSE_MS,
  VOICE_QUEUE_MAX,
  VOICE_RECORDING_MAX_MS,
  VOICE_SEGMENT_MAX_MS,
  VOICE_SEGMENT_MIN_MS,
  VOICE_STALL_MS,
  VoiceInput,
  voiceBar,
  type VoiceEnv,
  type VoiceRecorder
} from './use-voice-input'
import { WEBCHAT_VOICE_MAX_BYTES, type VoiceClip, type VoiceOutcome } from './webchat-voice'

// Each recorder ends its file with its own number, so a clip names the segment it was cut from.
class FakeRecorder implements VoiceRecorder {
  mimeType = 'audio/webm;codecs=opus'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  stopped = false
  constructor(private readonly index: number) {}
  start(): void {}
  stop(): void {
    // As the browser's recorder does: one that has stopped refuses a second stop.
    if (this.stopped) throw new DOMException('the recorder is inactive', 'InvalidStateError')
    this.stopped = true
    queueMicrotask(() => {
      this.feed(new Uint8Array([this.index]))
      this.onstop?.()
    })
  }
  /** The microphone went away: the browser stops the recorder by itself, with its last data and one stop event. */
  disconnect(): void {
    this.stopped = true
    this.feed(new Uint8Array([this.index]))
    this.onstop?.()
  }
  feed(bytes: Uint8Array<ArrayBuffer>): void {
    this.ondataavailable?.({ data: new Blob([bytes]) })
  }
}

const segmentOf = (clip: VoiceClip): number => atob(clip.data).charCodeAt(atob(clip.data).length - 1)
// The recorder's stop, the blob read and the promise chain behind them settle over a few real turns.
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(
  options: { seen?: boolean; answer?: VoiceOutcome; stream?: () => Promise<never>; flight?: VoiceEnv['flight'] } = {}
) {
  const recorders: FakeRecorder[] = []
  const track = { stop: vi.fn() }
  const meterClose = vi.fn()
  const state = {
    level: 0,
    seen: options.seen ?? true,
    isHidden: false,
    hidden: undefined as (() => void) | undefined
  }
  const env: VoiceEnv = {
    flight: options.flight ?? { current: Promise.resolve() },
    getStream: options.stream ?? (async () => ({ getTracks: () => [track] })),
    recorder: () => {
      const recorder = new FakeRecorder(recorders.length + 1)
      recorders.push(recorder)
      return recorder
    },
    meter: () => ({ attach: () => undefined, level: () => state.level, close: meterClose }),
    hidden: () => state.isHidden,
    onHidden: (listener) => {
      state.hidden = listener
      return () => (state.hidden = undefined)
    },
    noticeSeen: () => state.seen,
    markNoticeSeen: () => (state.seen = true)
  }
  const calls: Array<{ clip: VoiceClip; answer: (outcome: VoiceOutcome) => void }> = []
  const inserted: string[] = []
  const onUnavailable = vi.fn()
  const voice = new VoiceInput(env)
  voice.bind({
    transcribe: (clip) =>
      options.answer
        ? Promise.resolve(options.answer)
        : new Promise((resolve) => calls.push({ clip, answer: resolve })),
    insert: (text) => inserted.push(text),
    onUnavailable
  })
  const pass = async (ms: number, level: number): Promise<void> => {
    state.level = level
    vi.advanceTimersByTime(ms)
    await flush()
  }
  return {
    voice,
    env,
    recorders,
    track,
    meterClose,
    calls,
    inserted,
    onUnavailable,
    state,
    speak: (ms: number) => pass(ms, 0.05),
    quiet: (ms: number) => pass(ms, 0),
    /** One phrase and the pause that ends it. */
    phrase: async () => {
      await pass(VOICE_SEGMENT_MIN_MS, 0.05)
      await pass(VOICE_PAUSE_MS, 0)
    },
    begin: async () => {
      voice.start()
      await flush()
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the level the waveform draws', () => {
  it('is a dot below the speech threshold and a taller bar the louder the speech', () => {
    expect(voiceBar(0)).toBe(0)
    expect(voiceBar(0.009)).toBe(0)
    expect(voiceBar(Number.NaN)).toBe(0)
    expect(voiceBar(0.01)).toBe(0.15)
    expect(voiceBar(0.05)).toBeGreaterThan(voiceBar(0.02))
    expect(voiceBar(1)).toBe(1)
  })

  it('gives the loudest reading since it was last asked, and nothing with no recording', async () => {
    const t = setup()
    expect(t.voice.level()).toBe(0)
    await t.begin()
    await t.speak(100)
    await t.quiet(100)
    expect(t.voice.level()).toBe(0.05)
    await t.quiet(100)
    expect(t.voice.level()).toBe(0)
    t.voice.cancel()
    expect(t.voice.level()).toBe(0)
  })
})

describe('cutting a recording into segments', () => {
  it('cuts at a pause and sends the segment that ended there', async () => {
    const t = setup()
    await t.begin()
    expect(t.voice.getSnapshot().state).toBe('recording')
    await t.speak(2_000)
    expect(t.recorders).toHaveLength(1)
    await t.quiet(VOICE_PAUSE_MS)
    expect(t.recorders).toHaveLength(2)
    expect(t.recorders[0]!.stopped).toBe(true)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.clip.mimeType).toBe('audio/webm')
    expect(segmentOf(t.calls[0]!.clip)).toBe(1)
  })

  it('does not cut at a pause before the segment holds the minimum', async () => {
    const t = setup()
    await t.begin()
    await t.speak(500)
    await t.quiet(VOICE_PAUSE_MS + 100)
    expect(t.recorders).toHaveLength(1)
    await t.quiet(VOICE_SEGMENT_MIN_MS - 500 - VOICE_PAUSE_MS - 100)
    expect(t.recorders).toHaveLength(2)
  })

  it('cuts speech with no pause at the time limit', async () => {
    const t = setup()
    await t.begin()
    await t.speak(VOICE_SEGMENT_MAX_MS - 100)
    expect(t.recorders).toHaveLength(1)
    await t.speak(100)
    expect(t.recorders).toHaveLength(2)
    expect(t.calls).toHaveLength(1)
  })

  it('cuts when the bytes handed over reach the budget less its headroom', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    t.recorders[0]!.feed(new Uint8Array(VOICE_CUT_BYTES - 1))
    expect(t.recorders).toHaveLength(1)
    t.recorders[0]!.feed(new Uint8Array(1))
    expect(t.recorders).toHaveLength(2)
    await flush()
    expect(t.calls).toHaveLength(1)
  })

  it('drops a segment in which nobody spoke', async () => {
    const t = setup()
    await t.begin()
    await t.quiet(VOICE_SEGMENT_MIN_MS)
    expect(t.recorders).toHaveLength(2)
    expect(t.calls).toHaveLength(0)
    expect(t.voice.getSnapshot().pending).toBe(0)
  })

  it('drops a segment over the byte budget alone and goes on with the one behind it', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    t.recorders[0]!.feed(new Uint8Array(WEBCHAT_VOICE_MAX_BYTES + 1))
    await t.phrase()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'recording', note: 'too-long' })
    expect(t.calls).toHaveLength(1)
    expect(segmentOf(t.calls[0]!.clip)).toBe(2)
  })
})

describe('the queue', () => {
  it('sends one segment at a time and inserts the answers in the order they were cut', async () => {
    const t = setup()
    await t.begin()
    await t.phrase()
    await t.phrase()
    expect(t.calls).toHaveLength(1)
    expect(t.voice.getSnapshot().pending).toBe(2)
    t.calls[0]!.answer({ ok: true, text: 'first' })
    await flush()
    expect(t.calls).toHaveLength(2)
    expect(segmentOf(t.calls[1]!.clip)).toBe(2)
    t.calls[1]!.answer({ ok: true, text: 'second' })
    await flush()
    expect(t.inserted).toEqual(['first', 'second'])
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'recording', pending: 0 })
  })

  it('stops the recording when more than the limit wait unsent', async () => {
    const t = setup()
    await t.begin()
    for (let i = 0; i < VOICE_QUEUE_MAX + 1; i++) await t.phrase()
    expect(t.voice.getSnapshot().state).toBe('recording')
    await t.phrase()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'finishing', note: 'behind' })
    expect(t.track.stop).toHaveBeenCalled()
  })

  it('stops by itself at the recording limit', async () => {
    const t = setup({ answer: { ok: true, text: 'x' } })
    await t.begin()
    for (let at = 0; at < VOICE_RECORDING_MAX_MS; at += VOICE_SEGMENT_MAX_MS) await t.speak(VOICE_SEGMENT_MAX_MS)
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'limit' })
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.inserted.length).toBe(VOICE_RECORDING_MAX_MS / VOICE_SEGMENT_MAX_MS)
  })
})

describe('ending a recording', () => {
  it('Stop sends the segment in progress and waits for the queue', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    t.voice.stop()
    await flush()
    expect(t.voice.getSnapshot().state).toBe('finishing')
    expect(t.voice.isOpen()).toBe(true)
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.meterClose).toHaveBeenCalled()
    t.calls[0]!.answer({ ok: true, text: 'last words' })
    await flush()
    expect(t.inserted).toEqual(['last words'])
    expect(t.voice.getSnapshot().state).toBe('idle')
    expect(t.voice.isOpen()).toBe(false)
  })

  it('Send over a recording ends it and says a send waits until the queue is text', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    t.voice.sendAfter()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'finishing', sendAfter: true })
    expect(t.track.stop).toHaveBeenCalled()
    t.calls[0]!.answer({ ok: true, text: 'last words' })
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', sendAfter: true })
    t.voice.sent()
    expect(t.voice.getSnapshot().sendAfter).toBe(false)
  })

  it('a waiting send is forgotten by Esc and by a failure, and is not taken outside a recording', async () => {
    const t = setup()
    t.voice.sendAfter()
    expect(t.voice.getSnapshot().sendAfter).toBe(false)
    await t.begin()
    await t.speak(1_000)
    t.voice.sendAfter()
    t.voice.cancel()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', sendAfter: false })

    await t.begin()
    await t.speak(1_000)
    t.voice.sendAfter()
    await flush()
    t.calls.at(-1)!.answer({ ok: false, reason: 'failed' })
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'error', retry: true, sendAfter: false })
  })

  it('a waiting send is forgotten when a segment behind it is dropped for its size', async () => {
    const t = setup()
    await t.begin()
    await t.phrase()
    await t.speak(1_000)
    t.recorders[1]!.feed(new Uint8Array(WEBCHAT_VOICE_MAX_BYTES + 1))
    await flush()
    t.voice.sendAfter()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'finishing', sendAfter: true })
    t.calls[0]!.answer({ ok: true, text: 'first words' })
    await flush()
    expect(t.inserted).toEqual(['first words'])
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'too-long', sendAfter: false })
  })

  it('Esc drops the queue, ignores the late answer and holds the next recording behind it', async () => {
    const t = setup()
    await t.begin()
    await t.phrase()
    await t.phrase()
    await t.speak(500)
    t.voice.cancel()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', pending: 0 })
    expect(t.voice.isOpen()).toBe(false)
    expect(t.track.stop).toHaveBeenCalled()

    await t.begin()
    await t.phrase()
    // The call already at the provider cannot be recalled, and the daemon serves one at a time.
    expect(t.calls).toHaveLength(1)
    t.calls[0]!.answer({ ok: true, text: 'discarded' })
    await flush()
    expect(t.inserted).toEqual([])
    expect(t.calls).toHaveLength(2)
    t.calls[1]!.answer({ ok: true, text: 'kept' })
    await flush()
    expect(t.inserted).toEqual(['kept'])
  })

  it('goes on recording behind another tab, and nothing watches the page once it has begun', async () => {
    const t = setup()
    await t.begin()
    expect(t.state.hidden).toBeUndefined()
    t.state.isHidden = true
    await t.speak(1_000)
    expect(t.voice.getSnapshot().state).toBe('recording')
    expect(t.track.stop).not.toHaveBeenCalled()
  })

  it('cuts at the time limit alone and sends every segment while a background page slows its timer', async () => {
    const t = setup()
    await t.begin()
    t.state.isHidden = true
    // One reading a second, each of them quiet: no pause can be found, and silence cannot be told from speech.
    for (let second = 0; second < 14; second++) {
      vi.setSystemTime(Date.now() + 1_000 - 20)
      await t.quiet(20)
    }
    expect(t.recorders).toHaveLength(1)
    vi.setSystemTime(Date.now() + 1_000 - 20)
    await t.quiet(20)
    expect(t.recorders).toHaveLength(2)
    expect(t.calls).toHaveLength(1)
    expect(t.voice.getSnapshot().state).toBe('recording')
  })

  it('sends no silence for a reading that comes late on a visible page', async () => {
    const t = setup()
    await t.begin()
    // A busy page: one reading 300 ms late, and nothing said before or after it.
    await t.quiet(500)
    vi.setSystemTime(Date.now() + 300 - 20)
    await t.quiet(20)
    await t.quiet(VOICE_SEGMENT_MIN_MS)
    expect(t.recorders.length).toBeGreaterThan(1)
    expect(t.calls).toHaveLength(0)
  })

  it('goes on in a new segment when a paused page comes back', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    vi.setSystemTime(Date.now() + VOICE_STALL_MS)
    await t.quiet(20)
    expect(t.voice.getSnapshot().state).toBe('recording')
    expect(t.recorders).toHaveLength(2)
    expect(t.calls).toHaveLength(1)
    expect(t.track.stop).not.toHaveBeenCalled()
  })

  it('sends the segment across a pause when its size cuts it before the late reading comes', async () => {
    const t = setup()
    await t.begin()
    await t.quiet(1_000)
    vi.setSystemTime(Date.now() + 5_000)
    t.recorders[0]!.feed(new Uint8Array(VOICE_CUT_BYTES))
    await flush()
    expect(t.calls).toHaveLength(1)
    // The late reading finds a segment that has missed nothing, and leaves it alone.
    await t.quiet(20)
    expect(t.recorders).toHaveLength(2)
    expect(t.calls).toHaveLength(1)
    expect(t.voice.getSnapshot().state).toBe('recording')
  })

  it('sends the segment across a pause when Stop comes before the late reading', async () => {
    const t = setup()
    await t.begin()
    await t.quiet(1_000)
    vi.setSystemTime(Date.now() + 5_000)
    t.voice.stop()
    await flush()
    expect(t.calls).toHaveLength(1)
  })

  it('keeps why the recording ended when a part of it is then left out', async () => {
    const t = setup({ answer: { ok: true, text: 'kept' } })
    await t.begin()
    await t.speak(1_000)
    t.recorders[0]!.feed(new Uint8Array(WEBCHAT_VOICE_MAX_BYTES + 1))
    vi.setSystemTime(Date.now() + VOICE_RECORDING_MAX_MS)
    await t.quiet(20)
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'limit' })
  })

  it('ends at the limit when a paused page comes back after it', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    vi.setSystemTime(Date.now() + VOICE_RECORDING_MAX_MS)
    await t.quiet(20)
    expect(t.voice.getSnapshot()).toMatchObject({ note: 'limit' })
    expect(t.track.stop).toHaveBeenCalled()
  })

  it('does not start recording when the page is hidden while the microphone is being asked for', async () => {
    const t = setup()
    t.voice.start()
    expect(t.voice.getSnapshot().state).toBe('requesting')
    t.state.hidden?.()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'hidden' })
    await flush()
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.recorders).toHaveLength(0)
    expect(t.voice.getSnapshot().state).toBe('idle')
    // Nothing watches a page that is not recording.
    expect(t.state.hidden).toBeUndefined()
  })

  it('does not start recording when the microphone arrives on a page that is already hidden', async () => {
    const t = setup()
    t.state.isHidden = true
    await t.begin()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'hidden' })
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.meterClose).toHaveBeenCalled()
    expect(t.recorders).toHaveLength(0)
  })

  it('ends the recording and still sends what was said when the microphone goes away', async () => {
    const t = setup()
    await t.begin()
    await t.speak(1_000)
    t.recorders[0]!.disconnect()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'finishing', note: 'lost' })
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.recorders).toHaveLength(1)
    expect(t.calls).toHaveLength(1)
    t.calls[0]!.answer({ ok: true, text: 'before it went' })
    await flush()
    expect(t.inserted).toEqual(['before it went'])
    expect(t.voice.getSnapshot().state).toBe('idle')
    expect(t.voice.isOpen()).toBe(false)
  })

  it('leaves Send free when the microphone goes away before anything was said', async () => {
    const t = setup()
    await t.begin()
    await t.quiet(500)
    t.recorders[0]!.disconnect()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', note: 'lost', pending: 0 })
    expect(t.voice.isOpen()).toBe(false)
    expect(t.calls).toHaveLength(0)
    // A recording started afterwards drains its own queue.
    await t.begin()
    await t.phrase()
    expect(t.calls).toHaveLength(1)
    t.voice.reset()
  })

  it('releases the microphone when it arrives after the request was cancelled', async () => {
    const t = setup()
    t.voice.start()
    t.voice.cancel()
    await flush()
    expect(t.voice.getSnapshot().state).toBe('idle')
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.recorders).toHaveLength(0)
  })

  it('lets one recording run on a page', async () => {
    const first = setup()
    const second = setup()
    await first.begin()
    await first.speak(1_000)
    await second.begin()
    expect(first.voice.getSnapshot().state).toBe('finishing')
    expect(first.track.stop).toHaveBeenCalled()
    expect(second.voice.getSnapshot().state).toBe('recording')
    second.voice.reset()
  })
})

describe('a segment that fails', () => {
  async function failing() {
    const t = setup()
    await t.begin()
    await t.phrase()
    await t.phrase()
    await t.speak(500)
    t.calls[0]!.answer({ ok: false, reason: 'failed' })
    await flush()
    return t
  }

  it('stops the recording and keeps the failed segment, the queue and the segment in progress for Retry', async () => {
    const t = await failing()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'error', error: 'failed', retry: true, pending: 3 })
    expect(t.voice.isOpen()).toBe(false)
    expect(t.track.stop).toHaveBeenCalled()

    t.voice.retry()
    await flush()
    expect(t.voice.getSnapshot().state).toBe('finishing')
    expect(t.calls.map((call) => segmentOf(call.clip))).toEqual([1, 1])
    t.calls[1]!.answer({ ok: true, text: 'one' })
    await flush()
    t.calls[2]!.answer({ ok: true, text: 'two' })
    await flush()
    t.calls[3]!.answer({ ok: true, text: 'three' })
    await flush()
    expect(t.inserted).toEqual(['one', 'two', 'three'])
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', pending: 0 })
  })

  it('withdraws Retry and releases its audio when the draft is sent', async () => {
    const t = await failing()
    t.voice.withdraw()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', retry: false, pending: 0 })
    t.voice.retry()
    await flush()
    expect(t.calls).toHaveLength(1)
  })

  it('withdraws Retry when the conversation or the thread changes', async () => {
    const t = await failing()
    t.voice.reset()
    t.voice.retry()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', retry: false, pending: 0 })
    expect(t.calls).toHaveLength(1)
  })

  it('withdraws Retry when a new recording starts', async () => {
    const t = await failing()
    await t.begin()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'recording', retry: false, pending: 0 })
    await t.phrase()
    expect(t.calls.map((call) => segmentOf(call.clip))).toEqual([1, 4])
  })

  it.each(['refused', 'limited', 'unavailable'] as const)(
    'stops the recording with no Retry on %s and discards what was held',
    async (reason) => {
      const t = setup()
      await t.begin()
      await t.phrase()
      await t.phrase()
      t.calls[0]!.answer({ ok: false, reason })
      await flush()
      expect(t.voice.getSnapshot()).toMatchObject({ state: 'error', error: reason, retry: false, pending: 0 })
      expect(t.track.stop).toHaveBeenCalled()
      expect(t.onUnavailable).toHaveBeenCalledTimes(reason === 'unavailable' ? 1 : 0)
      t.voice.retry()
      await flush()
      expect(t.calls).toHaveLength(1)
    }
  )
})

describe('before a recording', () => {
  it('shows the notice once in a browser that has not recorded, and records after it is accepted', async () => {
    const t = setup({ seen: false })
    const getStream = vi.spyOn(t.env, 'getStream')
    t.voice.start()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', confirming: true })
    expect(getStream).not.toHaveBeenCalled()
    t.voice.confirm()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'recording', confirming: false })
    t.voice.stop()
    await flush()
    await t.begin()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'recording', confirming: false })
    t.voice.reset()
  })

  it('leaves the microphone alone when the notice is dismissed', async () => {
    const t = setup({ seen: false })
    const getStream = vi.spyOn(t.env, 'getStream')
    t.voice.start()
    t.voice.dismiss()
    await flush()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'idle', confirming: false })
    expect(getStream).not.toHaveBeenCalled()
  })

  it.each([
    ['NotAllowedError', 'denied'],
    ['NotFoundError', 'no-microphone']
  ] as const)('says why when the microphone answers %s', async (name, error) => {
    const t = setup({ stream: () => Promise.reject(Object.assign(new Error(name), { name })) })
    await t.begin()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'error', error, retry: false })
    expect(t.meterClose).toHaveBeenCalled()
  })
})

describe('one call at a time on a page', () => {
  it("holds a second composer's clip until the first composer's call is answered", async () => {
    const flight = { current: Promise.resolve() as Promise<unknown> }
    const first = setup({ flight })
    await first.begin()
    await first.speak(1_000)
    first.voice.stop()
    await flush()
    expect(first.calls).toHaveLength(1)
    // The second composer's recording ends the first as Stop does; its own clip waits behind the call in flight.
    const second = setup({ flight })
    await second.begin()
    await second.speak(1_000)
    second.voice.stop()
    await flush()
    expect(second.calls).toHaveLength(0)
    first.calls[0]!.answer({ ok: true, text: 'one' })
    await flush()
    expect(second.calls).toHaveLength(1)
  })
})

describe('a microphone the page cannot use', () => {
  it('releases the stream when the meter refuses it', async () => {
    const t = setup()
    t.env.meter = () => ({
      attach: () => {
        throw new DOMException('sample rate', 'NotSupportedError')
      },
      level: () => 0,
      close: t.meterClose
    })
    await t.begin()
    expect(t.voice.getSnapshot()).toMatchObject({ state: 'error', error: 'no-microphone' })
    expect(t.track.stop).toHaveBeenCalled()
    expect(t.recorders).toHaveLength(0)
  })
})

describe('recorder failures at a segment boundary', () => {
  it.each(['construct', 'start'])(
    'releases the microphone and drains previous speech if the next recorder cannot %s',
    async (stage) => {
      const t = setup({ answer: { ok: true, text: 'first' } })
      await t.begin()
      const fail = (): never => {
        throw new DOMException('codec error', 'NotSupportedError')
      }
      t.env.recorder = () => {
        if (stage === 'construct') return fail()
        const r = new FakeRecorder(2)
        r.start = fail
        r.stop = () => {}
        return r
      }
      try {
        await t.speak(VOICE_SEGMENT_MIN_MS)
        t.state.level = 0
        const cut = () => vi.advanceTimersByTime(VOICE_PAUSE_MS)
        expect.soft(cut).not.toThrow()
        await flush()
        expect.soft(t.track.stop).toHaveBeenCalled()
        expect.soft(t.inserted).toEqual(['first'])
        await t.speak(100)
        t.voice.stop()
        await flush()
        expect(t.voice.isOpen()).toBe(false)
      } finally {
        t.voice.reset()
      }
    }
  )
})
