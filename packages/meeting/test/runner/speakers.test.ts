import { constants, deflateRawSync, deflateSync, gzipSync, inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { pathOf, readChatMessages, readCollectionsEvent, readSyncResponse } from '../../src/meet-devices.js'
import {
  collectionsBytes,
  ITEM_AUDIO_MAX_BYTES,
  LIST_STALE_MS,
  SOURCES_MAX,
  SpeakerAudio,
  type SpeakerUtterance
} from '../../src/runner/speakers.js'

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
      { deviceId: 'dev/1', name: 'Ana', status: 1 },
      { deviceId: 'dev/2', name: 'Ana (Presentation)', parentDeviceId: 'dev/1', status: 1 },
      { deviceId: 'dev/3', name: 'Notetaker', self: true, status: 1 }
    ])
  })

  it("reads each stream's device and the participants that changed from a channel message", () => {
    expect(readCollectionsEvent(collections([['1234', 'dev/1']], [user('dev/5', 'Bo')]))).toEqual({
      streams: [{ streamId: '1234', deviceId: 'dev/1' }],
      devices: [{ deviceId: 'dev/5', name: 'Bo', status: 1 }]
    })
  })

  it('reads a device that left from a record with its status and no name', () => {
    expect(
      readCollectionsEvent(
        collections(
          [],
          [
            [
              2,
              [
                [1, 'dev/5'],
                [4, 6n]
              ]
            ]
          ]
        )
      ).devices
    ).toEqual([{ deviceId: 'dev/5', name: '', status: 6 }])
  })

  it('takes a channel message as gzip, as Meet sends it, or zlib flushed without an end, raw deflate or none', () => {
    const message = collections([['1234', 'dev/1']], [user('dev/5', 'Bo')])
    const cut = deflateSync(message, { finishFlush: constants.Z_SYNC_FLUSH })
    // An inflate for zlib refuses both, which left every participant unread.
    expect(() => inflateSync(cut)).toThrow()
    expect(() => inflateSync(gzipSync(message))).toThrow()
    for (const sent of [cut, gzipSync(message), deflateRawSync(message), message])
      expect(collectionsBytes(sent).some((bytes) => readCollectionsEvent(bytes).devices.length === 1)).toBe(true)
  })

  it('reads chat messages, with the text one level down or not, and none from participants', () => {
    const chat = (content: string | Field[]) =>
      pb([
        [
          1,
          [
            [
              2,
              [
                [
                  13,
                  [
                    [
                      4,
                      [
                        [
                          2,
                          [
                            [1, 'msg/1'],
                            [2, 'dev/1'],
                            [5, content]
                          ]
                        ]
                      ]
                    ]
                  ]
                ]
              ]
            ]
          ]
        ]
      ])
    expect(readChatMessages(chat([[1, 'start video']]))).toMatchObject([
      { id: 'msg/1', texts: ['start video', '\n\vstart video'] }
    ])
    expect(readChatMessages(chat('开始录像'))[0]!.texts).toContain('开始录像')
    expect(readChatMessages(collections([['1234', 'dev/1']], [user('dev/5', 'start video')]))).toEqual([])
    expect(readChatMessages(Buffer.from('start video'))).toEqual([])
  })

  it('finds where a text stands in a message of another form', () => {
    const is = (text: string) => text === 'stop video'
    expect(
      pathOf(
        pb([
          [
            1,
            [
              [3, 'x'],
              [4, [[2, 'stop video']]]
            ]
          ]
        ]),
        is
      )
    ).toBe('1.4.2')
    expect(pathOf(pb([[1, 'please stop video']]), is)).toBeUndefined()
  })

  it('reads what it can of a message cut short, and nothing from junk', () => {
    const whole = sync(user('dev/1', 'Ana'), user('dev/2', 'Bo'))
    expect(readSyncResponse(whole.subarray(0, whole.length - 3))).toBeUndefined()
    expect(readSyncResponse(Buffer.from('not protobuf at all'))).toBeUndefined()
  })
})

