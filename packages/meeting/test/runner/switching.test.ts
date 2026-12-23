// The switches between speaker audio and the mixed audio, end to end: real recorder and cutters, and words told apart by their amplitude.
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { AudioChunk } from '../../src/audio.js'
import type { NumberedFrame } from '../../src/runner/link.js'
import { SlotRecording } from '../../src/runner/recording.js'
import { RESUME_WAIT_MS } from '../../src/runner/slot.js'
import { FakeProcess } from '../fakes.js'
import { flush, slotHarness, startFrame } from './slot-fakes.js'

// The sink hears a little after the page, as measured in the runner's image (10-60 ms).
const SINK_LAG_MS = 40

interface Word {
  at: number
  ms: number
}

/** Runs a call in which `words` are said; the page misses those that start while `lost` says so. */
async function call(words: Word[], seconds: number, lost: (at: number) => boolean) {
  const logs: { event: string; fields: Record<string, unknown> }[] = []
  const sent: { source: string; pcm: Buffer }[] = []
  const capture = new FakeProcess()
  const h = slotHarness({
    log: (event, fields = {}) => void logs.push({ event, fields }),
    send: (frame: NumberedFrame, data) => {
      if (frame.type === 'slot/audio') sent.push({ source: frame.source ?? '', pcm: data! })
    },
    media: async () => ({
      dir: '/tmp/meeting-runner/x',
      env: {},
      encode: async (pcm) => pcm,
      recording: (hooks) =>
        new SlotRecording({
          capture: () => capture,
          encoder: () => {
            const stdin = new PassThrough().resume()
            return {
              stdin,
              stdout: new PassThrough(),
              exited: new Promise((done) => stdin.on('end', () => done(0))),
              kill: () => undefined
            }
          },
          encodeChunk: async (pcm) => pcm,
          now: () => h.clock.now(),
          log: () => undefined,
          ...hooks,
          onChunk: (chunk: AudioChunk) => hooks.onChunk(chunk)
        }),
      close: async () => undefined
    })
  })
  const start = startFrame()
  h.slot.handle({
    ...start,
    limits: { ...start.limits, utteranceSilenceMs: 1500, utteranceMaxMs: 30_000, speakerAudio: true }
  })
  await flush()
  const join = h.joins[0]!
  join.move('in_call')
  await flush()
  const t0 = h.clock.now()
  // Word k is every sample at 1000 + k, so what was sent says which word it was.
  const sound = (from: number, ms: number) => {
    const pcm = Buffer.alloc(ms * 32)
    words.forEach((word, k) => {
      for (let i = Math.max(0, (word.at - from) * 16); i < Math.min(ms, word.at + word.ms - from) * 16; i++)
        pcm.writeInt16LE(i % 2 ? 1000 + k : -1000 - k, i * 2)
    })
    return pcm
  }
  for (let at = 0; at < seconds * 1000; at += 250) {
    h.clock.advance(250)
    capture.write(sound(at - SINK_LAG_MS, 250))
    const items = words.flatMap((word) => {
      const from = Math.max(at, word.at)
      const to = Math.min(at + 250, word.at + word.ms)
      return to > from && !lost(word.at)
        ? [{ k: 'a', s: 'c11', at: t0 + from, p: sound(from, to - from).toString('base64') }]
        : []
    })
    join.options.pageScripts![0]!.onDrain(JSON.stringify({ v: 1, tracks: 3, items }))
    await flush()
  }
  h.slot.handle({ type: 'slot/leave', attemptId: start.attemptId, reason: 'left' })
  await h.slot.idle()
  // How much of each word went out, and by which path.
  const heard = words.map(() => ({ speaker: 0, mixed: 0 }))
  for (const { source, pcm } of sent)
    for (let i = 0; i < pcm.length; i += 2) {
      const by = heard[Math.abs(pcm.readInt16LE(i)) - 1000]
      if (by) by[source as 'speaker' | 'mixed'] += 1 / 16
    }
  const switches = logs.filter((l) => l.event.startsWith('speaker-audio'))
  return { heard, switches }
}

// Speech with pauses: a 400 ms word a second, and a longer pause after every eighth.
const speech = (seconds: number): Word[] =>
  Array.from({ length: seconds }, (_, s) => ({ at: s * 1000 + 300, ms: 400 })).filter((_, s) => s % 10 < 8)

describe('switching between speaker audio and the mixed audio (§7.2)', () => {
  it('keeps speaker audio through normal speech, which is full of pauses', async () => {
    const { heard, switches } = await call(speech(60), 62, () => false)
    expect(switches).toEqual([])
    expect(heard.every((by) => by.speaker === 400 && by.mixed === 0)).toBe(true)
  })

  it('goes back once speaker audio is good again, waits longer each time, and sends every word once', async () => {
    // Lost from 30 s to 60 s, and again, for less long, from 120 s to 140 s.
    const { heard, switches } = await call(
      speech(300),
      302,
      (at) => (at >= 30_000 && at < 60_000) || (at >= 120_000 && at < 140_000)
    )
    expect(switches.map((s) => s.event)).toEqual([
      'speaker-audio-fallback',
      'speaker-audio-resumed',
      'speaker-audio-fallback',
      'speaker-audio-resumed'
    ])
    for (const by of heard) {
      // Nothing lost, nothing sent twice; the lag may move a word's edge by a frame or two.
      expect(by.speaker + by.mixed).toBeGreaterThan(330)
      expect(by.speaker + by.mixed).toBeLessThan(470)
      expect(Math.min(by.speaker, by.mixed)).toBeLessThan(70)
    }
    expect(heard[0]!.speaker).toBe(400)
    expect(heard.at(-1)!.speaker).toBe(400)
    const [first, back, second, again] = switches.map((s) => s.fields)
    expect(back!.afterMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS)
    expect(again!.afterMs).toBeGreaterThanOrEqual(2 * RESUME_WAIT_MS)
    expect([first!.fallbacks, second!.fallbacks]).toEqual([1, 2])
    // Each switch says what it was decided on: the sink's level and the audible speaker audio, second by second.
    for (const fields of [first, back, second, again]) {
      const seconds = fields!.seconds as [number, number][]
      const sound = seconds.filter(([db]) => db > -50)
      expect(sound).toHaveLength(fields!.sound as number)
      expect(sound.filter(([, ms]) => ms >= 100)).toHaveLength(fields!.covered as number)
    }
  })

  it('stays on the mixed audio while a speaker is still missing', async () => {
    // Every other eight seconds of speech never reach the page.
    const { heard, switches } = await call(speech(150), 152, (at) => at >= 20_000 && at % 20_000 < 10_000)
    expect(switches.map((s) => s.event)).toEqual(['speaker-audio-fallback'])
    expect(heard.every((by) => by.speaker + by.mixed > 330)).toBe(true)
  })
})
