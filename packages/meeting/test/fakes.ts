// A virtual clock, a seeded RNG, a fake Meet page that replays scripted DOM scenes, and a fake child process.
import { PassThrough } from 'node:stream'
import type { RunningProcess } from '../src/audio.js'
import { linesShownScript, type BrowserLauncher, type BrowserSession } from '../src/join.js'
import type { Clock, InputSink, KeyInput, MouseInput, Rect } from '../src/input.js'
import { CHAT, CHAT_FIELD, CHAT_SEND, PEOPLE, matches, type Matcher } from '../src/meet-ui.js'
import {
  fillScript,
  pressScript,
  type Control,
  type ControlHit,
  type CookieSeen,
  type CookieToSet,
  type MeetPage,
  type PageLocation,
  type PageSnapshot
} from '../src/page.js'
import { ALONE_SCRIPT, PEOPLE_SCRIPT } from '../src/people.js'

const SCRIPT_PRESSES = [CHAT, CHAT_SEND, PEOPLE]

export const EPOCH = Date.UTC(2026, 0, 5, 9, 0, 0)

/** Time that passes only when someone sleeps; each sleep yields so concurrent work interleaves. */
export class FakeClock implements Clock {
  current = EPOCH
  now(): number {
    return this.current
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal?.aborted) this.current += Math.max(0, ms)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** mulberry32. */
export function seededRng(seed = 42): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface FakeControl {
  id?: string
  role?: Control['role']
  text?: string
  label?: string
  rect: Rect
  disabled?: boolean
  // Hidden until a press shows it; needs an id.
  hidden?: boolean
  // A scene to go to, or a change to make, when the control is clicked.
  press?: string | ((page: FakePage) => void)
  // Shown only while this holds, e.g. while a side panel is open.
  shown?: (page: FakePage) => boolean
}

export interface FakeScene {
  text?: string
  controls?: FakeControl[]
  // Moves on by itself after this long in the scene.
  after?: { ms: number; next: string }
  // The top frame's URL, and the URL of a load that failed when the scene is Chrome's error page.
  url?: string
  unreachableUrl?: string
  title?: string
  headings?: string[]
  entryField?: boolean
  // Cookies the browser holds from entering the scene on.
  cookies?: CookieSeen[]
  // Drops every cookie the browser held when the scene is entered.
  clearsCookies?: boolean
  // Drops the cookies of these names when the scene is entered, as a response clearing them would.
  dropsCookies?: string[]
}

export type Scenes = Record<string, FakeScene>

type Recorded =
  { kind: 'mouse'; event: MouseInput } | { kind: 'key'; event: KeyInput } | { kind: 'insert'; text: string }

let nextY = 100
/** A box for a control; each call gets its own row so controls never overlap. */
export const box = (): Rect => ({ x: 400, y: (nextY = nextY > 900 ? 100 : nextY + 60), width: 160, height: 40 })

export class FakePage implements MeetPage {
  readonly input: InputSink
  readonly navigated: string[] = []
  readonly recorded: Recorded[] = []
  readonly pressed: string[] = []
  readonly values = new Map<string, string>()
  readonly hidden = new Set<string>()
  closed = false
  scene: string | undefined
  readonly isolatedScripts: string[] = []
  // What a script in the join's own world returns.
  isolated: (expression: string) => unknown = () => null
  readonly peerCalls: { args: readonly unknown[]; peers: boolean }[] = []
  readonly cookiesSet: CookieToSet[] = []
  readonly jar: CookieSeen[] = []
  // Meet's one side panel, and the participant panel's rows: null when the list cannot be read.
  panel: 'people' | 'chat' | undefined
  // Whether Meet's own "only one here" line shows, as ALONE_SCRIPT reads it.
  alone = false
  // The chat's messages; a line sent while `chatStuck` stays in the field, as many times as a number says, and one sent while `chatHidden` does not show.
  readonly chat: string[] = []
  chatStuck: boolean | number = false
  chatHidden = false
  // How long the send button takes to send what is then in the field.
  sendDelayMs = 0
  // What the page script pressed, and whether the page takes nothing from it.
  readonly scripted: string[] = []
  scriptsIgnored = false
  people: string[] | null = ['Notetaker', 'Ada']
  // Answers the join's calls into the page's own world, as the test says.
  peerCall: (args: readonly unknown[], peers: boolean) => unknown = () => null
  private enteredAt = 0
  private sendAt: number | undefined
  private pointer = { x: 0, y: 0 }
  private down: FakeControl | undefined
  private focused: string | undefined
  private selectAll = false

