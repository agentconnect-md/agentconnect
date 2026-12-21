import { describe, expect, it } from 'vitest'
import { CAPTION_LAG_MS, CaptionNames } from '../../src/runner/names.js'
import { FRAME_MS, LEAD_MS, TAIL_MS, UtteranceCutter } from '../../src/runner/utterance.js'

const RATE = 16_000
// `ms` of s16le mono at 16 kHz with every sample at ±`amplitude`; 3277 is about -20 dBFS.
const pcm = (ms: number, amplitude: number): Buffer => {
  const samples = (RATE * ms) / 1000
  const out = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) out.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2)
  return out
}
const speech = (ms: number) => pcm(ms, 3277)
const silence = (ms: number) => pcm(ms, 0)
// A frame quieter than speech but still above the threshold.
const soft = (ms: number) => pcm(ms, 400)
const msOf = (samplesOrBytes: number, bytes = false) => ((bytes ? samplesOrBytes / 2 : samplesOrBytes) * 1000) / RATE

const cutter = (silenceMs = 1500, maxMs = 30_000) => new UtteranceCutter({ silenceMs, maxMs, thresholdDb: -50 })

describe('an utterance cutter (§7.2)', () => {
  it('cuts at a pause, keeps a short lead and tail, and never sends the silence between', () => {
    const c = cutter()
    const out = [
      ...c.push(silence(3000)),
      ...c.push(speech(2010)),
      ...c.push(silence(1500)),
      ...c.push(silence(5010)),
      ...c.push(speech(990)),
      ...c.push(silence(1500))
    ]
    expect(out.map((u) => [msOf(u.startSample), msOf(u.pcm.length, true)])).toEqual([
      [3000 - LEAD_MS, LEAD_MS + 2010 + TAIL_MS],
      [3000 + 2010 + 6510 - LEAD_MS, LEAD_MS + 990 + TAIL_MS]
    ])
    expect(c.active).toBe(false)
  })

  it('takes input in any sizes, and a pause shorter than the silence keeps one utterance', () => {
    const c = cutter()
    const all = Buffer.concat([speech(1200), silence(1200), speech(600), silence(1600)])
    const out = []
    for (let i = 0; i < all.length; i += 777) out.push(...c.push(all.subarray(i, i + 777)))
    expect(out.map((u) => [msOf(u.startSample), msOf(u.pcm.length, true)])).toEqual([[0, 1200 + 1200 + 600 + TAIL_MS]])
  })

  it('drops a click shorter than the least speech', () => {
    const c = cutter()
    expect([...c.push(silence(600)), ...c.push(speech(FRAME_MS * 2)), ...c.push(silence(2000))]).toEqual([])
  })

  it('cuts a long one at its quietest frame within the last two seconds and goes on with the rest', () => {
    const c = cutter(1500, 10_000)
    const out = [
      ...c.push(speech(8490)),
      ...c.push(soft(FRAME_MS)),
      ...c.push(speech(1500)),
      ...c.push(speech(3000)),
      ...c.push(silence(1500))
    ]
    expect(out.map((u) => [msOf(u.startSample), msOf(u.pcm.length, true)])).toEqual([
      [0, 8490 + FRAME_MS],
      [8490 + FRAME_MS, 4500 + TAIL_MS]
    ])
  })

  it('ends the utterance in progress on a flush', () => {
    const c = cutter()
    expect(c.push(speech(900))).toEqual([])
    expect(c.active).toBe(true)
    const [last] = c.flush()
    expect(msOf(last!.pcm.length, true)).toBe(900)
    expect(c.flush()).toEqual([])
  })
})

describe('names from the captions (§7.2)', () => {
  const at = (ms: number) => new Date(1_000_000 + ms).toISOString()
  const names = (...captions: [number, number, string][]) => {
    const n = new CaptionNames()
    n.add({
      captions: captions.map(([from, until, speaker]) => ({ at: at(from), until: at(until), speaker, text: 'x' })),
      settledBefore: at(20_000)
    })
    return n
  }

  it('names a stretch after the speaker whose blocks cover the most of it, counting the captions lag', () => {
    const n = names([1000 + CAPTION_LAG_MS, 4000, 'Ada'], [4000, 4500, 'Grace'], [3000, 3500, 'Ada'])
    expect(n.name(1_001_000, 1_005_000)).toBe('Ada')
    expect(n.name(1_004_000, 1_004_600)).toBe('Grace')
  })

  it('leaves a stretch unnamed when no speaker covers half of it', () => {
    const n = names([0, 1000, 'Ada'], [1000, 1900, 'Grace'])
    expect(n.name(1_000_000, 1_004_000)).toBeUndefined()
    expect(new CaptionNames().name(1_000_000, 1_001_000)).toBeUndefined()
  })

  it('counts a stretch settled only once blocks starting up to the captions lag after it have come', () => {
    const n = names()
    expect(n.settledThrough(1_020_000 - CAPTION_LAG_MS)).toBe(true)
    expect(n.settledThrough(1_020_001 - CAPTION_LAG_MS)).toBe(false)
  })

  it('waits for a block that starts just after a short utterance and still names it', () => {
    const n = new CaptionNames()
    // Audio 1000–2000 ms; a block that shows at 2100 ms is still pending.
    n.add({ captions: [], settledBefore: at(2100) })
    expect(n.settledThrough(1_002_000)).toBe(false)
    n.add({ captions: [{ at: at(2100), until: at(2600), speaker: 'Ada', text: 'x' }], settledBefore: at(3000) })
    expect(n.settledThrough(1_002_000)).toBe(true)
    expect(n.name(1_001_000, 1_002_000)).toBe('Ada')
  })
})
