import { describe, expect, it, vi } from 'vitest'
import type { MeetingScreenFileDto } from '@/lib/api'
import { followSound, playTime, shareFileAt, shareNumber, sharesAt, sharesOf, shareStretches } from './shared-screens'

const file = (share: number, startMs: number, endMs: number, presenter?: string, part = 1): MeetingScreenFileDto => ({
  part,
  share,
  startMs,
  endMs,
  ...(presenter ? { presenter } : {}),
  contentType: 'video/webm',
  bytes: 1,
  url: `https://store.example.test/${part}-${share}-${startMs}`,
  expiresAt: '2026-12-21T06:00:00.000Z'
})

describe('the shared screens of a recording', () => {
  const files = [
    file(1, 10_000, 610_000, 'Ada'),
    file(1, 610_400, 700_000, 'Ada'),
    file(1, 900_000, 950_000, 'Ada'),
    file(2, 650_000, 920_000, 'Grace'),
    file(3, 960_000, 970_000),
    file(1, 0, 5_000, 'Ada', 2)
  ]
  const shares = sharesOf(files, 1)
  const at = (ms: number) => sharesAt(shares, ms).map((s) => s.key)

  it('groups the files of a part by share, in the order the shares started', () => {
    expect(shares.map((s) => [s.key, s.startMs, s.endMs, s.files.length])).toEqual([
      ['1:1', 10_000, 950_000, 3],
      ['1:2', 650_000, 920_000, 1],
      ['1:3', 960_000, 970_000, 1]
    ])
  })

  it('shows who shares at a moment, the last to start last, and nobody between shares', () => {
    expect([at(9_999), at(10_000), at(660_000), at(920_000), at(955_000), at(970_000)]).toEqual([
      [],
      ['1:1'],
      ['1:1', '1:2'],
      ['1:1'],
      [],
      []
    ])
  })

  it('holds the last picture over a cut between two files, and shows none while the share was paused', () => {
    expect(shareFileAt(shares[0]!, 610_200)?.startMs).toBe(10_000)
    expect(shareFileAt(shares[0]!, 610_400)?.startMs).toBe(610_400)
    expect(shareFileAt(shares[0]!, 800_000)).toBeUndefined()
  })

  it('numbers shares of one name all through the recording where two of them are ever at once', () => {
    const three = sharesOf(
      [file(1, 0, 10, 'Ada'), file(2, 5, 20, 'Ada'), file(3, 15, 25, 'Ada'), file(4, 0, 25, 'Grace')],
      1
    )
    expect(three.map((s) => [s.key, shareNumber(three, s)])).toEqual([
      ['1:1', 1],
      ['1:4', undefined],
      ['1:2', 2],
      ['1:3', 3]
    ])
    const inTurn = sharesOf([file(1, 0, 10, 'Ada'), file(2, 10, 20, 'Ada')], 1)
    expect(inTurn.map((s) => shareNumber(inTurn, s))).toEqual([undefined, undefined])
  })

  it('takes shares that overlap or touch as one stretch, whoever shared', () => {
    expect(shareStretches(shares)).toEqual([
      { startMs: 10_000, endMs: 950_000 },
      { startMs: 960_000, endMs: 970_000 }
    ])
    const inside = sharesOf([file(1, 0, 90_000, 'Ada'), file(2, 10_000, 20_000, 'Grace'), file(3, 90_000, 95_000)], 1)
    expect(shareStretches(inside)).toEqual([{ startMs: 0, endMs: 95_000 }])
    // Between two shares there is no picture, however short that is.
    const apart = sharesOf([file(1, 0, 10_000, 'Ada'), file(2, 10_800, 20_000, 'Grace')], 1)
    expect(shareStretches(apart)).toHaveLength(2)
  })
})

describe('the picture in step with the sound', () => {
  const audio = (more = {}) => ({
    readyState: 4,
    seeking: false,
    paused: false,
    ended: false,
    currentTime: 60,
    playbackRate: 1,
    ...more
  })
  const video = (more = {}) => ({
    readyState: 4,
    seeking: false,
    paused: false,
    currentTime: 30,
    duration: 600,
    playbackRate: 1,
    pause: vi.fn(),
    play: vi.fn(async () => undefined),
    ...more
  })

  it('moves a picture that is far off, and lets one a little off catch up by its speed', () => {
    const far = video({ currentTime: 5 })
    followSound(far, audio(), -30)
    expect([far.currentTime, far.playbackRate]).toEqual([30, 1])
    const near = video({ currentTime: 29.5 })
    followSound(near, audio(), -30)
    expect([near.currentTime, near.playbackRate]).toEqual([29.5, 1.25])
    const there = video({ currentTime: 29.95, playbackRate: 1.25 })
    followSound(there, audio(), -30)
    expect([there.currentTime, there.playbackRate]).toEqual([29.95, 1])
  })

  it('starts and stops with the sound, and waits while the sound waits', () => {
    const paused = video({ paused: true })
    followSound(paused, audio(), -30)
    expect(paused.play).toHaveBeenCalledTimes(1)
    for (const still of [{ paused: true }, { readyState: 2 }, { seeking: true }, { ended: true }]) {
      const running = video({ currentTime: 29.5 })
      followSound(running, audio(still), -30)
      expect([running.pause.mock.calls.length, running.currentTime, running.play.mock.calls.length]).toEqual([1, 30, 0])
    }
  })

  it('stays on its last picture past its end, and moves nothing before either has loaded', () => {
    const over = video({ paused: true, currentTime: 20, duration: 20 })
    followSound(over, audio(), -30)
    expect([over.currentTime, over.play.mock.calls.length]).toEqual([20, 0])
    for (const [v, a] of [
      [video({ readyState: 0, currentTime: 0 }), audio()],
      [video({ currentTime: 12 }), audio({ readyState: 0, currentTime: 0 })]
    ] as const) {
      const was = v.currentTime
      followSound(v, a, -30)
      expect(v.currentTime).toBe(was)
    }
  })
})

it('writes a position with hours only where there are some', () => {
  expect([playTime(0), playTime(65.9), playTime(3_725)]).toEqual(['0:00', '1:05', '1:02:05'])
})