  constructor(
    private readonly scenes: Scenes,
    private readonly start: string,
    private readonly clock: FakeClock,
    // The scene a navigation to a URL opens; the start scene without one.
    private readonly route?: (url: string) => string
  ) {
    for (const scene of Object.values(scenes))
      for (const control of scene.controls ?? []) if (control.hidden && control.id) this.hidden.add(control.id)
    this.input = {
      mouse: async (event) => this.mouse(event),
      key: async (event) => this.key(event),
      insertText: async (text) => {
        this.recorded.push({ kind: 'insert', text })
        this.type(text)
      }
    }
  }

  go(scene: string): void {
    if (!this.scenes[scene]) throw new Error(`no scene ${scene}`)
    this.scene = scene
    this.enteredAt = this.clock.now()
    if (this.scenes[scene]!.clearsCookies) this.jar.length = 0
    const drops = this.scenes[scene]!.dropsCookies ?? []
    for (let i = this.jar.length - 1; i >= 0; i--) if (drops.includes(this.jar[i]!.name)) this.jar.splice(i, 1)
    this.jar.push(...(this.scenes[scene]!.cookies ?? []))
  }

  async navigate(url: string): Promise<void> {
    this.navigated.push(url)
    this.go(this.route ? this.route(url) : this.start)
  }

  async setCookie(cookie: CookieToSet): Promise<void> {
    if (this.closed) throw new Error('page closed')
    this.cookiesSet.push(cookie)
    this.jar.push({ name: cookie.name, domain: new URL(cookie.url).hostname })
  }

  async cookies(_urls: readonly string[]): Promise<CookieSeen[]> {
    if (this.closed) throw new Error('page closed')
    this.advance()
    return [...this.jar]
  }

  async location(): Promise<PageLocation | null> {
    if (this.closed) return null
    this.advance()
    const scene = this.scene ? this.scenes[this.scene]! : {}
    return {
      url: scene.url ?? 'about:blank',
      ...(scene.unreachableUrl ? { unreachableUrl: scene.unreachableUrl } : {}),
      ...(scene.title ? { title: scene.title } : {})
    }
  }

  async snapshot(): Promise<PageSnapshot | null> {
    if (this.closed) return null
    this.advance()
    const scene = this.scene ? this.scenes[this.scene]! : {}
    return {
      text: scene.text ?? '',
      ...(scene.headings ? { headings: scene.headings } : {}),
      ...(scene.entryField ? { entryField: true } : {}),
      controls: this.visible().map((control) => this.describe(control)),
      viewport: { width: 1920, height: 960 }
    }
  }

  async controlAt(x: number, y: number): Promise<ControlHit | null> {
    const control = this.at(x, y)
    if (!control) return null
    const { role, text, label } = this.describe(control)
    return { role, text, label }
  }

  async evaluateIsolated(expression: string): Promise<unknown> {
    if (this.closed) return null
    this.isolatedScripts.push(expression)
    if (expression === PEOPLE_SCRIPT)
      return this.panel === 'people' && this.people ? { rows: this.people.length, names: [...this.people] } : null
    if (expression === ALONE_SCRIPT) return this.alone
    const pressed = SCRIPT_PRESSES.find((matcher) => expression === pressScript(matcher.role, matcher.name))
    if (pressed) {
      const control = this.scriptsIgnored ? undefined : this.named(pressed)
      if (!control) return false
      this.scripted.push(control.text || control.label || '')
      if (pressed === CHAT_SEND && this.sendDelayMs) this.sendAt = this.clock.now() + this.sendDelayMs
      else if (pressed === CHAT_SEND) this.submit()
      else this.act(control)
      return true
    }
    const filled = /const text = (".*");/.exec(expression)?.[1]
    if (filled) {
      const text = JSON.parse(filled) as string
      const field = this.named(CHAT_FIELD)
      if (this.scriptsIgnored || !field || expression !== fillScript(CHAT_FIELD.name, text)) return false
      this.focused = this.storageKey(field)
      this.values.set(this.focused, text)
      return true
    }
    const line = [...this.chat, ...this.values.values()].find((text) => text && expression === linesShownScript(text))
    if (line) {
      const open = this.visible().some((control) => control.label === 'Send a message')
      return open && !this.chatHidden ? this.chat.filter((text) => text === line).length : 0
    }
    return this.isolated(expression)
  }

  async callWithPeers(_functionDeclaration: string, args: readonly unknown[], peers: boolean): Promise<unknown> {
    if (this.closed) return null
    this.peerCalls.push({ args, peers })
    return this.peerCall(args, peers)
  }

  keyEvents(): KeyInput[] {
    return this.recorded.flatMap((entry) => (entry.kind === 'key' ? [entry.event] : []))
  }

  private advance(): void {
    if (this.sendAt !== undefined && this.clock.now() >= this.sendAt) {
      this.sendAt = undefined
      this.submit()
    }
    for (;;) {
      const after = this.scene ? this.scenes[this.scene]!.after : undefined
      if (!after || this.clock.now() - this.enteredAt < after.ms) return
      const enteredAt = this.enteredAt + after.ms
      this.go(after.next)
      this.enteredAt = enteredAt
    }
  }

