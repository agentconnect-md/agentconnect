import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeClock } from '@agentconnect.md/connection'
import { LARGE_PAGE, Screens, type ScreensOptions } from '../../src/runner/screens.js'
import type { Owner, Share } from '../../src/runner/share.js'
import type { VideoPart } from '../../src/runner/upload.js'
import { flush } from './slot-fakes.js'

const ADA: Share = { deviceId: 's1', presenter: 'Ada' }
const LEE: Share = { deviceId: 's2', presenter: 'Lee' }
const opened: { screens: Screens; dir: string }[] = []
// The audio file is opened off this thread, so a test may end before it is there: `finish` waits for it.
afterEach(async () => {
  for (const { screens, dir } of opened.splice(0)) {
    await screens.finish()
    rmSync(dir, { recursive: true, force: true })
  }
})

// An ffmpeg that writes one part per recording and joins by writing the output file.
class FakeFfmpeg {
  static all: FakeFfmpeg[] = []
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly exited: Promise<number | null>
  exit!: (code: number | null) => void
  constructor(readonly args: readonly string[]) {
    this.exited = new Promise((resolve) => (this.exit = resolve))
    const out = args.at(-1)!
    this.stdin.resume()
    this.stdin.on('end', () => {
      if (args.includes('segment')) {
        writeFileSync(out.replace('%d', '0'), 'raw')
        this.stdout.write(`${out.replace('%d', '0')},0.000000,20.000000\n`)
      } else writeFileSync(out, 'joined')
      setImmediate(() => this.exit(0))
    })
    FakeFfmpeg.all.push(this)
  }
  kill(): void {
    this.exit(null)
  }
}

function harness(more: Partial<ScreensOptions> = {}) {
  FakeFfmpeg.all = []
  const clock = new FakeClock(1_700_000_000_000)
  const dir = mkdtempSync(join(tmpdir(), 'screens-'))
  const call = {
    shares: [] as Share[],
    listed: true,
    owners: {} as Record<number, Owner>,
    tracks: [] as Record<string, unknown>[],
    played: 1,
    memory: 0.4,
    free: 5 * 1024 ** 3
  }
  const uploads: { n: number; part: VideoPart; text: string }[] = []
  const faults: string[] = []
  const logs: { event: string; fields: Record<string, unknown> | undefined }[] = []
  const sizes: unknown[] = []
  let missed = 0
  let samples = 0
  const screens = new Screens({
    dir,
    clock,
    shares: () => call.shares,
    sharing: () => (call.listed ? call.shares.length > 0 : null),
    owner: (id) => call.owners[id],
    receivers: () => [
      { i: 0, at: clock.now(), received: (samples += 48_000 * call.played), concealed: 0, removed: 0, inserted: 0 }
    ],
    resize: async (size) => void sizes.push(size),
    upload: async (n, file, part) => {
      uploads.push({ n, part, text: (await file.readFile()).toString() })
      return true
    },
    onFault: (fault) => faults.push(fault),
    onMissed: () => void missed++,
    ffmpeg: (args) => new FakeFfmpeg(args),
    memory: () => call.memory,
    disk: async () => call.free,
    log: (event, fields) => logs.push({ event, fields }),
    ...more
  })
  let bytes = 0
  const answer = (...items: unknown[]) =>
    screens.script.onDrain(
      JSON.stringify({ v: 1, items, tracks: call.tracks.map((t) => ({ bytes: (bytes += 1000), ...t })) })
    )
  // The page's commands since the last look, obeyed: a start and a stop are each told back.
  const orders: { op: string; rec: number; track?: number }[] = []
  const drain = () => {
    const found = JSON.parse(
      /d\((\[.*\])\) : null/.exec((screens.script.drain as () => string)())![1]!
    ) as typeof orders
    orders.push(...found)
    for (const c of found)
      answer(c.op === 'start' ? { k: 'start', rec: c.rec, at: clock.now() } : { k: 'stop', rec: c.rec })
  }
  const pass = async (ms: number) => {
    for (let done = 0; done < ms; done += 1000) {
      clock.advance(1000)
      answer()
      drain()
      await flush()
    }
  }
  // Finishes the parts, whose files are real.
  const stored = (count: number) =>
    vi.waitFor(() => {
      clock.advance(5000)
      expect(uploads).toHaveLength(count)
    })
  opened.push({ screens, dir })
  screens.startAudio(clock.now())
  return {
    screens,
    clock,
    call,
    uploads,
    faults,
    logs,
    sizes,
    orders,
    answer,
    drain,
    pass,
    stored,
    missed: () => missed
  }
}