// `ms` of 16 kHz s16le with every sample at ±amplitude, as base64.
const audio = (ms: number, amplitude = 3277): string => {
  const pcm = Buffer.alloc(ms * 32)
  for (let i = 0; i < ms * 16; i++) pcm.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2)
  return pcm.toString('base64')
}
const chatMessage = (id: string, from: Pb, at?: bigint): Field => [
  2,
  [[1, id], ...from, ...(at ? [[3, at] as Field] : []), [5, [[1, 'a private line']]]]
]
const chatChange = (...sent: Field[]) => pb([[1, [[2, [[13, [[4, sent]]]]]]]])
/** A message as a live call carried it: id, device, a number, a time, text and the sender's name. */
const typedMessage = (id: string, deviceId: string, text: string, name: string, atMs: number): Field => [
  2,
  [
    [1, id],
    [2, deviceId],
    [3, BigInt(atMs)],
    [
      4,
      [
        [1, BigInt(Math.floor(atMs / 1000))],
        [2, BigInt(atMs % 1000) * 1_000_000n]
      ]
    ],
    [5, [[1, text]]],
    [8, [[1, name]]]
  ]
]
const drain = (...items: unknown[]) => JSON.stringify({ v: 1, tracks: 3, items })
const T0 = 1_700_000_000_000