  private visible(): FakeControl[] {
    const scene = this.scene ? this.scenes[this.scene]! : {}
    return (scene.controls ?? []).filter(
      (control) => (!control.id || !this.hidden.has(control.id)) && (control.shown?.(this) ?? true)
    )
  }

  private describe(control: FakeControl): Control {
    const role = control.role ?? 'button'
    return {
      role,
      text: control.text ?? '',
      label: control.label ?? '',
      rect: control.rect,
      disabled: control.disabled ?? false,
      ...(role === 'textbox' ? { value: this.values.get(this.storageKey(control)) ?? '' } : {})
    }
  }

  private storageKey(control: FakeControl): string {
    return control.id ?? control.label ?? control.text ?? ''
  }

  private at(x: number, y: number): FakeControl | undefined {
    return this.visible()
      .reverse()
      .find(({ rect }) => x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height)
  }

  private mouse(event: MouseInput): void {
    if (this.closed) throw new Error('page closed')
    this.recorded.push({ kind: 'mouse', event })
    this.pointer = { x: event.x, y: event.y }
    if (event.type === 'mousePressed') this.down = this.at(event.x, event.y)
    if (event.type !== 'mouseReleased') return
    const control = this.at(this.pointer.x, this.pointer.y)
    if (!control || control !== this.down) return
    this.act(control)
  }

  private act(control: FakeControl): void {
    this.pressed.push(control.text || control.label || '')
    if ((control.role ?? 'button') === 'textbox') this.focused = this.storageKey(control)
    if (typeof control.press === 'string') this.go(control.press)
    else control.press?.(this)
  }

  private named(matcher: Matcher): FakeControl | undefined {
    return this.visible().find((control) => !control.disabled && matches(matcher, this.describe(control)))
  }

  private submit(): void {
    // Meet sends nothing from an empty field.
    if (!this.values.get(this.focused!)) return
    if (this.chatStuck) {
      if (typeof this.chatStuck === 'number') this.chatStuck--
      return
    }
    this.chat.push(this.values.get(this.focused!) ?? '')
    this.values.set(this.focused!, '')
  }

  private key(event: KeyInput): void {
    if (this.closed) throw new Error('page closed')
    this.recorded.push({ kind: 'key', event })
    if (event.type === 'keyUp') return
    if (event.key === 'a' && event.modifiers & 6) this.selectAll = true
    else if (event.key === 'Backspace' && this.focused) {
      const value = this.values.get(this.focused) ?? ''
      this.values.set(this.focused, this.selectAll ? '' : value.slice(0, -1))
      this.selectAll = false
    } else if (event.key === 'Enter' && ['Send a message', 'chat-field'].includes(this.focused ?? '')) {
      this.submit()
    } else if (event.text && event.key !== 'Enter') this.type(event.text)
  }

  private type(text: string): void {
    if (!this.focused) return
    this.values.set(this.focused, (this.selectAll ? '' : (this.values.get(this.focused) ?? '')) + text)
    this.selectAll = false
  }
}

/** A launcher whose every attempt opens a fake page from the scenes of that attempt. */
export class FakeLauncher implements BrowserLauncher {
  readonly pages: FakePage[] = []
  readonly openedAt: number[] = []
  closed = 0
  disposed = 0
  // Lets a test give the page more abilities before the join uses it.
  onOpen: (page: FakePage) => void = () => undefined

  constructor(
    private readonly clock: FakeClock,
    private readonly attempt: (n: number) => { scenes: Scenes; start: string; route?: (url: string) => string } | Error
  ) {}

  async open(n: number): Promise<BrowserSession> {
    const plan = this.attempt(n)
    if (plan instanceof Error) throw plan
    const page = new FakePage(plan.scenes, plan.start, this.clock, plan.route)
    this.onOpen(page)
    this.pages.push(page)
    this.openedAt.push(this.clock.now())
    return {
      page,
      close: async () => {
        page.closed = true
        this.closed++
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed++
  }
}

/** A child process the test feeds and ends. */
export class FakeProcess implements RunningProcess {
  readonly stdout = new PassThrough()
  readonly exited: Promise<number | null>
  killed = 0
  private resolve!: (code: number | null) => void

  constructor(readonly args: string[] = []) {
    this.exited = new Promise((resolve) => (this.resolve = resolve))
  }

  write(data: Buffer): void {
    this.stdout.emit('data', data)
  }

  exit(code: number | null): void {
    this.stdout.end()
    this.resolve(code)
  }

  kill(): void {
    this.killed++
    this.exit(null)
  }
}
