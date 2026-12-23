import { describe, expect, it } from 'vitest'
import { matchShares, type Owner, type SeenTrack, type Share } from '../../src/runner/share.js'

const ADA: Share = { deviceId: 's1', presenter: 'Ada' }
const LEE: Share = { deviceId: 's2', presenter: 'Lee' }
const track = (i: number, more: Partial<SeenTrack> = {}): SeenTrack => ({
  i,
  type: '',
  ssrc: 100 + i,
  sources: [],
  w: 640,
  h: 360,
  bytes: 1,
  receiving: true,
  ...more
})
const marked = (i: number, more: Partial<SeenTrack> = {}) =>
  track(i, { type: 'screenshare', w: 1920, h: 1080, ...more })
const owners =
  (map: Record<number, Owner>) =>
  (id: number): Owner | undefined =>
    map[id]
const nobody = owners({})
const match = (...args: Parameters<typeof matchShares>) => Object.fromEntries(matchShares(...args))

describe('which streams are shared screens (§7.6)', () => {
  it('records every share on its own stream, by the stream’s number or its contributing source', () => {
    const tracks = [track(0), marked(1), marked(2, { sources: [77] })]
    const by = owners({ 100: 'camera', 101: ADA, 77: LEE })
    expect(match(tracks, [ADA, LEE], by)).toEqual({ 1: { share: ADA, sure: true }, 2: { share: LEE, sure: true } })
  })

  it('records nothing while nobody shares', () => {
    expect(match([track(0), track(1)], [], nobody)).toEqual({})
    expect(match([track(0)], null, nobody)).toEqual({})
  })

  it('takes the most likely stream when none is sure: one sign first, then the largest', () => {
    expect(match([track(0, { w: 1280, h: 720 }), marked(1)], [ADA], nobody)).toEqual({ 1: { share: ADA, sure: false } })
    expect(match([track(0, { w: 1280, h: 720 }), track(1)], [ADA], owners({ 101: ADA }))).toEqual({
      1: { share: ADA, sure: false }
    })
    expect(match([track(0), track(1, { w: 1280, h: 720 })], [ADA], nobody)).toEqual({ 1: { share: ADA, sure: false } })
  })

  it('never takes a stream that Meet’s list gives to a camera, unless it is marked as a share', () => {
    expect(match([track(0, { w: 1920, h: 1080 })], [ADA], owners({ 100: 'camera' }))).toEqual({})
    expect(match([marked(0), track(1)], [ADA], owners({ 100: 'camera', 101: 'camera' }))).toEqual({
      0: { share: ADA, sure: false }
    })
  })

  it('leaves a guess for the sure stream, and otherwise stays with it', () => {
    const guess = new Map([[0, ADA]])
    const large = track(1, { w: 1280, h: 720 })
    expect(match([track(0), large], [ADA], nobody, guess)).toEqual({ 0: { share: ADA, sure: false } })
    expect(match([track(0), marked(1)], [ADA], owners({ 101: ADA }), guess)).toEqual({ 1: { share: ADA, sure: true } })
  })

  it('keeps a paused share’s stream, and guesses no other one for it', () => {
    const paused = marked(0, { receiving: false })
    expect(match([paused, track(1)], [ADA], owners({ 100: ADA }))).toEqual({ 0: { share: ADA, sure: true } })
    // Its stream is gone while the list still shows it.
    expect(match([track(1)], [ADA], nobody, new Map(), new Set(['s1']))).toEqual({})
  })

  it('records a marked stream that Meet’s list does not explain, also while the list is unknown', () => {
    expect(match([marked(0)], null, nobody)).toEqual({ 0: { sure: false } })
    expect(match([marked(0), marked(1)], [ADA], owners({ 100: ADA }))).toEqual({
      0: { share: ADA, sure: true },
      1: { sure: false }
    })
    expect(match([marked(0, { receiving: false })], null, nobody)).toEqual({})
  })
})
