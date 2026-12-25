import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { AudioChunk } from '../../src/audio.js'
import { LEVEL_FLOOR_DB, LevelMeter, dbfs } from '../../src/runner/level.js'
import { SlotRecording, type EncoderProcess } from '../../src/runner/recording.js'
import { FakeProcess } from '../fakes.js'

// One second of s16le mono at 16 kHz with every sample at `amplitude`.
const second = (amplitude: number): Buffer => {
  const pcm = Buffer.alloc(32_000)
  for (let i = 0; i < 16_000; i++) pcm.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2)
  return pcm
}

class FakeEncoder implements EncoderProcess {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly exited: Promise<number | null>
  pcm = 0
  private resolve!: (code: number | null) => void
  constructor() {
    this.exited = new Promise((resolve) => (this.resolve = resolve))
    // Encodes by naming the bytes it took, and closes when its input ends.
    this.stdin.on('data', (data: Buffer) => {
      this.pcm += data.length
      this.stdout.write(Buffer.from(`[${data.length}]`))
    })
    this.stdin.on('end', () => this.exit(0))
  }
  exit(code: number | null): void {
    this.stdout.end()
    this.resolve(code)
  }
  kill(): void {
    this.exit(null)
  }
}

function setup(
  utterances?: { silenceMs: number; maxMs: number; thresholdDb: number },
  holdMs?: number,
  sound = () => true
) {
  let now = 1_000_000
  const capture = new FakeProcess()
  const encoder = new FakeEncoder()
  const chunks: AudioChunk[] = []
  const file: string[] = []
  const levels: number[] = []
  const crashes: string[] = []
  const recording = new SlotRecording({
    capture: () => capture,
    encoder: () => encoder,
    encodeChunk: async (pcm) => Buffer.from(`ogg:${pcm.length}`),
    chunkMs: 2000,
    ...(utterances ? { utterances } : {}),
    ...(holdMs ? { holdMs } : {}),
    now: () => now,
    onChunk: (chunk) => chunks.push(chunk),
    onFile: (data) => void file.push(data.toString()),
    sound,
    onLevel: (_at, db) => levels.push(db),
    onCrash: (detail) => crashes.push(detail),
    log: () => undefined
  })
  return {
    recording,
    capture,
    encoder,
    chunks,
    file,
    levels,
    crashes,
    tick: (ms: number) => (now += ms)
  }
}

