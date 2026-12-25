import { FakeClock } from '@agentconnect.md/connection'
import { describe, expect, it } from 'vitest'
import type { ChatPlace } from '../../src/chat-watch.js'
import { MeetingChatError } from '../../src/join.js'
import { typedCommand } from '../../src/runner/chat-commands.js'
import { SCREEN_LINES, SCREEN_ONS_MAX, type ScreenSwitchOptions } from '../../src/runner/screen-switch.js'
import { Switches } from '../../src/runner/switches.js'
import { flush } from './slot-fakes.js'

const T0 = 1_700_000_000_000

function harness({ post: posted, ...more }: Partial<ScreenSwitchOptions> = {}) {
  const clock = new FakeClock(T0)
  const lines: string[] = []
  const turned: unknown[][] = []
  const logs: { event: string; fields?: Record<string, unknown> }[] = []
  const call = { sharing: false as boolean | null, cameAt: -Infinity, chat: undefined as Error | undefined, off: false }
  // Lines wait here while `hold` is set.
  let gate: Promise<void> | undefined
  let open = (): void => undefined
  const covers: unknown[] = []
  const recorder = {
    recording: false,
    turn: (on: boolean, covered?: boolean) => {
      recorder.recording = on
      if (on) covers.push(covered)
    }
  }
  let asked = 0
  const post = async (line: string) => {
    await gate
    if (call.chat) throw call.chat
    lines.push(line)
  }
  const log = (event: string, fields?: Record<string, unknown>) => logs.push({ event, ...(fields ? { fields } : {}) })
  const all = new Switches({
    clock,
    channel: () => ({ messages: 7, chat: 2 }),
    log,
    post: posted ?? post,
    audio: { ons: 0, onTurned: () => undefined },
    screen: {
      screens: recorder,
      ons: 0,
      asks: true,
      repeat: () => post('joining line'),
      chatOff: async () => call.off,
      sharing: () => call.sharing,
      cameAt: () => call.cameAt,
      onTurned: (...turn) => turned.push(turn),
      onAsked: () => void asked++,
      ...more
    }
  })
  void all.audio.begin(false)
  const sw = all.screen!
  sw.start()
  let id = 0
  return {
    all,
    sw,
    clock,
    call,
    lines,
    turned,
    logs,
    recorder,
    covers,
    asked: () => asked,
    type: async (text: string) => {
      all.chat({ id: `m${++id}`, texts: [text] })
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
    ['start video', 'start_video'],
    ['  Start  Video! ', 'start_video'],
    ['开始录像。', 'start_video'],
    ['开始录像！', 'start_video'],
    ['stop video.', 'stop_video'],
    ['STOP RECORDING', 'stop_all'],
    ['停止录像', 'stop_video'],
    ['开始录屏', 'start_video'],
    ['停止录屏', 'stop_video'],
    ['关闭录屏。', 'stop_video'],
    ['打开录屏', 'start_video'],
    ['Start audio.', 'start_audio'],
    ['开始录音', 'start_audio'],
    ['打开录音！', 'start_audio'],
    ['stop audio', 'stop_audio'],
    ['停止录音', 'stop_audio'],
    ['关闭录音', 'stop_audio'],
    ['录屏', undefined],
    ['please start video', undefined],
    ['start video now', undefined],
    ["don't stop video", undefined],
    ['start video?', undefined],
    [SCREEN_LINES.ask, undefined],
    [SCREEN_LINES.on, undefined],
    [SCREEN_LINES.share('stop video'), undefined],
    ['', undefined]
  ])('reads %j as %s', (text, command) => {
    expect(typedCommand(text)).toBe(command)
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
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.off(true)])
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
      [SCREEN_LINES.fault(true), false],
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
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.off(true)])
  })

  it('says a fault, and that a share cannot be recorded once', async () => {
    const h = harness()
    await h.type('start video')
    h.sw.missed()
    h.sw.missed()
    h.sw.fault('memory')
    await flush()
    expect(h.lines).toEqual([SCREEN_LINES.on, SCREEN_LINES.missed(true), SCREEN_LINES.fault(true)])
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
    const announced = h.sw.announce({ deviceId: 's1', presenter: 'Ada' })
    await h.pass(2000)
    expect(h.sw.told(undefined)).toBe(false)
    await h.release()
    // The joining line speaks for the share too.
    expect(await announced).toBe(true)
    expect(h.lines).toEqual([SCREEN_LINES.on, 'joining line'])
    expect(h.sw.told(undefined)).toBe(true)
    // Somebody who came while that line was being posted has not seen it.
    h.call.cameAt = h.clock.now()
    expect(h.sw.told(undefined)).toBe(false)
  })

  it('says that a share is recorded, with its presenter where known, and goes off when that cannot be said', async () => {
    const h = harness()
    await h.type('start video')
    expect(await h.sw.announce({ deviceId: 's1', presenter: ' Ada\n Lovelace ' })).toBe(true)
    expect(await h.sw.announce(undefined)).toBe(true)
    expect(h.lines.slice(1)).toEqual([
      'I\'m recording Ada Lovelace\'s shared screen now. Type "stop video" to stop.',
      'I\'m recording a shared screen now. Type "stop video" to stop.'
    ])
    // A stop while the line is on its way wins.
    h.hold()
    const late = h.sw.announce(undefined)
    await h.type('stop video')
    await h.release()
    expect(await late).toBe(false)
    await h.type('start video')
    h.call.chat = new MeetingChatError('chat_unseen', 'x')
    expect(await h.sw.announce(undefined)).toBe(false)
    expect(h.recorder.recording).toBe(false)
    expect(h.turned.at(-1)).toEqual([false, 'fault', 'line'])
  })

  it('takes the line that it is on for one about the shares on now, but not the joining line', async () => {
    const h = harness()
    await h.sw.turn(true, 'join', { post: async () => undefined })
    await h.type('stop video')
    await h.type('start video')
    expect(h.covers).toEqual([false, true])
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
    h.all.posting('Start video')
    await h.type('Start video')
    expect(h.recorder.recording).toBe(false)
    expect(h.logs.filter((l) => l.event === 'chat-own-line-read')).toHaveLength(1)
    await h.pass(31_000)
    h.all.chat({ id: 'same', texts: ['start video'] })
    await flush()
    h.all.posting('stop video')
    await h.type('stop video')
    expect(h.recorder.recording).toBe(false)
    h.all.chat({ id: 'same', texts: ['start video'] })
    await flush()
    expect(h.recorder.recording).toBe(false)
  })

  // What the page shows, `ago` ms before it is read.
  const show = async (h: ReturnType<typeof harness>, on: boolean, ago = 0, place: ChatPlace = 'popup') => {
    h.all.shown({ command: on ? 'start_video' : 'stop_video', at: h.clock.now() - ago, place })
    await flush()
  }

  it('obeys a command that only the page showed, and one found in both places once', async () => {
    const h = harness()
    await h.pass(20_000)
    await show(h, true, 1000)
    // Meet draws the pop-up twice.
    await show(h, true, 1000)
    expect(h.recorder.recording).toBe(true)
    // The channel has it later than the page, or sooner.
    await h.type('start video')
    await h.pass(5000)
    await h.type('stop video')
    await h.type('start video')
    await show(h, false)
    expect(h.recorder.recording).toBe(true)
    expect(h.turned).toEqual([
      [true, 'chat'],
      [false, 'chat'],
      [true, 'chat']
    ])
    expect(h.logs.filter((l) => l.event === 'chat-command').map((l) => l.fields)).toEqual([
      { command: 'start_video', place: 'popup', again: false, messages: 7, chat: 2 },
      { command: 'start_video', place: 'channel', again: true, messages: 7, chat: 2 },
      { command: 'stop_video', place: 'channel', again: false, messages: 7, chat: 2 },
      { command: 'start_video', place: 'channel', again: false, messages: 7, chat: 2 },
      { command: 'stop_video', place: 'popup', again: true, messages: 7, chat: 2 }
    ])
  })

  it('does not start again when the page draws an old start again, nor on words outside the chat', async () => {
    const h = harness()
    await h.pass(20_000)
    await show(h, true)
    await h.pass(3000)
    await show(h, false)
    await h.pass(3000)
    await show(h, true)
    await show(h, true, 0, 'other')
    expect(h.recorder.recording).toBe(false)
    expect(h.logs.at(-1)).toEqual({ event: 'chat-command-ignored', fields: { command: 'start_video', place: 'other' } })
  })

  it.each([
    ['page', 3000],
    ['channel', 3000],
    ['page', 1000],
    ['channel', 1000],
    ['page twice', 1000]
  ])('takes a stop after a restart for a new one, second on the %s', async (second, gap) => {
    const h = harness()
    await h.pass(20_000)
    await h.type('start video')
    await h.pass(16_000)
    await (second === 'page' ? h.type('stop video') : show(h, false))
    h.clock.advance(gap / 2)
    await h.type('start video')
    expect(h.recorder.recording).toBe(true)
    h.clock.advance(gap / 2)
    await (second === 'channel' ? h.type('stop video') : show(h, false))
    expect(h.recorder.recording).toBe(false)
  })

  it('ignores a command read from the page after something newer touched the switch', async () => {
    const h = harness()
    await h.pass(20_000)
    await h.type('stop video')
    await show(h, true, 1500)
    expect(h.recorder.recording).toBe(false)
  })

  it('says at the end how much chat it read', async () => {
    const h = harness()
    h.all.posting('Hello all')
    await h.type('hello all')
    await h.type('hi')
    await h.type('start video')
    h.all.close()
    h.all.close()
    expect(h.logs.filter((l) => l.event === 'chat-other-line-read')).toHaveLength(1)
    expect(h.logs.filter((l) => l.event === 'chat-commands')).toEqual([
      { event: 'chat-commands', fields: { messages: 7, chat: 2, own: 1, others: 2, commands: 1, shown: 0 } }
    ])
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
    h.all.close()
    await h.release()
    await h.type('start video')
    h.sw.fault('sound')
    expect(h.recorder.recording).toBe(false)
    expect(h.turned).toEqual([])
  })
})
