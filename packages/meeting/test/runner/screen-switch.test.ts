import { FakeClock } from '@agentconnect.md/connection'
import { describe, expect, it } from 'vitest'
import { MeetingChatError } from '../../src/join.js'
import {
  SCREEN_LINES,
  SCREEN_ONS_MAX,
  ScreenSwitch,
  typedCommand,
  type ScreenSwitchOptions
} from '../../src/runner/screen-switch.js'
import { flush } from './slot-fakes.js'

const T0 = 1_700_000_000_000

function harness(more: Partial<ScreenSwitchOptions> = {}) {
  const clock = new FakeClock(T0)
  const lines: string[] = []
  const turned: unknown[][] = []
  const logs: { event: string; fields?: Record<string, unknown> }[] = []
  const call = { sharing: false as boolean | null, cameAt: -Infinity, chat: undefined as Error | undefined, off: false }
  // Lines wait here while `hold` is set.
  let gate: Promise<void> | undefined
  let open = (): void => undefined
  const recorder = { recording: false, turn: (on: boolean) => void (recorder.recording = on) }
  let asked = 0
  const post = async (line: string) => {
    await gate
    if (call.chat) throw call.chat
    lines.push(line)
  }
  const sw = new ScreenSwitch({
    clock,
    screens: recorder,
    ons: 0,
    asks: true,
    post,
    repeat: () => post('joining line'),
    chatOff: async () => call.off,
    sharing: () => call.sharing,
    cameAt: () => call.cameAt,
    onTurned: (...turn) => turned.push(turn),
    onAsked: () => void asked++,
    log: (event, fields) => logs.push({ event, ...(fields ? { fields } : {}) }),
    ...more
  })
  sw.start()
  let id = 0
  return {
    sw,
    clock,
    call,
    lines,
    turned,
    logs,
    recorder,
    asked: () => asked,
    type: async (text: string) => {
      sw.chat({ id: `m${++id}`, texts: [text] })
      await flush()
    },
    pass: async (ms: number) => {
      for (let done = 0; done < ms; done += 1000) {
        clock.advance(1000)
        await flush()
      }
    },
    hold: () => void (gate = new Promise((resolve) => (open = resolve))),
    release: async () => {
      open()
      gate = undefined
      await flush()
    }
  }
}

describe('a command typed in the chat (§7.6)', () => {
  it.each([
    ['start video', true],
    ['  Start  Video! ', true],
    ['开始录像。', true],
    ['开始录像！', true],
    ['stop video.', false],
    ['STOP RECORDING', false],
    ['停止录像', false],
    ['please start video', undefined],
    ['start video now', undefined],
    ["don't stop video", undefined],
    ['start video?', undefined],
    [SCREEN_LINES.ask, undefined],
    [SCREEN_LINES.on, undefined],
    ['', undefined]
  ])('reads %j as %s', (text, on) => {
    expect(typedCommand(text)).toBe(on)
  })
})

