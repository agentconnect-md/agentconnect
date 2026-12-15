import { describe, expect, it } from 'vitest'
import {
  aimPoint,
  HumanInput,
  MOVE_MAX_MS,
  MOVE_MIN_MS,
  moveDurationMs,
  pointerPath,
  type InputSink,
  type KeyInput,
  type MouseInput
} from '../src/input.js'
import { FakeClock, seededRng } from './fakes.js'

function recorder(clock: FakeClock) {
  const events: { at: number; mouse?: MouseInput; key?: KeyInput; insert?: string }[] = []
  const sink: InputSink = {
    mouse: async (mouse) => void events.push({ at: clock.now(), mouse }),
    key: async (key) => void events.push({ at: clock.now(), key }),
    insertText: async (insert) => void events.push({ at: clock.now(), insert })
  }
  return { events, sink }
}

describe('pointerPath', () => {
  it('ends exactly on the target, in time order, within the Fitts duration bounds', () => {
    const rng = seededRng(1)
    for (let i = 0; i < 500; i++) {
      const from = { x: Math.round(rng() * 1900), y: Math.round(rng() * 1000) }
      const to = { x: Math.round(rng() * 1900), y: Math.round(rng() * 1000) }
      const steps = pointerPath(from, to, 10 + rng() * 200, rng)
      if (from.x === to.x && from.y === to.y) {
        expect(steps).toEqual([])
        continue
      }
      expect(steps.at(-1)).toMatchObject(to)
      for (let s = 1; s < steps.length; s++) expect(steps[s]!.at).toBeGreaterThanOrEqual(steps[s - 1]!.at)
      expect(steps.at(-1)!.at).toBeLessThanOrEqual(MOVE_MAX_MS)
    }
  })

  it('keeps every Fitts duration within its bounds', () => {
    const rng = seededRng(11)
    for (let i = 0; i < 2000; i++) {
      const duration = moveDurationMs(rng() * 3000, 1 + rng() * 300, rng)
      expect(duration).toBeGreaterThanOrEqual(MOVE_MIN_MS)
      expect(duration).toBeLessThanOrEqual(MOVE_MAX_MS)
    }
  })

  it('takes longer for a far, small target than for a near, large one', () => {
    const rng = seededRng(2)
    const mean = (distance: number, size: number) =>
      Array.from({ length: 200 }, () => moveDurationMs(distance, size, rng)).reduce((a, b) => a + b) / 200
    expect(mean(1500, 20)).toBeGreaterThan(mean(100, 200) + 200)
  })

  it('curves off the straight line between the ends', () => {
    const rng = seededRng(3)
    const bows = Array.from({ length: 50 }, () => {
      const steps = pointerPath({ x: 0, y: 500 }, { x: 1000, y: 500 }, 40, rng)
      return Math.max(...steps.map((step) => Math.abs(step.y - 500)))
    })
    expect(Math.max(...bows)).toBeGreaterThan(10)
  })
})

describe('aimPoint', () => {
  it('lands inside the box, away from its edges', () => {
    const rng = seededRng(4)
    const rect = { x: 100, y: 200, width: 120, height: 40 }
    for (let i = 0; i < 500; i++) {
      const { x, y } = aimPoint(rect, rng)
      expect(x).toBeGreaterThanOrEqual(Math.floor(100 + 120 * 0.22))
      expect(x).toBeLessThanOrEqual(Math.ceil(220 - 120 * 0.22))
      expect(y).toBeGreaterThanOrEqual(Math.floor(200 + 40 * 0.22))
      expect(y).toBeLessThanOrEqual(Math.ceil(240 - 40 * 0.22))
    }
  })
})