describe('a slot recording (§7.1)', () => {
  it('cuts live chunks, streams the same PCM into one file, and reads the level', async () => {
    const t = setup()
    t.recording.start()
    t.tick(1000)
    t.capture.write(second(3277))
    t.tick(1000)
    t.capture.write(second(0))
    t.tick(1000)
    t.capture.write(second(3277).subarray(0, 16_000))
    // 1.5 s at -20 dBFS and 1 s of silence.
    expect(t.recording.level()).toBeCloseTo(-22.2, 1)
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.seq, c.durationMs, c.data.toString()])).toEqual([
      [1, 2000, 'ogg:64000'],
      [2, 500, 'ogg:16000']
    ])
    expect(t.encoder.pcm).toBe(80_000)
    expect(t.file.join('')).toBe('[32000][32000][16000]')
    expect(t.levels).toEqual([expect.closeTo(-20, 0), LEVEL_FLOOR_DB])
    expect(t.crashes).toEqual([])
  })

  it('gives the file digital silence of the same length while audio is off, and cuts and meters as ever (§7.5)', async () => {
    let sound = false
    const t = setup(undefined, undefined, () => sound)
    const pcm: Buffer[] = []
    t.encoder.stdin.on('data', (data: Buffer) => pcm.push(data))
    t.recording.start()
    for (const on of [false, true, false]) {
      sound = on
      t.tick(1000)
      t.capture.write(second(3277))
    }
    expect(t.recording.level()).toBeCloseTo(-20, 0)
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.seq, c.durationMs])).toEqual([
      [1, 2000],
      [2, 1000]
    ])
    expect(Buffer.concat(pcm).equals(Buffer.concat([Buffer.alloc(32_000), second(3277), Buffer.alloc(32_000)]))).toBe(
      true
    )
    expect(t.crashes).toEqual([])
  })

  it('cuts the live audio at pauses when given utterance limits, placed by their first sample, and streams all of it into the file', async () => {
    const t = setup({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 })
    t.recording.start()
    t.tick(1000)
    // The first byte is taken to be 1 s old when it arrives; speech starts mid-frame at 1000 ms, so its frame starts at 990.
    t.capture.write(second(0))
    t.capture.write(second(3277))
    t.capture.write(second(0))
    t.capture.write(second(0))
    t.capture.write(second(3277).subarray(0, 16_000))
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.seq, c.startedAt - 1_000_000, c.durationMs])).toEqual([
      [1, 690, 1620],
      [2, 3690, 810]
    ])
    expect(t.encoder.pcm).toBe(144_000)
  })

  it('holds the cuts while speaker audio is used, and on release sends them from where it says, then every later cut at once', async () => {
    const t = setup({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 }, 60_000)
    t.recording.start()
    t.tick(1020)
    t.capture.write(second(0).subarray(0, 640))
    t.capture.write(second(3277))
    t.capture.write(second(0))
    t.capture.write(second(0))
    t.capture.write(second(3277))
    t.capture.write(second(0))
    t.capture.write(second(0))
    await new Promise((resolve) => setImmediate(resolve))
    expect(t.chunks).toEqual([])
    // The first cut ends before the release point and is not sent; the second is trimmed to start there.
    t.recording.release([{ from: 1_000_000, to: 1_000_000 + 3_800 }])
    t.capture.write(second(3277))
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.seq, c.startedAt - 1_000_000, c.durationMs])).toEqual([
      [1, 3800, 1500],
      [2, 6700, 1320]
    ])
  })

  it('trims an utterance still being cut at the release, so speech before the release point is not sent twice', async () => {
    const t = setup({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 }, 60_000)
    t.recording.start()
    t.tick(1020)
    t.capture.write(second(0).subarray(0, 640))
    for (let i = 0; i < 3; i++) t.capture.write(second(3277))
    await new Promise((resolve) => setImmediate(resolve))
    expect(t.chunks).toEqual([])
    // Speech goes on across the release point; only the part from there on is sent.
    t.recording.release([{ from: 1_000_000, to: 1_000_000 + 2_500 }])
    t.capture.write(second(0))
    t.capture.write(second(0))
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.seq, c.startedAt - 1_000_000, c.durationMs])).toEqual([[1, 2500, 1830]])
  })

  it('fills only what the speakers left uncovered, and nothing at the edges of what they said', async () => {
    const t = setup({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 }, 60_000)
    t.recording.start()
    t.tick(1000)
    // Six seconds of speech in the sink, from 1 s before the first tick.
    for (let i = 0; i < 6; i++) t.capture.write(second(3277))
    for (let i = 0; i < 2; i++) t.capture.write(second(0))
    await new Promise((resolve) => setImmediate(resolve))
    // The page heard 0–2 s and 4–6 s, the sink running 60 ms behind it: only 2–4 s is missing.
    t.recording.release([
      { from: 1_000_000 + 4000, to: 1_000_000 + 5940 },
      { from: 1_000_000 - 60, to: 1_000_000 + 2000 }
    ])
    await t.recording.stop()
    expect(t.chunks.map((c) => [c.startedAt - 1_000_000, c.durationMs])).toEqual([[2000, 2000]])
  })

  it('holds again only at a pause, so what was heard before is sent whole and nothing after it is', async () => {
    const t = setup({ silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 }, 60_000)
    const heard = () => new Promise((resolve) => setImmediate(resolve))
    t.recording.start()
    t.tick(1000)
    t.recording.release([])
    t.capture.write(second(3277))
    await heard()
    expect(t.recording.hold()).toBe(false)
    t.capture.write(second(0))
    t.capture.write(second(0))
    await heard()
    expect(t.recording.hold()).toBe(true)
    t.capture.write(second(3277))
    t.capture.write(second(0))
    t.capture.write(second(0))
    await heard()
    expect(t.chunks).toHaveLength(1)
    // A second fallback sends what was held since, and not what the first one sent.
    t.recording.release([])
    await t.recording.stop()
    expect(t.chunks.map((c) => Math.round((c.startedAt - 1_000_000) / 1000))).toEqual([0, 3])
  })

  it('reports a capture that dies on its own as a crash, and never restarts it', async () => {
    const t = setup()
    t.recording.start()
    t.capture.write(second(1000))
    t.capture.exit(1)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(t.crashes).toEqual(['the capture exited (1)'])
    await t.recording.stop()
    expect(t.chunks).toHaveLength(1)
  })

  it('reports an encoder that dies as a crash', async () => {
    const t = setup()
    t.recording.start()
    t.encoder.exit(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(t.crashes).toEqual(['the encoder exited (1)'])
    expect(t.capture.killed).toBe(1)
  })
})

describe('the level meter (§7.4)', () => {
  it('is RMS in dBFS, floored for silence, across odd byte boundaries', () => {
    expect(dbfs(0, 0)).toBe(LEVEL_FLOOR_DB)
    expect(dbfs(32_768 * 32_768 * 4, 4)).toBe(0)
    const blocks: number[] = []
    const meter = new LevelMeter((db) => blocks.push(db), 1000)
    const pcm = second(16_384)
    meter.add(pcm.subarray(0, 1001))
    meter.add(pcm.subarray(1001))
    expect(blocks).toEqual([expect.closeTo(-6, 0)])
    expect(meter.take()).toBeCloseTo(-6, 0)
    expect(meter.take()).toBe(LEVEL_FLOOR_DB)
  })
})