describe('the switch for shared screens (§7.6)', () => {
  it('records only once its line is in the chat, and stops before its line is posted', async () => {
    const h = harness()
    h.hold()
    await h.type('start video')
    expect(h.recorder.recording).toBe(false)
    await h.release()
    expect(h.lines).toEqual([SCREEN_LINES.on])
    expect(h.recorder.recording).toBe(true)
    // One that changes nothing is ignored.
    await h.type('start video')
    h.hold()
    await h.type('stop video')
    expect(h.recorder.recording).toBe(false)
    await h.release()
    await h.type('stop video')
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.off])
    expect(h.turned).toEqual([
      [true, 'chat'],
      [false, 'chat']
    ])
  })

  it('stays off when a stop comes while the line of a start is being posted', async () => {
    const h = harness()
    h.hold()
    await h.type('start video')
    await h.type('stop video')
    await h.release()
    expect(h.recorder.recording).toBe(false)
    expect(h.turned).toEqual([])
  })

  it('asks for the lines it records on to be seen, and stays off when one was not', async () => {
    const seen: [string, boolean][] = []
    let unseen = true
    const h = harness({
      post: async (line, asked) => {
        seen.push([line, asked])
        if (asked && unseen) throw new MeetingChatError('chat_unseen', 'not there')
      }
    })
    await h.type('start video')
    expect(h.recorder.recording).toBe(false)
    expect(h.turned).toEqual([])
    unseen = false
    await h.type('start video')
    expect(h.recorder.recording).toBe(true)
    // The first may be in the chat after all, so what it says is taken back.
    expect(seen).toEqual([
      [SCREEN_LINES.on, true],
      [SCREEN_LINES.fault, false],
      [SCREEN_LINES.on, true]
    ])
  })

  it('stays off when the line cannot be posted, and can be tried again', async () => {
    const h = harness()
    h.call.chat = new MeetingChatError('chat_disabled', 'off')
    await h.type('start video')
    expect(h.recorder.recording).toBe(false)
    expect(h.sw.wanted).toBe(false)
    h.call.chat = undefined
    await h.type('start video')
    expect(h.recorder.recording).toBe(true)
  })

  it('asks once, after a share has been on for 5 seconds, and records nothing without an answer', async () => {
    const h = harness()
    h.call.sharing = true
    await h.pass(4000)
    h.call.sharing = false
    await h.pass(1000)
    h.call.sharing = true
    await h.pass(5000)
    expect(h.lines).toEqual([])
    await h.pass(1000)
    expect(h.lines).toEqual([SCREEN_LINES.ask])
    expect(h.asked()).toBe(1)
    h.call.sharing = false
    await h.pass(2000)
    h.call.sharing = true
    await h.pass(20_000)
    expect(h.lines).toHaveLength(1)
    expect(h.recorder.recording).toBe(false)
  })

  it.each([
    ['asked before', { asks: false }],
    ['turned on in an earlier browser', { ons: 1 }]
  ])('does not ask when it was %s', async (_, options) => {
    const h = harness(options)
    h.call.sharing = true
    await h.pass(20_000)
    expect(h.lines).toEqual([])
  })

  it('does not ask once somebody used the switch', async () => {
    const h = harness()
    await h.type('stop video')
    h.call.sharing = true
    await h.pass(20_000)
    expect(h.lines).toEqual([])
  })

  it('ignores a spoken command said before anything that touched the switch since', async () => {
    const h = harness()
    await h.pass(20_000)
    // Typed while it was off already: it changed nothing, and still counts.
    await h.type('stop video')
    await h.sw.turn(true, 'voice', { at: h.clock.now() - 2000 })
    expect(h.recorder.recording).toBe(false)
    await h.pass(5000)
    await h.sw.turn(true, 'voice', { at: h.clock.now() - 2000 })
    expect(h.recorder.recording).toBe(true)
    // An older spoken stop that was understood later.
    await h.sw.turn(false, 'voice', { at: h.clock.now() - 3000 })
    expect(h.recorder.recording).toBe(true)
    h.sw.fault('sound')
    await h.sw.turn(true, 'voice', { at: h.clock.now() - 1000 })
    expect(h.recorder.recording).toBe(false)
    // Said before this browser was there.
    const next = harness()
    await next.sw.turn(true, 'voice', { at: T0 - 1 })
    expect(next.recorder.recording).toBe(false)
  })

  it('can be turned on ten times in a meeting, and always off', async () => {
    const h = harness({ ons: SCREEN_ONS_MAX - 1 })
    await h.type('start video')
    await h.type('stop video')
    expect(h.recorder.recording).toBe(false)
    await h.type('start video')
    expect(h.recorder.recording).toBe(false)
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.off])
  })

  it('says a fault, and that a share cannot be recorded once', async () => {
    const h = harness()
    await h.type('start video')
    h.sw.missed()
    h.sw.missed()
    h.sw.fault('memory')
    await flush()
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.missed, SCREEN_LINES.fault])
    expect(h.turned.at(-1)).toEqual([false, 'fault', 'memory'])
  })

  it('tells a presenter who came later before their share may be recorded', async () => {
    const h = harness()
    await h.type('start video')
    expect(h.sw.told(undefined)).toBe(true)
    await h.pass(3000)
    h.call.cameAt = h.clock.now()
    expect(h.sw.told(undefined)).toBe(false)
    h.hold()
    await h.pass(2000)
    expect(h.sw.told(undefined)).toBe(false)
    await h.release()
    expect(h.lines).toEqual([SCREEN_LINES.on, 'joining line'])
    expect(h.sw.told(undefined)).toBe(true)
    // Somebody who came while that line was being posted has not seen it.
    h.call.cameAt = h.clock.now()
    expect(h.sw.told(undefined)).toBe(false)
  })

  it('goes off when people who came later cannot be told, but not while only audio is recorded', async () => {
    const h = harness()
    h.call.chat = new MeetingChatError('chat_failed', 'x')
    await h.sw.repeat()
    expect(h.turned).toEqual([])
    h.call.chat = undefined
    await h.type('start video')
    h.call.chat = new MeetingChatError('chat_failed', 'x')
    await h.sw.repeat()
    expect(h.recorder.recording).toBe(false)
    expect(h.turned.at(-1)).toEqual([false, 'fault', 'line'])
  })

  it('checks once a minute that chat still works, and goes off when it does not', async () => {
    const h = harness()
    await h.type('start video')
    h.call.off = true
    await h.pass(61_000)
    h.call.off = false
    await h.pass(10_000)
    // Hidden for a moment only.
    expect(h.recorder.recording).toBe(true)
    h.call.off = true
    await h.pass(55_000)
    expect(h.recorder.recording).toBe(true)
    await h.pass(6000)
    expect(h.recorder.recording).toBe(false)
    expect(h.turned.at(-1)).toEqual([false, 'fault', 'chat_off'])
  })

  it('takes a start the bot posted for the agent for nobody’s command, a stop always, and a repeated message once', async () => {
    const h = harness()
    h.sw.posting('Start video')
    await h.type('Start video')
    expect(h.recorder.recording).toBe(false)
    expect(h.logs.filter((l) => l.event === 'screen-own-line-read')).toHaveLength(1)
    await h.pass(31_000)
    h.sw.chat({ id: 'same', texts: ['start video'] })
    await flush()
    h.sw.posting('stop video')
    await h.type('stop video')
    expect(h.recorder.recording).toBe(false)
    h.sw.chat({ id: 'same', texts: ['start video'] })
    await flush()
    expect(h.recorder.recording).toBe(false)
  })

  it('logs no text of the chat', async () => {
    const h = harness()
    await h.type('the secret plan')
    await h.type('start video')
    expect(JSON.stringify(h.logs)).not.toMatch(/secret|start video/)
  })

  it('does nothing after the attempt ended, also with a line on its way', async () => {
    const h = harness()
    h.hold()
    await h.type('start video')
    h.sw.close()
    await h.release()
    await h.type('start video')
    h.sw.fault('sound')
    expect(h.recorder.recording).toBe(false)
    expect(h.turned).toEqual([])
  })
})