function speakers() {
  const out: SpeakerUtterance[] = []
  const logs: string[] = []
  const speaker = new SpeakerAudio({
    limits: { silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 },
    onUtterance: (u) => out.push(u),
    log: (event) => logs.push(event)
  })
  // At T0 unless a test says when.
  const s = {
    take: (answer: unknown, now = T0) => speaker.take(answer, now),
    presence: (now = T0) => speaker.presence(now),
    sharing: (now = T0) => speaker.sharing(now),
    presenterCameAt: () => speaker.presenterCameAt(speaker.shares()[0]),
    tick: (now: number) => speaker.tick(now),
    flush: () => speaker.flush(),
    cutShort: () => speaker.cutShort(),
    idle: () => speaker.idle,
    name: (source: string) => speaker.name(source),
    audibleIn: (second: number) => speaker.audibleIn(second),
    get running() {
      return speaker.running
    },
    get tracks() {
      return speaker.tracks
    }
  }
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
    expect(logs).toEqual([
      'speaker-script-answered',
      'speaker-tracks',
      'speaker-sources-full',
      'speaker-collections-unread'
    ])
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

  it('knows when the presenter of a share last came, also one who left and came back', () => {
    const { s } = speakers()
    const list = (...users: Field[]) => ({ k: 's', t: sync(...users).toString('base64') })
    const change = (...users: Field[]) => ({ k: 'c', b: deflateSync(collections([], users)).toString('base64') })
    const bot = user('dev/9', 'Notetaker', [[7, 'x']])
    const gone: Field = [
      2,
      [
        [1, 'dev/2'],
        [4, 6n]
      ]
    ]
    const share = user('dev/3', 'Bo (Presentation)', [[21, 'dev/2']])
    s.take(drain(list(bot, user('dev/1', 'Ana'))))
    // Without a known share, whoever came last counts.
    expect(s.presenterCameAt()).toBe(T0)
    s.take(drain(change(user('dev/2', 'Bo'))), T0 + 5000)
    s.take(drain(list(bot, user('dev/1', 'Ana'), user('dev/2', 'Bo'), share)), T0 + 20_000)
    expect(s.presenterCameAt()).toBe(T0 + 5000)
    s.take(drain(change(gone)), T0 + 30_000)
    s.take(drain(change(user('dev/2', 'Bo'))), T0 + 31_000)
    expect(s.presenterCameAt()).toBe(T0 + 31_000)
  })

  it("counts who is in the call from Meet's list, the bot included, and follows the channel's changes until the next list", () => {
    const { s, logs } = speakers()
    const list = (...users: Field[]) => ({ k: 's', t: sync(...users).toString('base64') })
    const change = (...users: Field[]) => ({ k: 'c', b: deflateSync(collections([], users)).toString('base64') })
    // A channel change alone is not a list: whoever was there before the bot is unknown.
    s.take(drain(change(user('dev/1', 'Ana'))))
    expect(s.presence()).toEqual({ count: null, names: null })
    expect(s.sharing()).toBeNull()
    s.take(
      drain(
        list(
          user('dev/1', 'Ana'),
          user('dev/2', 'Bo'),
          user('dev/3', 'Ana (Presentation)', [[21, 'dev/1']]),
          user('dev/4', 'Cy', [[4, 6n]]),
          user('dev/9', 'Notetaker', [[7, 'x']])
        )
      )
    )
    expect(s.presence()).toEqual({ count: 3, names: ['Ana', 'Bo'] })
    expect(s.sharing()).toBe(true)
    // Bo leaves by the channel, then Ana is gone from the next list.
    s.take(
      drain(
        change([
          2,
          [
            [1, 'dev/2'],
            [4, 6n]
          ]
        ])
      )
    )
    expect(s.presence()).toEqual({ count: 2, names: ['Ana'] })
    s.take(drain(list(user('dev/9', 'Notetaker', [[7, 'x']]))))
    expect(s.presence()).toEqual({ count: 1, names: [] })
    expect(s.sharing()).toBe(false)
    expect(logs).toEqual(['speaker-script-answered', 'speaker-tracks', 'speaker-collections-read', 'speaker-list-read'])
  })

  it("names a frame after the participant's source, not Meet's own mix listed beside it", () => {
    const { s, out } = speakers()
    // As in a live call: Meet's mix, source 42, comes first at the same level as the speaker's.
    s.take(
      drain(
        { k: 's', t: sync(user('dev/1', 'Ana'), user('dev/2', 'Bo')).toString('base64') },
        {
          k: 'c',
          b: gzipSync(
            collections([
              ['111', 'dev/1'],
              ['222', 'dev/2']
            ])
          ).toString('base64')
        },
        { k: 'a', s: 'c42,c111', at: T0, p: audio(600) },
        { k: 'a', s: 'c42,c222,c111', at: T0 + 600, p: audio(600) },
        // Not in the directory: a source of its own, never the mix.
        { k: 'a', s: 'c42,c333', at: T0 + 1200, p: audio(600) },
        { k: 'a', s: 'c42', at: T0 + 1800, p: audio(600) },
        { k: 'a', s: 'c1,c2,c3,c4,c5', at: T0 + 2400, p: audio(600) },
        { k: 'a', s: 'c42,x', at: T0 + 2400, p: audio(600) }
      )
    )
    s.flush()
    expect(out.map((u) => [u.source, u.name])).toEqual([
      ['c111', 'Ana'],
      ['c222', 'Bo'],
      ['c333', undefined],
      ['c42', undefined]
    ])
  })

  it("trusts the list only while Meet's list calls go on, an unchanged answer included", () => {
    const { s } = speakers()
    s.take(drain({ k: 's', t: sync(user('dev/1', 'Ana'), user('dev/9', 'Notetaker', [[7, 'x']])).toString('base64') }))
    const unchanged = { k: 's', t: pb([[2, [[1, [[1, [[1, 43n]]]]]]]]).toString('base64') }
    s.take(drain(unchanged), T0 + 60_000)
    expect(s.presence(T0 + 60_000 + LIST_STALE_MS)).toEqual({ count: 2, names: ['Ana'] })
    expect(s.presence(T0 + 60_001 + LIST_STALE_MS)).toEqual({ count: null, names: null })
    // Answers that read as neither a list nor unchanged do not bring the count back.
    for (const t of ['', 'bm90IHByb3RvYnVm', pb([[2, [[2, 'x']]]]).toString('base64')])
      s.take(drain({ k: 's', t }), T0 + 300_000)
    expect(s.presence(T0 + 300_000)).toEqual({ count: null, names: null })
    s.take(drain(unchanged), T0 + 300_000)
    expect(s.presence(T0 + 300_000)).toEqual({ count: 2, names: ['Ana'] })
  })

  it("logs when Meet's list stops coming and when it is back, once each", () => {
    const { s, logs } = speakers()
    const list = { k: 's', t: sync(user('dev/9', 'Notetaker', [[7, 'x']])).toString('base64') }
    const seen = () => logs.filter((event) => event.startsWith('people-list'))
    s.tick(T0)
    s.take(drain(list), T0 + 20_000)
    s.tick(T0 + 60_000)
    expect(seen()).toEqual([])
    s.tick(T0 + 66_000)
    s.tick(T0 + 70_000)
    expect(seen()).toEqual(['people-list-stopped'])
    s.take(drain(list), T0 + 80_000)
    s.tick(T0 + 81_000)
    expect(seen()).toEqual(['people-list-stopped', 'people-list-back'])
  })

  it('keeps the count unknown while the list does not show the bot in the call', () => {
    const { s } = speakers()
    const list = (...users: Field[]) => ({ k: 's', t: sync(...users).toString('base64') })
    s.take(drain(list(user('dev/1', 'Ana'))))
    expect(s.presence()).toEqual({ count: null, names: null })
    s.take(
      drain(
        list(
          user('dev/1', 'Ana'),
          user('dev/9', 'Notetaker', [
            [7, 'x'],
            [4, 3n]
          ])
        )
      )
    )
    expect(s.presence()).toEqual({ count: null, names: null })
    // A later record of the bot without its own marker still counts it as the bot.
    s.take(drain(list(user('dev/1', 'Ana'), user('dev/9', 'Notetaker', [[7, 'x']]))))
    s.take(drain(list(user('dev/1', 'Ana'), user('dev/9', 'Notetaker'))))
    expect(s.presence()).toEqual({ count: 2, names: ['Ana'] })
  })

  it('counts the call again after the meeting was opened again, with the bot on a new device', () => {
    const { s } = speakers()
    const list = (...users: Field[]) => ({ k: 's', t: sync(...users).toString('base64') })
    s.take(drain(list(user('dev/1', 'Ana'), user('dev/9', 'Notetaker', [[7, 'x']]))))
    expect(s.presence()).toEqual({ count: 2, names: ['Ana'] })
    // The reopened page lists the bot on another device; its first one is gone.
    s.take(drain(list(user('dev/1', 'Ana'), user('dev/8', 'Notetaker', [[7, 'x']]))), T0 + 60_000)
    expect(s.presence(T0 + 60_000)).toEqual({ count: 2, names: ['Ana'] })
    s.take(drain(list(user('dev/8', 'Notetaker', [[7, 'x']]))), T0 + 90_000)
    expect(s.presence(T0 + 90_000)).toEqual({ count: 1, names: [] })
  })

  it('gives a person who comes back their name again, and never one that somebody in the call holds', () => {
    const { s } = speakers()
    const bot = user('dev/9', 'Notetaker', [[7, 'x']])
    const list = (...users: Field[]) => ({ k: 's', t: sync(...users).toString('base64') })
    const change = (stream: string, device: string, name: string) => ({
      k: 'c',
      b: deflateSync(collections([[stream, device]], [user(device, name)])).toString('base64')
    })
    const gone = (device: string) => ({
      k: 'c',
      b: deflateSync(collections([], [user(device, 'Ana', [[4, 6n]])])).toString('base64')
    })
    s.take(drain(list(bot, user('dev/1', 'Ana')), change('1', 'dev/1', 'Ana')))
    // Ana leaves and comes back on another device: the same name, also for what the first device still had to say.
    s.take(drain(gone('dev/1'), change('2', 'dev/2', 'Ana')))
    expect([s.name('c1'), s.name('c2')]).toEqual(['Ana', 'Ana'])
    expect(s.presence()).toEqual({ count: 2, names: ['Ana'] })
    // Another Ana joins while the first is there.
    s.take(drain(change('3', 'dev/3', 'Ana')))
    expect(s.presence().names).toEqual(['Ana', 'Ana (2)'])
    // The first leaves, noticed only by the next list, and one comes back: the free name is hers.
    s.take(drain(list(bot, user('dev/3', 'Ana'))))
    expect(s.presence().names).toEqual(['Ana (2)'])
    s.take(drain(change('4', 'dev/4', 'Ana')))
    expect([s.name('c3'), s.name('c4')]).toEqual(['Ana (2)', 'Ana'])
    // The second leaves and comes back: hers is the second name again.
    s.take(drain(gone('dev/3'), change('5', 'dev/5', 'Ana')))
    expect([s.name('c4'), s.name('c5')]).toEqual(['Ana', 'Ana (2)'])
    // Both left: whoever comes first takes the plain name, as nothing tells them apart.
    s.take(drain(gone('dev/4'), gone('dev/5'), change('6', 'dev/6', 'Ana')))
    expect(s.name('c6')).toBe('Ana')
    // A device that comes back itself while another took its name in the meantime gets one that is free.
    s.take(drain(change('4', 'dev/4', 'Ana')))
    expect([s.name('c6'), s.name('c4')]).toEqual(['Ana', 'Ana (2)'])
  })

  it.each([
    ['first', ['dev/2', 'dev/1']],
    ['last', ['dev/1', 'dev/2']]
  ])('keeps the name of one who stayed when a full list names them %s beside one who is back', (_, order) => {
    const { s } = speakers()
    const bot = user('dev/9', 'Notetaker', [[7, 'x']])
    const take = (...ids: string[]) =>
      s.take(drain({ k: 's', t: sync(bot, ...ids.map((id) => user(id, 'Ana'))).toString('base64') }))
    s.take(
      drain({
        k: 'c',
        b: deflateSync(
          collections(
            [
              ['1', 'dev/1'],
              ['2', 'dev/2']
            ],
            []
          )
        ).toString('base64')
      })
    )
    take('dev/1')
    take('dev/2')
    take(...order)
    expect([s.name('c2'), s.name('c1')]).toEqual(['Ana', 'Ana (2)'])
    take(...order)
    expect([s.name('c2'), s.name('c1')]).toEqual(['Ana', 'Ana (2)'])
  })

  it('ends what is in progress at a quiet moment when the mixed audio takes over', () => {
    const { s, out } = speakers()
    s.take(
      drain(
        { k: 'a', s: 'c1', at: T0, p: audio(600) },
        { k: 'a', s: 'c1', at: T0 + 900, p: audio(300) },
        { k: 'a', s: 'c2', at: T0, p: audio(90) }
      )
    )
    expect(s.idle()).toBe(false)
    s.cutShort()
    // The word after the pause, and a sound too short to be one, are left to the mixed audio.
    expect(out.map((u) => [u.source, u.startedAt - T0, u.durationMs])).toEqual([['c1', 0, 630]])
    expect(s.idle()).toBe(true)
  })
})

