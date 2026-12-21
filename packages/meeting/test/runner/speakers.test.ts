import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { readCollectionsEvent, readSyncResponse } from '../../src/meet-devices.js'
import { ITEM_AUDIO_MAX_BYTES, SOURCES_MAX, SpeakerAudio, type SpeakerUtterance } from '../../src/runner/speakers.js'

// A protobuf writer for fixtures: a field is [number, string | bigint | nested fields].
type Field = [number, string | bigint | Field[]]
type Pb = Field[]
const varint = (n: bigint): number[] => {
  const out: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n) byte |= 0x80
    out.push(byte)
  } while (n)
  return out
}
const pb = (fields: Pb): Buffer =>
  Buffer.concat(
    fields.map(([no, value]) => {
      if (typeof value === 'bigint') return Buffer.from([...varint(BigInt(no) << 3n), ...varint(value)])
      const body = typeof value === 'string' ? Buffer.from(value) : pb(value)
      return Buffer.concat([Buffer.from([...varint((BigInt(no) << 3n) | 2n), ...varint(BigInt(body.length))]), body])
    })
  )
const user = (deviceId: string, name: string, extra: Pb = []): Field => [
  2,
  [[1, deviceId], [2, name], [4, 1n], ...extra]
]
const sync = (...users: Field[]) => pb([[2, [[2, [[1, [[1, 7n]]], ...users]]]]])
const collections = (streams: [string, string][], users: Field[] = []) =>
  pb([
    [
      1,
      [
        [
          2,
          [
            [
              3,
              streams.map(([streamId, deviceId]): Field => [
                2,
                [
                  [2, 1n],
                  [4, streamId],
                  [6, deviceId],
                  [10, [[1, 0n]]]
                ]
              ])
            ],
            [13, [[1, users]]]
          ]
        ]
      ]
    ]
  ])

describe("Meet's participant data (§7.2)", () => {
  it('reads who is in the call from the list answer, with screen shares and the browser itself', () => {
    expect(
      readSyncResponse(
        sync(
          user('dev/1', 'Ana'),
          user('dev/2', 'Ana (Presentation)', [[21, 'dev/1']]),
          user('dev/3', 'Notetaker', [[7, 'f1d2']]),
          [2, [[1, 'dev/4']]]
        )
      )
    ).toEqual([
      { deviceId: 'dev/1', name: 'Ana' },
      { deviceId: 'dev/2', name: 'Ana (Presentation)', parentDeviceId: 'dev/1' },
      { deviceId: 'dev/3', name: 'Notetaker', self: true }
    ])
  })

  it("reads each stream's device and the participants that changed from a channel message", () => {
    expect(readCollectionsEvent(collections([['1234', 'dev/1']], [user('dev/5', 'Bo')]))).toEqual({
      streams: [{ streamId: '1234', deviceId: 'dev/1' }],
      devices: [{ deviceId: 'dev/5', name: 'Bo' }]
    })
  })

  it('reads what it can of a message cut short, and nothing from junk', () => {
    const whole = sync(user('dev/1', 'Ana'), user('dev/2', 'Bo'))
    expect(readSyncResponse(whole.subarray(0, whole.length - 3))).toEqual([])
    expect(readSyncResponse(Buffer.from('not protobuf at all'))).toEqual([])
  })
})

// `ms` of 16 kHz s16le with every sample at ±amplitude, as base64.
const audio = (ms: number, amplitude = 3277): string => {
  const pcm = Buffer.alloc(ms * 32)
  for (let i = 0; i < ms * 16; i++) pcm.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2)
  return pcm.toString('base64')
}
const drain = (...items: unknown[]) => JSON.stringify({ v: 1, tracks: 3, items })
const T0 = 1_700_000_000_000

function speakers() {
  const out: SpeakerUtterance[] = []
  const logs: string[] = []
  const s = new SpeakerAudio({
    limits: { silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 },
    onUtterance: (u) => out.push(u),
    log: (event) => logs.push(event)
  })
  return { s, out, logs }
}

