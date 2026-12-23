// Human-like pointer and keyboard input over DevTools input events (meeting-notetaker.md §2.1, §2.2).

/** A source of uniform numbers in [0, 1). */
export type Rng = () => number

/** Time as the join sees it; tests pass a virtual one. */
export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, ms))
      signal?.addEventListener('abort', done, { once: true })
    })
}

export interface Point {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** `Input.dispatchMouseEvent` parameters, in viewport CSS pixels. */
export interface MouseInput {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased'
  x: number
  y: number
  button: 'none' | 'left'
  buttons: number
  clickCount: number
}

/** `Input.dispatchKeyEvent` parameters. */
export interface KeyInput {
  type: 'keyDown' | 'keyUp' | 'rawKeyDown'
  key: string
  code: string
  windowsVirtualKeyCode: number
  modifiers: number
  text?: string
  unmodifiedText?: string
  commands?: string[]
}

/** Where input goes: a page's DevTools session, or a test's recorder. */
export interface InputSink {
  mouse(event: MouseInput): Promise<void>
  key(event: KeyInput): Promise<void>
  // `Input.insertText`, for a character no US key types, or a whole text at once.
  insertText(text: string): Promise<void>
}

export const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x))
export const uniform = (rng: Rng, lo: number, hi: number): number => lo + rng() * (hi - lo)