describe("the call's chat (§8.2)", () => {
  it('reads who typed what and when from one message, and drops the NULs a database refuses', () => {
    expect(readChatMessages(chatChange(typedMessage('msg/1', 'dev/2', 'see\0 the link', ' Bo ', T0 + 250)))).toEqual([
      { id: 'msg/1', texts: expect.any(Array), text: 'see the link', deviceId: 'dev/2', name: 'Bo', sentAt: T0 + 250 }
    ])
    expect(readChatMessages(chatChange([2, [[5, [[1, 'hi']]]]]))).toEqual([{ texts: expect.any(Array), text: 'hi' }])
  })

  it("names a sender as their speech is named, by the message's own name while unknown, and marks the bot's own", () => {
    const heard: unknown[] = []
    const speaker = new SpeakerAudio({
      limits: { silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 },
      onUtterance: () => undefined,
      onChat: ({ id, sender, own }) => heard.push([id, sender, own]),
      log: () => undefined
    })
    speaker.take(
      drain({ k: 's', t: sync(user('dev/2', 'Bo List'), user('dev/9', 'Notetaker', [[7, 'x']])).toString('base64') }),
      T0
    )
    const sent = chatChange(
      typedMessage('msg/1', 'dev/2', 'one', 'Bo', T0),
      typedMessage('msg/2', 'dev/7', 'two', 'Cy', T0),
      typedMessage('msg/3', 'dev/9', 'three', 'Notetaker', T0)
    )
    speaker.take(drain({ k: 'c', b: gzipSync(sent).toString('base64') }), T0)
    expect(heard).toEqual([
      ['msg/1', 'Bo List', false],
      ['msg/2', 'Cy', false],
      ['msg/3', 'Notetaker', true]
    ])
  })
})