describe('HumanInput', () => {
  it('moves along the path in monotonic time and presses with human gaps', async () => {
    const clock = new FakeClock()
    const { events, sink } = recorder(clock)
    const hand = new HumanInput(sink, { rng: seededRng(5), clock, start: { x: 10, y: 10 } })
    await hand.moveTo({ x: 800, y: 400 }, 40)
    const started = clock.now()
    await hand.press()
    const moves = events.filter((event) => event.mouse?.type === 'mouseMoved')
    expect(moves.at(-1)!.mouse).toMatchObject({ x: 800, y: 400, buttons: 0 })
    for (let i = 1; i < events.length; i++) expect(events[i]!.at).toBeGreaterThanOrEqual(events[i - 1]!.at)
    const press = events.find((event) => event.mouse?.type === 'mousePressed')!
    const release = events.find((event) => event.mouse?.type === 'mouseReleased')!
    expect(press.mouse).toMatchObject({ x: 800, y: 400, button: 'left', buttons: 1, clickCount: 1 })
    expect(release.mouse).toMatchObject({ x: 800, y: 400, button: 'left', buttons: 0 })
    expect(press.at - started).toBeGreaterThanOrEqual(25)
    expect(press.at - started).toBeLessThanOrEqual(160)
    expect(release.at - press.at).toBeGreaterThanOrEqual(35)
    expect(release.at - press.at).toBeLessThanOrEqual(90)
    expect(hand.pointer).toEqual({ x: 800, y: 400 })
  })

  it('types key by key, holding Shift around capitals, and inserts what no US key types', async () => {
    const clock = new FakeClock()
    const { events, sink } = recorder(clock)
    const hand = new HumanInput(sink, { rng: seededRng(6), clock })
    await hand.type('Ab 1!é')
    const keys = events.flatMap((event): (KeyInput | string)[] =>
      event.key ? [event.key] : event.insert ? [event.insert] : []
    )
    expect(keys).toEqual([
      expect.objectContaining({ type: 'rawKeyDown', key: 'Shift', modifiers: 8 }),
      expect.objectContaining({
        type: 'keyDown',
        key: 'A',
        code: 'KeyA',
        text: 'A',
        modifiers: 8,
        windowsVirtualKeyCode: 65
      }),
      expect.objectContaining({ type: 'keyUp', key: 'A', modifiers: 8 }),
      expect.objectContaining({ type: 'keyUp', key: 'Shift', modifiers: 0 }),
      expect.objectContaining({ type: 'keyDown', key: 'b', code: 'KeyB', text: 'b', modifiers: 0 }),
      expect.objectContaining({ type: 'keyUp', key: 'b' }),
      expect.objectContaining({ type: 'keyDown', key: ' ', code: 'Space', text: ' ' }),
      expect.objectContaining({ type: 'keyUp', key: ' ' }),
      expect.objectContaining({ type: 'keyDown', key: '1', code: 'Digit1', text: '1' }),
      expect.objectContaining({ type: 'keyUp', key: '1' }),
      expect.objectContaining({ type: 'rawKeyDown', key: 'Shift' }),
      expect.objectContaining({ type: 'keyDown', key: '!', code: 'Digit1', text: '!', modifiers: 8 }),
      expect.objectContaining({ type: 'keyUp', key: '!' }),
      expect.objectContaining({ type: 'keyUp', key: 'Shift' }),
      'é'
    ])
    const downs = events.filter((event) => event.key?.type === 'keyDown')
    for (let i = 1; i < downs.length; i++) expect(downs[i]!.at - downs[i - 1]!.at).toBeGreaterThanOrEqual(45)
  })

  it('clears a field with select-all and Backspace, using Meta on macOS', async () => {
    const clock = new FakeClock()
    const linux = recorder(clock)
    await new HumanInput(linux.sink, { rng: seededRng(8), clock, platform: 'linux' }).clearField()
    expect(linux.events.map((event) => event.key?.key)).toEqual([
      'Control',
      'a',
      'a',
      'Control',
      'Backspace',
      'Backspace'
    ])
    expect(linux.events[1]!.key).toMatchObject({ modifiers: 2 })
    const mac = recorder(clock)
    await new HumanInput(mac.sink, { rng: seededRng(8), clock, platform: 'darwin' }).clearField()
    expect(mac.events[1]!.key).toMatchObject({ key: 'a', modifiers: 4, commands: ['selectAll'] })
  })

  it('drifts inside the viewport', async () => {
    const clock = new FakeClock()
    const { sink } = recorder(clock)
    const hand = new HumanInput(sink, { rng: seededRng(9), clock, start: { x: 30, y: 30 } })
    for (let i = 0; i < 20; i++) {
      await hand.drift({ width: 1280, height: 720 })
      expect(hand.pointer.x).toBeGreaterThanOrEqual(40)
      expect(hand.pointer.x).toBeLessThanOrEqual(1240)
      expect(hand.pointer.y).toBeGreaterThanOrEqual(80)
      expect(hand.pointer.y).toBeLessThanOrEqual(640)
    }
  })
})