describe('speaker audio in the runner (§7.2)', () => {
  it("cuts each source's utterances and names them after the participant Meet maps the source to", () => {
    const { s, out } = speakers()
    s.take(
      drain(
        { k: 's', t: sync(user('dev/1', 'Ana'), user('dev/2', 'Bo')).toString('base64') },
        { k: 'c', b: deflateSync(collections([['111', 'dev/1']])).toString('base64') }
      )
    )
    expect(s.running).toBe(true)
    expect(s.tracks).toBe(3)
    // Ana speaks a second in four runs; source 222 is nobody Meet named, and the receiver source has no name.
    s.take(drain(...[0, 250, 500, 750].map((at) => ({ k: 'a', s: 'c111', at: T0 + at, p: audio(250) }))))
    s.take(drain({ k: 'a', s: 'c222', at: T0 + 300, p: audio(600) }, { k: 'a', s: 'r0', at: T0 + 400, p: audio(500) }))
    expect(out).toEqual([])
    // A second and a half of quiet ends them all.
    s.tick(T0 + 2600)
    expect(out.map((u) => [u.source, u.startedAt - T0, u.durationMs, u.name])).toEqual([
      ['c111', 0, 1000, 'Ana'],
      ['c222', 300, 600, undefined],
      ['r0', 400, 500, undefined]
    ])
    expect(s.audibleIn(Math.floor(T0 / 1000))).toBeGreaterThanOrEqual(1000)
  })

  it('counts only audio the cutter hears as speech toward coverage, so steady background noise does not hide a lost track', () => {
    const { s, out } = speakers()
    // About -55 dBFS: above the page's floor, below the cutter's -50 dBFS.
    s.take(drain(...[0, 250, 500, 750].map((at) => ({ k: 'a', s: 'c111', at: T0 + at, p: audio(250, 58) }))))
    s.tick(T0 + 2600)
    expect(out).toEqual([])
    expect(s.audibleIn(Math.floor(T0 / 1000))).toBe(0)
  })

  it('numbers a later participant who shows the same name, and names a screen share after its presenter', () => {
    const { s } = speakers()
    s.take(
      drain(
        { k: 's', t: sync(user('dev/1', 'Ana'), user('dev/9', 'Notetaker', [[7, 'x']])).toString('base64') },
        {
          k: 'c',
          b: deflateSync(
            collections(
              [
                ['1', 'dev/1'],
                ['2', 'dev/2'],
                ['3', 'dev/3']
              ],
              [user('dev/2', 'Ana'), user('dev/3', 'Ana (Presentation)', [[21, 'dev/2']])]
            )
          ).toString('base64')
        }
      )
    )
    expect([s.name('c1'), s.name('c2'), s.name('c3'), s.name('c4'), s.name('r1')]).toEqual([
      'Ana',
      'Ana (2)',
      'Ana (2)',
      undefined,
      undefined
    ])
  })

  it('takes at most the sources, the audio per item and the shapes it allows, and skips the rest', () => {
    const { s, out, logs } = speakers()
    s.take('not json')
    s.take(null)
    expect(s.running).toBe(false)
    s.take(
      drain(
        ...Array.from({ length: SOURCES_MAX + 1 }, (_, i) => ({ k: 'a', s: `c${i}`, at: T0, p: audio(300) })),
        { k: 'a', s: 'x1', at: T0, p: audio(300) },
        { k: 'a', s: 'c1', at: 'soon', p: audio(300) },
        { k: 'a', s: 'c2', at: T0 + 300, p: Buffer.alloc(ITEM_AUDIO_MAX_BYTES + 2).toString('base64') },
        { k: 'c', b: 'not deflated' },
        'junk'
      )
    )
    s.flush()
    expect(out.map((u) => u.source)).toHaveLength(SOURCES_MAX)
    expect(out.map((u) => u.source)).not.toContain(`c${SOURCES_MAX}`)
    expect(out.find((u) => u.source === 'c2')!.durationMs).toBe(300)
    expect(logs).toEqual(['speaker-script-answered', 'speaker-sources-full', 'speaker-item-skipped'])
  })

  it('hears a short pause as silence within the utterance and a long one as a new utterance', () => {
    const { s, out } = speakers()
    s.take(drain({ k: 'a', s: 'c1', at: T0, p: audio(600) }, { k: 'a', s: 'c1', at: T0 + 1200, p: audio(600) }))
    s.take(drain({ k: 'a', s: 'c1', at: T0 + 9000, p: audio(600) }))
    s.flush()
    expect(out.map((u) => [u.startedAt - T0, u.durationMs])).toEqual([
      [0, 1800],
      [9000, 600]
    ])
  })

  it('drops what is in progress and takes nothing once stopped', () => {
    const { s, out } = speakers()
    s.take(drain({ k: 'a', s: 'c1', at: T0, p: audio(600) }))
    s.stop()
    s.take(drain({ k: 'a', s: 'c1', at: T0 + 600, p: audio(600) }))
    s.flush()
    expect(out).toEqual([])
  })
})