/** A normal sample (Box–Muller). */
export function gaussian(rng: Rng, mu: number, sd: number): number {
  const u = 1 - rng()
  const v = rng()
  return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** Bounds of a pointer move's duration, in ms. */
export const MOVE_MIN_MS = 160
export const MOVE_MAX_MS = 1200

/** Fitts's-law duration of a move of `distance` px onto a target `targetSize` px across. */
export function moveDurationMs(distance: number, targetSize: number, rng: Rng): number {
  const seconds =
    gaussian(rng, 0.09, 0.02) + gaussian(rng, 0.11, 0.02) * Math.log2(distance / Math.max(1, targetSize) + 1)
  return clamp(seconds * 1000, MOVE_MIN_MS, MOVE_MAX_MS)
}

export interface PathStep extends Point {
  // Milliseconds since the move started.
  at: number
}

/** A minimum-jerk path with a sideways bow that vanishes at both ends; the last step is exactly `to`. */
export function pointerPath(from: Point, to: Point, targetSize: number, rng: Rng): PathStep[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  if (distance < 1) return from.x === to.x && from.y === to.y ? [] : [{ ...to, at: 0 }]
  const duration = moveDurationMs(distance, targetSize, rng)
  const bow = gaussian(rng, 0, 0.06) * distance
  const nx = -dy / distance
  const ny = dx / distance
  const steps: PathStep[] = []
  let last = { x: from.x, y: from.y }
  let elapsed = 0
  while (elapsed < duration) {
    elapsed = Math.min(elapsed + uniform(rng, 6, 18), duration)
    const u = elapsed / duration
    const progress = 10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5
    const lateral = bow * Math.sin(Math.PI * u) ** 1.35
    const x = Math.round(from.x + dx * progress + nx * lateral)
    const y = Math.round(from.y + dy * progress + ny * lateral)
    if (x !== last.x || y !== last.y) {
      steps.push({ x, y, at: elapsed })
      last = { x, y }
    }
  }
  const end = steps.at(-1)
  if (!end || end.x !== to.x || end.y !== to.y) steps.push({ ...to, at: duration })
  return steps
}

/** Where a hand lands in a box: near its centre, never in its outer fifth. */
export function aimPoint(rect: Rect, rng: Rng): Point {
  const ix = rect.width * 0.22
  const iy = rect.height * 0.22
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  return {
    x: Math.round(clamp(gaussian(rng, cx, Math.max(0.5, rect.width / 7)), rect.x + ix, rect.x + rect.width - ix)),
    y: Math.round(clamp(gaussian(rng, cy, Math.max(0.5, rect.height / 7)), rect.y + iy, rect.y + rect.height - iy))
  }
}

const SHIFT = 8
const CONTROL = 2
const META = 4

interface KeyDef {
  key: string
  code: string
  vk: number
  shift: boolean
}

// The US layout: each unshifted character, then its shifted twin.
const ROWS: [string, string, string, number][] = [
  ['`', '~', 'Backquote', 192],
  ['-', '_', 'Minus', 189],
  ['=', '+', 'Equal', 187],
  ['[', '{', 'BracketLeft', 219],
  [']', '}', 'BracketRight', 221],
  ['\\', '|', 'Backslash', 220],
  [';', ':', 'Semicolon', 186],
  ["'", '"', 'Quote', 222],
  [',', '<', 'Comma', 188],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ...'1234567890'
    .split('')
    .map((digit, i): [string, string, string, number] => [
      digit,
      '!@#$%^&*()'[i]!,
      `Digit${digit}`,
      digit.charCodeAt(0)
    ]),
  ...'abcdefghijklmnopqrstuvwxyz'
    .split('')
    .map((ch): [string, string, string, number] => [
      ch,
      ch.toUpperCase(),
      `Key${ch.toUpperCase()}`,
      ch.toUpperCase().charCodeAt(0)
    ])
]

const KEYS = new Map<string, KeyDef>([[' ', { key: ' ', code: 'Space', vk: 32, shift: false }]])
for (const [plain, shifted, code, vk] of ROWS) {
  KEYS.set(plain, { key: plain, code, vk, shift: false })
  KEYS.set(shifted, { key: shifted, code, vk, shift: true })
}

/** The US key that types `ch`, or undefined when none does. */
export const keyFor = (ch: string): KeyDef | undefined => KEYS.get(ch)

const NAMED: Record<'Enter' | 'Backspace' | 'Shift' | 'Control' | 'Meta', Omit<KeyDef, 'shift'> & { text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
  Control: { key: 'Control', code: 'ControlLeft', vk: 17 },
  Meta: { key: 'Meta', code: 'MetaLeft', vk: 91 }
}

export interface HumanInputOptions {
  rng?: Rng
  clock?: Clock
  // Where the pointer starts, in viewport pixels.
  start?: Point
  platform?: NodeJS.Platform
}

/** One hand on one page: it tracks the pointer, moves along human paths and types key by key. */
export class HumanInput {
  private position: Point
  private readonly rng: Rng
  private readonly clock: Clock
  private readonly platform: NodeJS.Platform

  constructor(
    private readonly sink: InputSink,
    options: HumanInputOptions = {}
  ) {
    this.rng = options.rng ?? Math.random
    this.clock = options.clock ?? systemClock
    this.platform = options.platform ?? process.platform
    this.position = options.start ?? {
      x: Math.round(gaussian(this.rng, 960, 120)),
      y: Math.round(gaussian(this.rng, 640, 60))
    }
  }

  get pointer(): Point {
    return { ...this.position }
  }

  /** Puts the pointer where it starts, so the page sees a hover before the first move. */
  async place(): Promise<void> {
    await this.dispatchMove(this.position)
  }

  async moveTo(to: Point, targetSize = 40): Promise<void> {
    let at = 0
    for (const step of pointerPath(this.position, to, targetSize, this.rng)) {
      await this.clock.sleep(step.at - at)
      at = step.at
      await this.dispatchMove(step)
    }
  }

  /** Moves into a box at a human aim point; returns where the pointer landed. */
  async moveInto(rect: Rect): Promise<Point> {
    const target = aimPoint(rect, this.rng)
    await this.moveTo(target, Math.min(rect.width, rect.height))
    return target
  }

  /** A pause before pressing, then press and release with a short gap. */
  async press(): Promise<void> {
    await this.pause(clamp(gaussian(this.rng, 70, 25), 25, 160))
    await this.dispatchButton('mousePressed')
    await this.pause(uniform(this.rng, 35, 90))
    await this.dispatchButton('mouseReleased')
  }

  /** A small idle drift, kept inside the viewport. */
  async drift(viewport: { width: number; height: number }): Promise<void> {
    const x = clamp(this.position.x + Math.round(uniform(this.rng, -140, 140)), 40, Math.max(40, viewport.width - 40))
    const y = clamp(this.position.y + Math.round(uniform(this.rng, -90, 90)), 80, Math.max(80, viewport.height - 80))
    await this.moveTo({ x, y }, 200)
  }

  /** Types key by key with uneven gaps, a longer one after a space, now and then a pause, and Shift held around shifted keys. */
  async type(text: string): Promise<void> {
    await this.pause(uniform(this.rng, 250, 600))
    for (const ch of text) {
      const def = keyFor(ch)
      if (!def) {
        await this.sink.insertText(ch)
      } else {
        if (def.shift) {
          await this.sink.key(this.named('rawKeyDown', 'Shift', SHIFT))
          await this.pause(uniform(this.rng, 40, 90))
        }
        const modifiers = def.shift ? SHIFT : 0
        const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers }
        await this.sink.key({ type: 'keyDown', ...base, text: ch, unmodifiedText: ch })
        await this.pause(clamp(gaussian(this.rng, 85, 25), 35, 180))
        await this.sink.key({ type: 'keyUp', ...base })
        if (def.shift) {
          await this.pause(uniform(this.rng, 20, 60))
          await this.sink.key(this.named('keyUp', 'Shift', 0))
        }
      }
      let gap = clamp(gaussian(this.rng, 130, 50), 45, 350)
      if (ch === ' ') gap += uniform(this.rng, 80, 250)
      if (this.rng() < 0.06) gap += uniform(this.rng, 300, 900)
      await this.pause(gap)
    }
  }

  /** Enters a whole text in one step, as a paste does. */
  async insert(text: string): Promise<void> {
    await this.pause(uniform(this.rng, 250, 600))
    await this.sink.insertText(text)
  }

  /** Presses Enter or Backspace once. */
  async pressKey(name: 'Enter' | 'Backspace'): Promise<void> {
    await this.sink.key(this.named(name === 'Enter' ? 'keyDown' : 'rawKeyDown', name, 0))
    await this.pause(clamp(gaussian(this.rng, 85, 25), 35, 180))
    await this.sink.key(this.named('keyUp', name, 0))
  }

  /** Selects the focused field's text and deletes it. */
  async clearField(): Promise<void> {
    const mac = this.platform === 'darwin'
    const modifier = mac ? 'Meta' : 'Control'
    const flag = mac ? META : CONTROL
    await this.sink.key(this.named('rawKeyDown', modifier, flag))
    await this.pause(uniform(this.rng, 40, 90))
    const a = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: flag }
    await this.sink.key({ type: 'rawKeyDown', ...a, ...(mac ? { commands: ['selectAll'] } : {}) })
    await this.pause(uniform(this.rng, 50, 110))
    await this.sink.key({ type: 'keyUp', ...a })
    await this.sink.key(this.named('keyUp', modifier, 0))
    await this.pause(uniform(this.rng, 80, 200))
    await this.pressKey('Backspace')
  }

  async pause(ms: number): Promise<void> {
    await this.clock.sleep(ms)
  }

  private named(type: KeyInput['type'], name: keyof typeof NAMED, modifiers: number): KeyInput {
    const def = NAMED[name]
    return {
      type,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.vk,
      modifiers,
      ...(type === 'keyDown' && def.text ? { text: def.text, unmodifiedText: def.text } : {})
    }
  }

  private async dispatchMove(to: Point): Promise<void> {
    this.position = { x: to.x, y: to.y }
    await this.sink.mouse({ type: 'mouseMoved', x: to.x, y: to.y, button: 'none', buttons: 0, clickCount: 0 })
  }

  private async dispatchButton(type: 'mousePressed' | 'mouseReleased'): Promise<void> {
    const { x, y } = this.position
    await this.sink.mouse({ type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
  }
}
