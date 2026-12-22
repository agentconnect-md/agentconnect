import { Script, createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { CAPTION_ASKS, CAPTIONS_SCRIPT, captionsTake, readTaken, type CaptionBatch } from '../src/captions.js'
import { joinMeeting } from '../src/join.js'
import { CdpMeetPage, type CdpTransport } from '../src/page.js'
import { box, EPOCH, FakeClock, FakeLauncher, seededRng, type FakePage, type Scenes } from './fakes.js'

// Just enough DOM for the caption script: elements with children, innerText and `img` lookups.
class El {
  readonly children: El[] = []
  parentElement: El | null = null
  isConnected = true
  constructor(
    readonly tagName: string,
    public text = ''
  ) {}
  append(...kids: El[]): this {
    for (const kid of kids) {
      kid.parentElement = this
      this.children.push(kid)
    }
    return this
  }
  get innerText(): string {
    return this.children.length ? this.children.map((kid) => kid.innerText).join('\n') : this.text
  }
  querySelectorAll(selector: string): El[] {
    if (selector !== 'img') throw new Error(`unexpected selector ${selector}`)
    return this.children.flatMap((kid) => [...(kid.tagName === 'IMG' ? [kid] : []), ...kid.querySelectorAll('img')])
  }
}

/** A caption block as Meet draws it: an avatar and a name, then the words. */
function block(speaker: string, text: string): { el: El; say(text: string): void } {
  const words = new El('DIV', text)
  const el = new El('DIV').append(new El('DIV').append(new El('IMG'), new El('SPAN', speaker)), words)
  return { el, say: (next) => (words.text = next) }
}

interface Taken {
  region: boolean
  captions: { at: number; until?: number; speaker: string; text: string }[]
  settledBefore: number
  pending: boolean
}

// The caption script in a sandbox whose clock, region and timers the test drives.
function page() {
  let now = EPOCH
  let region: El | null = null
  const ticks: (() => void)[] = []
  const context = createContext({
    document: {
      querySelector: (selector: string) => (selector.includes('aption') ? region : null)
    },
    MutationObserver: class {
      observe(): void {}
    },
    setTimeout: () => 0,
    setInterval: (fn: () => void) => ticks.push(fn),
    Date: { now: () => now }
  })
  const run = (source: string): unknown => JSON.parse(JSON.stringify(runInContext(source, context) ?? null))
  expect(run(CAPTIONS_SCRIPT)).toBe(true)
  return {
    at: (ms: number) => (now = EPOCH + ms),
    // Meet redraws the region as a whole: the old one leaves the document.
    show: (...blocks: El[]) => {
      if (region) region.isConnected = false
      region = new El('DIV').append(...blocks)
    },
    hide: () => {
      if (region) region.isConnected = false
      region = null
    },
    scan: () => ticks.forEach((tick) => tick()),
    take: (flush = false) => run(captionsTake(flush)) as Taken,
    run
  }
}

describe('the caption script (meeting-notetaker.md §2.5)', () => {
  it('emits a block once, after it stops changing for 1.5 s, from when it began', () => {
    const p = page()
    const ada = block('Ada Lovelace', 'Hello')
    p.at(0)
    p.show(ada.el)
    p.scan()
    p.at(1000)
    ada.say('Hello everyone, welcome')
    p.scan()
    p.at(2000)
    expect(p.take()).toEqual({ region: true, captions: [], settledBefore: EPOCH, pending: true })
    p.at(2600)
    expect(p.take()).toEqual({
      region: true,
      captions: [{ at: EPOCH, until: EPOCH + 1000, speaker: 'Ada Lovelace', text: 'Hello everyone, welcome' }],
      settledBefore: EPOCH + 2600,
      pending: false
    })
    // Taken once: the next read holds nothing new.
    p.at(5000)
    expect(p.take().captions).toEqual([])
  })

  it('emits only the words added after a block settled, from when they began', () => {
    const p = page()
    const ada = block('Ada', 'First point.')
    p.show(ada.el)
    p.at(0)
    p.scan()
    p.at(2000)
    expect(p.take().captions).toEqual([{ at: EPOCH, until: EPOCH, speaker: 'Ada', text: 'First point.' }])
    p.at(4000)
    ada.say('First point. Second point.')
    p.scan()
    p.at(6000)
    expect(p.take().captions).toEqual([
      { at: EPOCH + 4000, until: EPOCH + 4000, speaker: 'Ada', text: 'Second point.' }
    ])
  })

  it('emits a block at once when it leaves the screen, and keeps one whose element was replaced', () => {
    const p = page()
    const ada = block('Ada', 'We ship on Friday')
    const grace = block('Grace', 'Agreed')
    p.at(0)
    p.show(ada.el, grace.el)
    p.scan()
    // Meet redraws Ada's block in a new element as Grace starts; the words continue, so it is the same block.
    p.at(500)
    const redrawn = block('Ada', 'We ship on Friday, after review')
    p.show(redrawn.el)
    p.scan()
    expect(p.take().captions).toEqual([{ at: EPOCH, until: EPOCH, speaker: 'Grace', text: 'Agreed' }])
    p.at(1000)
    p.hide()
    expect(p.take()).toEqual({
      region: false,
      captions: [{ at: EPOCH, until: EPOCH + 500, speaker: 'Ada', text: 'We ship on Friday, after review' }],
      settledBefore: EPOCH + 1000,
      pending: false
    })
  })

  it('splits a block whose speaker changes, and settles everything on a flush', () => {
    const p = page()
    const b = block('Ada', 'Over to you')
    p.at(0)
    p.show(b.el)
    p.scan()
    p.at(800)
    p.show(block('Grace', 'Thanks Ada').el)
    p.scan()
    p.at(900)
    const read = p.take()
    expect(read.captions).toEqual([{ at: EPOCH, until: EPOCH, speaker: 'Ada', text: 'Over to you' }])
    // Grace's block is still being spoken, so blocks from before it began may yet arrive.
    expect(read.settledBefore).toBe(EPOCH + 800)
    expect(read.pending).toBe(true)
    p.at(1000)
    expect(p.take(true).captions).toEqual([
      { at: EPOCH + 800, until: EPOCH + 800, speaker: 'Grace', text: 'Thanks Ada' }
    ])
  })

  it('reads blocks without avatars as the region children, skips one-line blocks, and clips long fields', () => {
    const p = page()
    const long = new El('DIV').append(new El('SPAN', 'S'.repeat(300)), new El('SPAN', 'w'.repeat(3000)))
    p.at(0)
    p.show(new El('DIV').append(new El('SPAN', 'only a name')), long)
    const [caption] = p.take(true).captions
    expect(caption!.speaker).toHaveLength(128)
    expect(caption!.text).toHaveLength(2000)
  })

  it('installs once, and parses as plain JavaScript', () => {
    const p = page()
    expect(p.run(CAPTIONS_SCRIPT)).toBe(true)
    expect(() => new Script(CAPTIONS_SCRIPT)).not.toThrow()
    expect(() => new Script(captionsTake(true))).not.toThrow()
  })
})

describe('readTaken', () => {
  it('checks and clips what the page answered, and reads a missing observer as null', () => {
    expect(readTaken(null)).toBeNull()
    expect(readTaken({ region: true })).toBeNull()
    expect(
      readTaken({
        region: true,
        captions: [
          { at: EPOCH, speaker: 'A'.repeat(200), text: 'hi' },
          { at: 'soon', speaker: 'B', text: 'dropped' },
          { at: EPOCH, until: EPOCH + 700, speaker: 'C', text: 'spoken' },
          { at: EPOCH, until: EPOCH - 1, speaker: 'D', text: 'ends before it starts' }
        ],
        settledBefore: EPOCH + 1000
      })
    ).toEqual({
      region: true,
      batch: {
        captions: [
          { at: new Date(EPOCH).toISOString(), speaker: 'A'.repeat(128), text: 'hi' },
          {
            at: new Date(EPOCH).toISOString(),
            until: new Date(EPOCH + 700).toISOString(),
            speaker: 'C',
            text: 'spoken'
          },
          { at: new Date(EPOCH).toISOString(), speaker: 'D', text: 'ends before it starts' }
        ],
        settledBefore: new Date(EPOCH + 1000).toISOString()
      },
      pending: false
    })
  })
})

// A call whose captions button shows the region when pressed, and that ends after two minutes.
function callScenes(withButton: boolean, chatOpen = false, chatToggle = false, buttonCovered = false): Scenes {
  const ccRect = box()
  return {
    call: {
      text: 'Meeting details',
      controls: [
        { label: 'Leave call', text: 'call_end', rect: box() },
        ...(chatOpen ? [{ id: 'chat-field', role: 'textbox' as const, label: 'Send a message', rect: box() }] : []),
        ...(chatToggle
          ? [
              {
                label: 'Chat with everyone',
                text: 'chat',
                rect: box(),
                press: (page: FakePage) => {
                  if (page.hidden.has('chat-field')) page.hidden.delete('chat-field')
                  else page.hidden.add('chat-field')
                }
              }
            ]
          : []),
        ...(withButton
          ? [
              {
                id: 'cc-on',
                label: 'Turn on captions (c)',
                text: 'closed_caption_off',
                rect: ccRect,
                press: (page: FakePage) => {
                  page.hidden.add('cc-on')
                  page.hidden.delete('cc-off')
                }
              },
              { id: 'cc-off', label: 'Turn off captions (c)', text: 'closed_caption', rect: box(), hidden: true }
            ]
          : []),
        // Something over the captions button, so a click on it misses.
        ...(buttonCovered ? [{ label: 'Tooltip', text: 'tooltip', rect: ccRect }] : [])
      ],
      after: { ms: 120_000, next: 'removed' }
    },
    removed: { text: "You've been removed from the meeting", controls: [] }
  }
}

// The page's caption world as the join sees it: injected once, then one batch per read.
function captionWorld(
  page: FakePage,
  clock: FakeClock,
  shown: (page: FakePage) => boolean,
  onRead: (flush: boolean) => Taken['captions']
) {
  let installed = false
  page.isolated = (expression) => {
    if (expression === CAPTIONS_SCRIPT) return (installed = true)
    if (!installed) return null
    const flush = expression.includes('take(true)')
    return { region: shown(page), captions: onRead(flush), settledBefore: clock.now() }
  }
}

// Meet's `c` shortcut, pressed with nothing focused, shows the caption region.
const shortcutPressed = (page: FakePage) =>
  page.keyEvents().some((event) => event.type === 'keyDown' && event.key === 'c')

function captionJoin(
  withButton: boolean,
  options: {
    leaveAfterMs?: number
    chatOpen?: boolean
    chatToggle?: boolean
    shortcutShows?: boolean
    buttonCovered?: boolean
  } = {}
) {
  const clock = new FakeClock()
  const launcher = new FakeLauncher(clock, () => ({
    scenes: callScenes(withButton, options.chatOpen, options.chatToggle, options.buttonCovered),
    start: 'call'
  }))
  const batches: CaptionBatch[] = []
  const events: string[] = []
  const reads: boolean[] = []
  const join = joinMeeting({
    code: 'abc-defg-hij',
    displayName: 'Notetaker',
    launcher,
    clock,
    rng: seededRng(3),
    onCaptions: (batch) => batches.push(batch),
    log: (event) => events.push(event)
  })
  const opened = new Promise<FakePage>((resolve) => {
    const poll = () => (launcher.pages[0] ? resolve(launcher.pages[0]) : setImmediate(poll))
    poll()
  })
  void opened.then((page) =>
    captionWorld(
      page,
      clock,
      (page) => (withButton && !page.hidden.has('cc-off')) || (options.shortcutShows === true && shortcutPressed(page)),
      (flush) => {
        reads.push(flush)
        return reads.length === 4 ? [{ at: clock.now() - 3000, speaker: 'Ada', text: 'Hello' }] : []
      }
    )
  )
  if (options.leaveAfterMs)
    void opened.then(async () => {
      while (clock.now() < EPOCH + options.leaveAfterMs!) await new Promise((resolve) => setImmediate(resolve))
      await join.leave()
    })
  return { join, batches, events, reads, opened, clock }
}

describe('captions in the call', () => {
  it('turns captions on with the button a few seconds in, then hands over settled blocks', async () => {
    const { join, batches, events, opened } = captionJoin(true)
    const final = await join.ended
    const page = await opened
    expect(final.state).toBe('ended')
    expect(page.pressed).toContain('closed_caption_off')
    expect(events).toEqual(expect.arrayContaining(['captions-asked', 'captions-on']))
    expect(events).not.toContain('captions-unavailable')
    const captions = batches.flatMap((batch) => batch.captions)
    expect(captions).toEqual([{ at: expect.any(String), speaker: 'Ada', text: 'Hello' }])
    // The script ran in the join's own world, never through a snapshot of the page's.
    expect(page.isolatedScripts.filter((script) => script === CAPTIONS_SCRIPT)).toHaveLength(1)
    // The page's removal ends the call; the last read settled what was still on screen.
    expect(page.isolatedScripts.at(-1)).toBe(captionsTake(true))
  })

  it("presses Meet's shortcut when no button shows, asks again, and only logs captions that never appear", async () => {
    const { join, events, opened } = captionJoin(false)
    await join.ended
    const page = await opened
    const presses = page.keyEvents().filter((event) => event.type === 'keyDown' && event.key === 'c')
    expect(presses).toHaveLength(CAPTION_ASKS)
    expect(events.filter((event) => event === 'captions-asked')).toHaveLength(CAPTION_ASKS)
    expect(events).toContain('captions-unavailable')
  })

  it('turns captions on with the shortcut when a later ask works', async () => {
    const { join, events, opened } = captionJoin(false, { shortcutShows: true })
    await join.ended
    expect(events).toEqual(expect.arrayContaining(['captions-asked', 'captions-on']))
    expect(events).not.toContain('captions-unavailable')
    expect((await opened).keyEvents().filter((event) => event.type === 'keyDown' && event.key === 'c')).toHaveLength(1)
  })

  it('never presses the shortcut while a chat field shows, which it would type into', async () => {
    const { join, events, opened } = captionJoin(false, { chatOpen: true })
    await join.ended
    expect((await opened).keyEvents()).toEqual([])
    expect(events).toContain('captions-blocked')
    expect(events).not.toContain('captions-asked')
  })

  it('never falls back to the shortcut while a chat field shows and a captions button click misses', async () => {
    const { join, events, opened } = captionJoin(true, { chatOpen: true, buttonCovered: true })
    await join.ended
    const page = await opened
    expect(page.keyEvents().filter((event) => event.type === 'keyDown')).toEqual([])
    expect(page.values.get('chat-field')).toBeUndefined()
    expect(events).toContain('captions-blocked')
    expect(events).not.toContain('captions-asked')
  })

  it('closes a chat panel left open after the notice, then turns captions on with the shortcut', async () => {
    const { join, events, opened } = captionJoin(false, { chatOpen: true, chatToggle: true, shortcutShows: true })
    await join.ended
    const page = await opened
    expect(page.pressed).toContain('chat')
    expect(page.hidden.has('chat-field')).toBe(true)
    expect(events).toEqual(expect.arrayContaining(['captions-blocked', 'captions-asked', 'captions-on']))
    // The keystroke reached the page, not the chat field.
    expect(page.values.get('chat-field')).toBeUndefined()
  })

  it('settles the blocks on screen before leaving on request', async () => {
    const { join, reads } = captionJoin(true, { leaveAfterMs: 30_000 })
    expect((await join.ended).detail).toBe('left the call')
    expect(reads.at(-1)).toBe(true)
  })

  it('asks for nothing without a listener', async () => {
    const clock = new FakeClock()
    const launcher = new FakeLauncher(clock, () => ({ scenes: callScenes(true), start: 'call' }))
    await joinMeeting({ code: 'abc-defg-hij', displayName: 'N', launcher, clock, rng: seededRng(3) }).ended
    expect(launcher.pages[0]!.isolatedScripts).toEqual([])
    expect(launcher.pages[0]!.pressed).not.toContain('closed_caption_off')
  })
})

describe('CdpMeetPage.evaluateIsolated', () => {
  it("runs scripts in one isolated world of the page's frame, and makes another when it goes", async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = []
    let world = 7
    let gone = false
    const fake: CdpTransport = {
      closed: false,
      send: (async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, params })
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p1', type: 'page' }] }
        if (method === 'Target.attachToTarget') return { sessionId: 's1' }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: ++world }
        if (method === 'Runtime.evaluate') {
          if (gone) {
            gone = false
            throw new Error('Cannot find context with specified id')
          }
          return { result: { value: params.contextId } }
        }
        return {}
      }) as CdpTransport['send'],
      on: () => () => undefined,
      onClose: () => undefined
    }
    const page = await CdpMeetPage.attach(fake)
    expect(await page.evaluateIsolated('1')).toBe(8)
    expect(await page.evaluateIsolated('2')).toBe(8)
    gone = true
    expect(await page.evaluateIsolated('3')).toBe(9)
    expect(sent.filter((entry) => entry.method === 'Page.createIsolatedWorld')).toEqual([
      { method: 'Page.createIsolatedWorld', params: { frameId: 'frame-1', worldName: 'agentconnect-meeting' } },
      { method: 'Page.createIsolatedWorld', params: { frameId: 'frame-1', worldName: 'agentconnect-meeting' } }
    ])
    expect(sent.some((entry) => entry.method === 'Runtime.enable')).toBe(false)
  })
})