describe('the marks and chat counts for the log (§7.4, §7.6)', () => {
  const chatting = (chat = true, log: (event: string, fields?: unknown) => void = () => undefined) => {
    const speaker = new SpeakerAudio({
      limits: { silenceMs: 1500, maxMs: 30_000, thresholdDb: -50 },
      onUtterance: () => undefined,
      ...(chat ? { onChat: () => undefined } : {}),
      log
    })
    const list = (data: Buffer) => speaker.take(drain({ k: 's', t: data.toString('base64') }), T0)
    const channel = (data: Buffer) => speaker.take(drain({ k: 'c', b: gzipSync(data).toString('base64') }), T0)
    return { speaker, list, channel }
  }
  const people = [
    user('dev/1', 'Ana', [
      [11, 2n],
      [34, 1n]
    ]),
    user('dev/2', 'Bo', [
      [8, 1n],
      [51, 3n],
      [74, [[2, 'bo@example.test']]]
    ]),
    user('dev/3', 'Cy', [
      [8, 1n],
      [51, 3n],
      [74, [[2, 'cy@example.test']]]
    ]),
    user('dev/9', 'Notetaker', [
      [7, 'x'],
      [15, 1n]
    ])
  ]

  it("groups people by the raw numbers of Meet's fields, the bot apart, with no name or address", () => {
    const { speaker, list } = chatting()
    expect(speaker.marks(T0)).toBeNull()
    list(sync(...people))
    expect(speaker.marks(T0)).toEqual({
      self: { anonymous: 1 },
      others: [
        { people: 1, clientType: 2, host: 1 },
        { people: 2, guest: 1, trust: 3, details: 1 }
      ]
    })
    expect(speaker.marks(T0 + LIST_STALE_MS + 1)).toBeNull()
  })

  it('says whether anybody else is from outside, by the fields that the list and the changes give (§8.5)', () => {
    const { speaker, list, channel } = chatting()
    const bot = user('dev/9', 'Notetaker', [
      [7, 'x'],
      [8, 1n],
      [51, 1n]
    ])
    const host = user('dev/1', 'Ana', [
      [11, 2n],
      [34, 1n]
    ])
    const bo = (status: bigint, ...marks: [number, bigint][]) =>
      channel(collections([], [[2, [[1, 'dev/2'], [2, 'Bo'], [4, status], ...marks]]]))
    expect(speaker.outsiders(T0)).toBe('unknown')
    // The bot's own record cannot be told from the others.
    list(sync(host))
    expect(speaker.outsiders(T0)).toBe('unknown')
    list(sync(host, bot))
    expect(speaker.outsiders(T0)).toBe('none')
    expect(speaker.outsiders(T0 + LIST_STALE_MS + 1)).toBe('unknown')
    for (const mark of [
      [8, 1n],
      [51, 3n],
      [15, 0n]
    ] as [number, bigint][]) {
      bo(3n, [11, 2n], mark)
      expect(speaker.outsiders(T0)).toBe('none')
      // Let in by a record that leaves the marks out.
      bo(1n)
      expect(speaker.outsiders(T0)).toBe('some')
      bo(6n)
      expect(speaker.outsiders(T0)).toBe('none')
      list(sync(host, bot))
    }
  })

  it('does not know of somebody whose fields were not read, and logs the first person who is not signed in (§8.5)', () => {
    const logs: [string, unknown][] = []
    const { speaker, list, channel } = chatting(true, (event, fields) => logs.push([event, fields]))
    list(
      sync(
        user('dev/1', 'Ana', [[11, 2n]]),
        user('dev/9', 'Notetaker', [
          [7, 'x'],
          [15, 1n]
        ])
      )
    )
    channel(collections([], [user('dev/2', 'Bo')]))
    expect(speaker.outsiders(T0)).toBe('unknown')
    channel(collections([], [user('dev/2', 'Bo', [[11, 2n]])]))
    expect(speaker.outsiders(T0)).toBe('none')
    for (const id of ['dev/3', 'dev/4']) channel(collections([], [user(id, 'Cy', [[15, 1n]])]))
    expect(speaker.outsiders(T0)).toBe('some')
    expect(logs.filter(([event]) => event === 'anonymous-person-seen')).toEqual([
      ['anonymous-person-seen', { marks: { anonymous: 1 } }]
    ])
  })

  it('no longer knows once somebody more could not be recorded, for the rest of the call (§8.5)', () => {
    const { speaker, list, channel } = chatting()
    list(sync(user('dev/0', 'Ana', [[11, 2n]]), user('dev/1', 'Notetaker', [[7, 'x']])))
    const gone = (id: number): Field => [
      2,
      [
        [1, `dev/${id}`],
        [2, 'Bo'],
        [4, 6n],
        [11, 2n]
      ]
    ]
    const left = Array.from({ length: 998 }, (_, i) => gone(i + 2))
    channel(collections([], left))
    expect(speaker.outsiders(T0)).toBe('none')
    // Who is known already changes nothing.
    channel(collections([], [gone(2)]))
    expect(speaker.outsiders(T0)).toBe('none')
    channel(collections([], [user('dev/1000', 'Cy', [[8, 1n]])]))
    expect(speaker.outsiders(T0)).toBe('unknown')
    list(sync(user('dev/0', 'Ana', [[11, 2n]]), user('dev/1', 'Notetaker', [[7, 'x']])))
    expect(speaker.outsiders(T0)).toBe('unknown')
  })

  it('keeps the marks when a change leaves them out, and logs no number too large for an enum', () => {
    const { speaker, list, channel } = chatting()
    list(sync(user('dev/1', 'Ana', [[51, 123_456n]]), user('dev/9', 'Notetaker', [[7, 'x']])))
    channel(collections([], [user('dev/1', 'Ana')]))
    expect(speaker.marks(T0)).toEqual({ self: null, others: [{ people: 1, trust: -1 }] })
  })

  it("counts each message once by route, whose it is, and whether another's has a name and a time", () => {
    const { speaker, list, channel } = chatting()
    list(sync(...people))
    const own = chatMessage('msg/1', [[2, 'dev/9']], BigInt(T0) * 1000n)
    const named = chatMessage('msg/2', [[2, 'dev/2']], BigInt(T0) * 1000n)
    const strange = chatMessage('msg/3', [[2, 'dev/77']])
    const nobody = chatMessage('msg/4', [])
    channel(chatChange(own, named))
    channel(chatChange(named, strange, nobody))
    list(pb([[3, [[2, [own, named]]]]]))
    expect(speaker.chatCount.read()).toEqual({
      channel: { own: 1, others: 2, unknown: 1, named: 1, timed: 1 },
      list: { own: 1, others: 1, unknown: 0, named: 1, timed: 1 },
      sections: { channel: { 4: 2 }, list: { 2: 1, 3: 1 } }
    })
  })

  it('looks at no chat where the chat is not read, and still counts which parts came', () => {
    const { speaker, channel } = chatting(false)
    channel(chatChange(chatMessage('msg/1', [[2, 'dev/2']])))
    expect(speaker.chatCount.read()).toEqual({ sections: { channel: { 4: 1 }, list: {} } })
  })
})