const camera = { i: 0, type: '', ssrc: 100, sources: [], w: 1280, h: 720 }
const share = (i: number) => ({ i, type: 'screenshare', ssrc: 100 + i, sources: [], w: 1920, h: 1080 })
const ops = (h: ReturnType<typeof harness>) =>
  h.orders.map((o) => (o.op === 'start' ? `start ${o.track}` : `stop ${o.rec}`))

describe('the shared screens of an attempt (§7.6)', () => {
  it('records nothing until it is switched on, then each share in files of its own at the same time', async () => {
    const h = harness()
    Object.assign(h.call, {
      shares: [ADA, LEE],
      owners: { 100: 'camera', 101: ADA, 102: LEE },
      tracks: [camera, share(1), share(2)]
    })
    await h.pass(5000)
    expect(ops(h)).toEqual([])
    h.screens.turn(true)
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 1', 'start 2'])
    expect(h.sizes).toEqual([LARGE_PAGE])
    h.screens.turn(false)
    await h.pass(2000)
    await h.stored(2)
    expect(ops(h).slice(2)).toEqual(['stop 1', 'stop 2'])
    expect(h.sizes).toEqual([LARGE_PAGE, null])
    expect(h.uploads.map((u) => [u.n, u.part.share, u.part.presenter, u.text])).toEqual([
      [1, 1, 'Ada', 'joined'],
      [2, 2, 'Lee', 'joined']
    ])
    const { startMs, endMs } = h.uploads[0]!.part
    expect(endMs - startMs).toBe(20_000)
    expect(h.screens.partial).toBe(false)
  })

  // Announces shares while `answer` says so, and notes whose.
  const announcer = () => {
    const said: (string | undefined)[] = []
    const chat = { answer: Promise.resolve(true) as Promise<boolean> }
    return { said, chat, announce: async (s: Share | undefined) => (said.push(s?.presenter), chat.answer) }
  }

  it('tells the chat of each share before it is recorded, also of a second one by the same presenter', async () => {
    const { said, chat, announce } = announcer()
    const h = harness({ announce })
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    let post!: (ok: boolean) => void
    chat.answer = new Promise((resolve) => (post = resolve))
    h.screens.turn(true)
    await h.pass(3000)
    expect([said, ops(h)]).toEqual([['Ada'], []])
    post(true)
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 1'])
    // Ada shares something else beside it.
    const second = { ...ADA, deviceId: 's9' }
    Object.assign(h.call, { shares: [ADA, second], owners: { 101: ADA, 102: second }, tracks: [share(1), share(2)] })
    await h.pass(2000)
    expect([said, ops(h)]).toEqual([
      ['Ada', 'Ada'],
      ['start 1', 'start 2']
    ])
  })

  it.each([
    ['nothing new of one that comes back within a moment', 2000, 1],
    ['a new share by the same presenter', 5000, 2]
  ])('says %s', async (_, gap, lines) => {
    const { said, announce } = announcer()
    const h = harness({ announce })
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    h.screens.turn(true)
    await h.pass(2000)
    // The stream alone comes and goes: the share is still on.
    h.call.tracks = []
    await h.pass(10_000)
    h.call.tracks = [share(1)]
    await h.pass(2000)
    expect([said, ops(h)]).toEqual([['Ada'], ['start 1', 'stop 1', 'start 1']])
    // The stream stays a while after the share ended.
    h.call.shares = []
    await h.pass(gap)
    const again = { ...ADA, deviceId: 's7' }
    Object.assign(h.call, { shares: [again], owners: { 102: again }, tracks: [share(2)] })
    await h.pass(2000)
    expect(said).toHaveLength(lines)
    expect(ops(h).at(-1)).toBe('start 2')
  })

  it('records no share that it could not tell of, and needs no line for those the switch’s own line covers', async () => {
    const { said, chat, announce } = announcer()
    const h = harness({ announce })
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    chat.answer = Promise.resolve(false)
    h.screens.turn(true)
    await h.pass(3000)
    expect(ops(h)).toEqual([])
    h.screens.turn(false)
    const before = said.length
    h.screens.turn(true, true)
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 1'])
    expect(said).toHaveLength(before)
  })

  it('waits three seconds for a sure stream, records the likely one, and moves to the sure one', async () => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], tracks: [{ ...camera, ssrc: 1 }] })
    h.screens.turn(true)
    await h.pass(2000)
    expect(ops(h)).toEqual([])
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 0'])
    Object.assign(h.call, { owners: { 101: ADA }, tracks: [{ ...camera, ssrc: 1 }, share(1)] })
    await h.pass(2000)
    expect(ops(h).slice(1).sort()).toEqual(['start 1', 'stop 1'])
    // Both files belong to one share.
    h.screens.turn(false)
    await h.pass(2000)
    await h.stored(2)
    expect(h.uploads.map((u) => u.part.share)).toEqual([1, 1])
  })

  it('tells once per wait that a share has no stream it could be, and never takes a known camera', async () => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], owners: { 100: 'camera' }, tracks: [camera] })
    h.screens.turn(true)
    await h.pass(9000)
    expect(h.missed()).toBe(0)
    await h.pass(3000)
    expect(h.missed()).toBeGreaterThan(0)
    expect(ops(h)).toEqual([])
  })

  it('takes a pause in each of its three forms: no new pictures, the stream gone, and out of the list', async () => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], owners: { 100: 'camera', 101: ADA }, tracks: [camera, share(1)] })
    h.screens.turn(true)
    await h.pass(1000)
    h.call.tracks = [camera, { ...share(1), bytes: 1 }]
    await h.pass(20_000)
    expect(ops(h)).toEqual(['start 1'])
    // The stream goes while Meet still lists the share: no other stream is taken for it, and nobody is told.
    h.call.tracks = [camera, { ...share(2), type: '' }]
    await h.pass(20_000)
    expect(ops(h)).toEqual(['start 1', 'stop 1'])
    expect(h.missed()).toBe(0)
    h.call.tracks = [camera, share(1)]
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 1', 'stop 1', 'start 1'])
    h.call.shares = []
    h.call.owners = { 100: 'camera' }
    h.call.tracks = [camera, { ...share(1), bytes: 1 }]
    await h.pass(7000)
    expect(ops(h).at(-1)).toBe('stop 2')
  })

  it.each([
    ['while the list is unknown', false, []],
    ['while another share is listed', true, [LEE]]
  ])('stops a share that no list shows once its stream turns into a camera, %s', async (_when, listed, shares) => {
    const h = harness()
    Object.assign(h.call, { listed, shares, owners: { 102: LEE }, tracks: [share(1), ...(listed ? [share(2)] : [])] })
    h.screens.turn(true)
    await h.pass(5000)
    expect(ops(h)).toContain('start 1')
    const rec = h.orders.find((o) => o.track === 1)!.rec
    // A pause is no end.
    h.call.tracks[0] = { ...share(1), bytes: 1 }
    await h.pass(10_000)
    expect(ops(h)).not.toContain(`stop ${rec}`)
    h.call.tracks[0] = { ...share(1), type: '' }
    h.call.owners[101] = 'camera'
    await h.pass(2000)
    expect(ops(h)).toContain(`stop ${rec}`)
  })

  it.each([
    ['sound', { played: 0.9 }, 31_000],
    ['memory', { memory: 0.85 }, 2000],
    ['disk', { free: 1000 }, 2000]
  ])('stops all video before it harms the call: %s', async (fault, change, ms) => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    h.screens.turn(true)
    await h.pass(1000)
    Object.assign(h.call, change)
    await h.pass(ms as number)
    expect(h.faults).toEqual([fault])
    expect(h.screens.recording).toBe(false)
    expect(ops(h)).toEqual(['start 1', 'stop 1'])
    await h.pass(2000)
    expect(h.sizes.at(-1)).toBeNull()
  })

  it('stops all video while finished parts wait for a slow store', async () => {
    let waiting = 0
    const h = harness({ upload: () => (waiting++, new Promise(() => undefined)) })
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    for (let i = 0; i < 3; i++) {
      h.screens.turn(true)
      await h.pass(2000)
      h.screens.turn(false)
      await h.pass(2000)
      await vi.waitFor(() => {
        h.clock.advance(5000)
        expect(waiting).toBe(i + 1)
      })
    }
    h.screens.turn(true)
    await h.pass(2000)
    expect(h.faults).toEqual(['upload'])
  })

  it('starts a failed recorder again once, and stops all video the second time', async () => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    h.screens.turn(true)
    await h.pass(1000)
    h.answer({ k: 'error', rec: 1, e: 'EncodingError' })
    await h.pass(2000)
    expect(ops(h)).toEqual(['start 1', 'stop 1', 'start 1'])
    expect(h.faults).toEqual([])
    FakeFfmpeg.all.filter((f) => f.args.includes('segment'))[1]!.exit(1)
    await h.pass(2000)
    expect(h.faults).toEqual(['recorder'])
  })

  it('finishes and hands over every part as the call ends, without the page', async () => {
    const h = harness()
    Object.assign(h.call, { shares: [ADA], owners: { 101: ADA }, tracks: [share(1)] })
    h.screens.turn(true)
    await h.pass(1000)
    h.answer({ k: 'data', rec: 1, b: Buffer.from('webm').toString('base64') })
    await h.screens.finish()
    await h.screens.uploaded()
    expect(h.uploads.map((u) => u.text)).toEqual(['joined'])
  })
})
