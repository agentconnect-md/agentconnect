import { CHAT_WATCH_SCRIPT, CHAT_WATCH_TAKE } from '../src/chat-watch.js'
import { describe, expect, it } from 'vitest'
import { CAPTIONS_SCRIPT } from '../src/captions.js'
import {
  ALONE_LEAVE_MS,
  joinMeeting,
  SILENCE_LEAVE_MS,
  UnsupportedError,
  type JoinMeetingOptions
} from '../src/join.js'
import { meetingTitle, participantCount } from '../src/meet-ui.js'
import type { JoinStatus } from '../src/status.js'
import { box, FakeClock, FakeLauncher, seededRng, type FakeControl, type FakePage, type Scenes } from './fakes.js'

const NAME = 'Ada Notetaker'

// The guest path of a signed-out join: continue as guest, name, microphone and camera off, knock, wait, admitted, ended.
function meetScenes(overrides: Scenes = {}): Scenes {
  return {
    landing: {
      text: 'Getting ready... Sign in to join',
      controls: [{ text: 'Continue as guest', rect: box(), press: 'form' }]
    },
    form: {
      text: "What's your name? Ready to join?",
      controls: [
        { role: 'textbox', label: 'Your name', rect: box() },
        { id: 'mic', label: 'Turn off microphone', text: 'mic', rect: box(), press: (page) => page.hidden.add('mic') },
        { id: 'cam', label: 'Turn off camera', text: 'videocam', rect: box(), press: (page) => page.hidden.add('cam') },
        { text: 'Ask to join', rect: box(), press: 'waiting' }
      ]
    },
    waiting: {
      text: 'Asking to be let in... You will join the call when someone lets you in',
      controls: [{ text: 'Cancel', rect: box() }],
      after: { ms: 30_000, next: 'call' }
    },
    call: {
      text: 'Meeting details',
      controls: [
        { label: 'Leave call', text: 'call_end', rect: box() },
        {
          label: 'Chat with everyone',
          text: 'chat',
          rect: box(),
          press: (page) => {
            if (page.hidden.has('chat-field')) page.hidden.delete('chat-field')
            else page.hidden.add('chat-field')
          }
        }
      ],
      after: { ms: 120_000, next: 'removed' }
    },
    removed: {
      text: "You've been removed from the meeting",
      controls: [{ text: 'Return to home screen', rect: box() }]
    },
    ...overrides
  }
}

function setup(
  plan: (n: number) => { scenes: Scenes; start: string } | Error,
  options: Partial<JoinMeetingOptions> = {}
) {
  const clock = new FakeClock()
  const launcher = new FakeLauncher(clock, plan)
  const statuses: JoinStatus[] = []
  const join = joinMeeting({
    code: 'https://meet.google.com/abc-defg-hij',
    displayName: NAME,
    launcher,
    clock,
    rng: seededRng(7),
    onStatus: (status) => statuses.push(status),
    ...options
  })
  return { clock, launcher, statuses, join }
}

const states = (statuses: JoinStatus[]): string[] =>
  statuses.map((status) => status.state).filter((state, i, all) => state !== all[i - 1])

const REFUSED_SCENES: Scenes = { refused: { text: "You can't join this video call", controls: [] } }

describe('joinMeeting', () => {
  it('joins as a guest: name, devices off, knock, waiting room, admitted, then ended when removed', async () => {
    const { join, launcher, statuses } = setup(() => ({ scenes: meetScenes(), start: 'landing' }))
    const final = await join.ended
    expect(final).toMatchObject({ state: 'ended', attempts: 1, detail: "You've been removed" })
    expect(final.reason).toBeUndefined()
    expect(states(statuses)).toEqual(['joining', 'waiting', 'in_call', 'ended'])
    expect(Date.parse(final.knockedAt!)).toBeLessThan(Date.parse(final.joinedAt!))
    expect(Date.parse(final.joinedAt!)).toBeLessThan(Date.parse(final.endedAt!))
    const page = launcher.pages[0]!
    expect(page.navigated).toEqual(['https://meet.google.com/abc-defg-hij?hl=en'])
    expect(page.values.get('Your name')).toBe(NAME)
    expect(page.pressed).toEqual(['Continue as guest', 'Your name', 'mic', 'videocam', 'Ask to join'])
    // Shift is held around each capital of the typed name.
    const keys = page.keyEvents().filter((event) => event.type !== 'keyUp')
    expect(keys.filter((event) => event.key === 'Shift')).toHaveLength(2)
    expect(launcher.closed).toBe(1)
    expect(launcher.disposed).toBe(1)
  })

  it('dismisses an overlay before touching the controls under it', async () => {
    const scenes = meetScenes()
    scenes.form!.controls = [
      { id: 'dialog', text: 'Got it', rect: box(), press: (page) => page.hidden.add('dialog') },
      ...scenes.form!.controls!
    ]
    const { join, launcher } = setup(() => ({ scenes, start: 'form' }))
    await join.ended
    expect(launcher.pages[0]!.pressed[0]).toBe('Got it')
  })

  it('retries a refusal at load with a fresh browser a minute or so later, then joins', async () => {
    const { join, launcher, statuses } = setup((n) =>
      n === 1 ? { scenes: REFUSED_SCENES, start: 'refused' } : { scenes: meetScenes(), start: 'landing' }
    )
    const final = await join.ended
    expect(final).toMatchObject({ state: 'ended', attempts: 2 })
    expect(launcher.pages).toHaveLength(2)
    expect(launcher.pages[0]!.closed).toBe(true)
    const gap = launcher.openedAt[1]! - launcher.openedAt[0]!
    expect(gap).toBeGreaterThanOrEqual(60_000)
    expect(gap).toBeLessThan(90_000 + 10_000)
    expect(statuses.some((status) => status.detail?.startsWith('refused; trying again'))).toBe(true)
  })

  it('fails as refused after three refusals', async () => {
    const { join, launcher } = setup(() => ({ scenes: REFUSED_SCENES, start: 'refused' }), { retryDelayMs: 1000 })
    const final = await join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'refused', attempts: 3 })
    expect(final.detail).toContain("You can't join this video call")
    expect(launcher.pages).toHaveLength(3)
    expect(launcher.closed).toBe(3)
  })

  it('retries a refusal after the knock', async () => {
    const { join } = setup((n) =>
      n === 1
        ? { scenes: meetScenes({ waiting: REFUSED_SCENES.refused! }), start: 'form' }
        : { scenes: meetScenes(), start: 'form' }
    )
    expect(await join.ended).toMatchObject({ state: 'ended', attempts: 2 })
  })

  it('fails as denied when the host denies the knock', async () => {
    const scenes = meetScenes()
    scenes.waiting!.after = { ms: 20_000, next: 'denied' }
    scenes.denied = { text: 'Someone in the call denied your request to join', controls: [] }
    const { join } = setup(() => ({ scenes, start: 'form' }))
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'denied', attempts: 1 })
  })

  it('fails as admit_timeout when no one admits it in time', async () => {
    const scenes = meetScenes()
    delete scenes.waiting!.after
    const { join } = setup(() => ({ scenes, start: 'form' }), { admitTimeoutMs: 120_000 })
    const final = await join.ended
    expect(final).toMatchObject({ state: 'failed', reason: 'admit_timeout' })
    const waited = Date.parse(final.endedAt!) - Date.parse(final.knockedAt!)
    expect(waited).toBeGreaterThan(120_000)
    expect(waited).toBeLessThan(150_000)
  })

  it('fails as invalid_meeting when Meet says the code is wrong', async () => {
    const { join } = setup(() => ({
      scenes: { bad: { text: 'Check your meeting code. Make sure you entered the correct meeting code in the URL' } },
      start: 'bad'
    }))
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'invalid_meeting' })
  })

  it('never opens a browser for something that is not a Meet link', async () => {
    const { join, launcher } = setup(() => ({ scenes: meetScenes(), start: 'landing' }), {
      code: 'https://evil.example.test/abc-defg-hij'
    })
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'invalid_meeting', attempts: 0 })
    expect(launcher.pages).toHaveLength(0)
  })

  it('fails as unsupported when no browser can be launched here', async () => {
    const { join } = setup(() => new UnsupportedError('no Chrome, Chromium or Edge is installed'))
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'unsupported' })
  })

  it('fails when the join page never offers a way in', async () => {
    const blank = {
      url: 'https://meet.google.com/abc-defg-hij?hl=en&authuser=0',
      title: 'Meet',
      headings: ['Something Meet showed'],
      text: 'Someone else in the call',
      controls: [{ text: 'Return to home screen', rect: box() }]
    }
    const { join } = setup(() => ({ scenes: { blank }, start: 'blank' }), { loadTimeoutMs: 10_000 })
    expect(await join.ended).toMatchObject({
      state: 'failed',
      reason: 'internal',
      detail:
        'the join page offered no way in; stopped at https://meet.google.com/abc-defg-hij ("Meet"); headings "Something Meet showed"; buttons "Return to home screen"'
    })
  })

  it('fails as browser_lost when the browser goes away in the call', async () => {
    const scenes = meetScenes()
    delete scenes.call!.after
    const ref: { launcher?: FakeLauncher } = {}
    const { join, launcher } = setup(() => ({ scenes, start: 'form' }), {
      onStatus: (status) => {
        if (status.state === 'in_call') ref.launcher!.pages[0]!.closed = true
      }
    })
    ref.launcher = launcher
    expect(await join.ended).toMatchObject({ state: 'failed', reason: 'browser_lost' })
  })

  it('ends when the call controls disappear without a known message', async () => {
    const scenes = meetScenes({ removed: { text: 'Something else', controls: [] } })
    const { join } = setup(() => ({ scenes, start: 'form' }))
    expect(await join.ended).toMatchObject({ state: 'ended', detail: 'the call controls disappeared' })
  })

  it('posts a chat line in the call, closes the chat panel, then leaves through Leave call', async () => {
    const scenes = meetScenes()
    delete scenes.call!.after
    scenes.call!.controls!.push({
      id: 'chat-field',
      role: 'textbox',
      label: 'Send a message',
      rect: box(),
      hidden: true
    })
    let chat: Promise<void> | undefined
    const ref: { join?: ReturnType<typeof joinMeeting> } = {}
    const { join, launcher } = setup(() => ({ scenes, start: 'form' }), {
      onStatus: (status) => {
        if (status.state === 'in_call' && !chat)
          chat = ref.join!.sendChat("I'm Ada's notetaker agent, transcribing this meeting").then(() => {
            void ref.join!.leave()
          })
      }
    })
    ref.join = join
    const final = await join.ended
    await chat
    expect(final).toMatchObject({ state: 'ended', detail: 'left the call' })
    const page = launcher.pages[0]!
    expect(page.chat).toEqual(["I'm Ada's notetaker agent, transcribing this meeting"])
    expect(page.keyEvents().some((event) => event.key === 'Enter' && event.type === 'keyDown')).toBe(true)
    expect(page.pressed.slice(-3)).toEqual(['chat', 'chat', 'call_end'])
    // Closed after posting, so the captions shortcut never types into it.
    expect(page.hidden.has('chat-field')).toBe(true)
  })

  it.each([
    ['works', false, (_: FakeControl[]) => undefined],
    ['has its button disabled', true, (c: FakeControl[]) => void (c.find((x) => x.text === 'chat')!.disabled = true)],
    [
      'has no button',
      true,
      (c: FakeControl[]) =>
        void c.splice(
          c.findIndex((x) => x.text === 'chat'),
          1
        )
    ]
  ])('tells that chat %s, with the panel closed', async (_name, off, change) => {
    const scenes = meetScenes()
    delete scenes.call!.after
    const field = { id: 'chat-field', role: 'textbox' as const, label: 'Send a message', rect: box(), hidden: true }
    scenes.call!.controls!.push(field)
    change(scenes.call!.controls!)
    let read: Promise<boolean | undefined> | undefined
    const ref: { join?: ReturnType<typeof joinMeeting> } = {}
    const { join } = setup(() => ({ scenes, start: 'form' }), {
      onStatus: (status) => {
        if (status.state === 'in_call') read ??= ref.join!.chatOff().finally(() => void ref.join!.leave())
      }
    })
    ref.join = join
    expect(await join.chatOff()).toBeUndefined()
    await join.ended
    expect(await read).toBe(off)
  })

  it('hands over the commands the page shows from its first moment in the call, and only when asked to', async () => {
    const seen: unknown[] = []
    for (const onChatCommand of [(s: unknown) => void seen.push(s), undefined]) {
      const { join, launcher } = setup(() => ({ scenes: meetScenes(), start: 'form' }), {
        ...(onChatCommand ? { onChatCommand } : {})
      })
      let sent = false
      launcher.onOpen = (page) =>
        void (page.isolated = (source) => {
          if (source === CHAT_WATCH_SCRIPT) return true
          if (source !== CHAT_WATCH_TAKE || sent) return []
          sent = true
          return [{ on: false, at: 5, place: 'popup' }]
        })
      await join.ended
      expect(launcher.pages[0]!.isolatedScripts.includes(CHAT_WATCH_SCRIPT)).toBe(!!onChatCommand)
    }
    expect(seen).toEqual([{ on: false, at: 5, place: 'popup' }])
  })

  it('rejects a chat line before the call', async () => {
    const { join } = setup(() => ({ scenes: meetScenes(), start: 'landing' }))
    await expect(join.sendChat('hello')).rejects.toThrow('not in the call')
    await join.leave()
  })

  it('leaves the waiting room on abort', async () => {
    const scenes = meetScenes()
    delete scenes.waiting!.after
    const controller = new AbortController()
    const { join, launcher } = setup(() => ({ scenes, start: 'form' }), {
      signal: controller.signal,
      onStatus: (status) => {
        if (status.state === 'waiting') controller.abort()
      }
    })
    expect(await join.ended).toMatchObject({ state: 'ended', detail: 'left the waiting room' })
    expect(launcher.closed).toBe(1)
    expect(launcher.disposed).toBe(1)
  })

  it('opens the first browser only after beforeLaunch, and fails as internal when it rejects', async () => {
    const order: string[] = []
    const controller = new AbortController()
    const ready = setup(
      () => {
        order.push('open')
        return { scenes: meetScenes(), start: 'landing' }
      },
      {
        signal: controller.signal,
        beforeLaunch: async () => {
          await new Promise((resolve) => setImmediate(resolve))
          order.push('prepared')
        },
        onStatus: (status) => {
          if (status.state === 'waiting') controller.abort()
        }
      }
    )
    expect(await ready.join.ended).toMatchObject({ state: 'ended' })
    expect(order).toEqual(['prepared', 'open'])
    const broken = setup(() => ({ scenes: meetScenes(), start: 'landing' }), {
      beforeLaunch: () => Promise.reject(new Error("the meeting's audio sink could not be made"))
    })
    expect(await broken.join.ended).toMatchObject({
      state: 'failed',
      reason: 'internal',
      detail: "the meeting's audio sink could not be made"
    })
    expect(broken.launcher.pages).toHaveLength(0)
  })
})

// A call from its start whose toolbar shows `people`, moving through the given scenes; Meet's own end comes last.
function callScenes(stages: { people?: FakeControl; text?: string; ms: number }[]): Scenes {
  const scenes: Scenes = {}
  stages.forEach((stage, i) => {
    scenes[`call${i}`] = {
      text: stage.text ?? 'Meeting details',
      controls: [
        { label: 'Leave call', text: 'call_end', rect: box() },
        ...(stage.people ? [stage.people] : []),
        { label: 'Turn off captions (c)', text: 'closed_caption', rect: box() }
      ],
      after: { ms: stage.ms, next: i + 1 < stages.length ? `call${i + 1}` : 'removed' }
    }
  })
  scenes.removed = { text: "You've been removed from the meeting", controls: [] }
  return scenes
}

const people = (count?: number): FakeControl => ({
  label: 'People',
  text: count === undefined ? 'people' : `people${count}`,
  rect: box()
})

const minutes = (final: JoinStatus): number => (Date.parse(final.endedAt!) - Date.parse(final.joinedAt!)) / 60_000

describe('leaving a call no one needs it in', () => {
  it('leaves through Leave call once the People count has read 1 for two minutes', async () => {
    const scenes = callScenes([
      { people: people(3), ms: 60_000 },
      { people: people(1), ms: 60 * 60_000 }
    ])
    const { join, launcher } = setup(() => ({ scenes, start: 'call0' }))
    const final = await join.ended
    expect(final).toMatchObject({ state: 'ended', detail: 'everyone else left' })
    expect(final.reason).toBeUndefined()
    expect(minutes(final)).toBeGreaterThanOrEqual(1 + ALONE_LEAVE_MS / 60_000)
    expect(minutes(final)).toBeLessThan(1 + ALONE_LEAVE_MS / 60_000 + 0.5)
    expect(launcher.pages[0]!.pressed).toContain('call_end')
  })

  it('stays when someone comes back before two minutes alone', async () => {
    const scenes = callScenes([
      { people: people(1), ms: 90_000 },
      { people: people(2), ms: 10_000 },
      { people: people(1), ms: 90_000 }
    ])
    const final = await setup(() => ({ scenes, start: 'call0' })).join.ended
    expect(final).toMatchObject({ state: 'ended', detail: "You've been removed" })
  })

  it('stays while the count cannot be read', async () => {
    const scenes = callScenes([{ people: people(), ms: 5 * 60_000 }, { ms: 5 * 60_000 }])
    const final = await setup(() => ({ scenes, start: 'call0' })).join.ended
    expect(final).toMatchObject({ state: 'ended', detail: "You've been removed" })
  })

  it('reads the count from the People badge only, never from text elsewhere on the page', () => {
    const snapshot = (controls: FakeControl[], text = '') => ({
      text,
      controls: controls.map((c) => ({
        role: 'button' as const,
        text: c.text ?? '',
        label: c.label ?? '',
        rect: c.rect,
        disabled: false
      })),
      viewport: { width: 1920, height: 960 }
    })
    expect(participantCount(snapshot([people(4)]))).toBe(4)
    expect(participantCount(snapshot([{ label: 'Show everyone', text: 'people 2', rect: box() }]))).toBe(2)
    expect(participantCount(snapshot([people()], "Ada: You're the only one here who knows TypeScript"))).toBeUndefined()
    expect(participantCount(snapshot([people()]))).toBeUndefined()
    expect(participantCount(snapshot([]))).toBeUndefined()
  })

  // A call with captions on from the start; each caption read answers what `read` says, given the minutes since they came on.
  type Read = { words?: boolean; pending?: boolean; failed?: boolean }
  function captionedCall(options: { captionsOn: boolean; read?: (minute: number) => Read; callMs: number }) {
    const scenes = callScenes([{ people: people(3), ms: options.callMs }])
    if (!options.captionsOn) scenes.call0!.controls = scenes.call0!.controls!.slice(0, 2)
    let onAt: number | undefined
    const ready = setup(() => ({ scenes, start: 'call0' }), {
      onCaptions: () => undefined,
      log: (event) => {
        if (event === 'captions-on') onAt = ready.clock.now()
      }
    })
    const watch = (page: FakePage) => {
      page.isolated = (expression) => {
        if (expression === CAPTIONS_SCRIPT) return true
        const now = ready.clock.now()
        const read = onAt === undefined ? {} : (options.read?.((now - onAt) / 60_000) ?? {})
        if (read.failed) return null
        const captions = read.words ? [{ at: now, speaker: 'Ada', text: 'Still here' }] : []
        return { region: options.captionsOn, captions, settledBefore: now, pending: read.pending === true }
      }
    }
    const poll = (): void => void (ready.launcher.pages[0] ? watch(ready.launcher.pages[0]) : setImmediate(poll))
    poll()
    return ready
  }

  // Answers `read` once, at the first caption read at or after `minute`.
  const once = (minute: number, read: Read) => {
    let done = false
    return (at: number): Read => (done || at < minute ? {} : ((done = true), read))
  }

  it('leaves once captions have read no words for ten minutes', async () => {
    const final = await captionedCall({ captionsOn: true, callMs: 60 * 60_000 }).join.ended
    expect(final).toMatchObject({ state: 'ended', detail: 'nobody has spoken for 10 minutes' })
    expect(minutes(final)).toBeGreaterThanOrEqual(SILENCE_LEAVE_MS / 60_000)
    expect(minutes(final)).toBeLessThan(SILENCE_LEAVE_MS / 60_000 + 0.5)
  })

  it('restarts the silence clock at each caption', async () => {
    const final = await captionedCall({ captionsOn: true, read: once(9, { words: true }), callMs: 60 * 60_000 }).join
      .ended
    expect(final).toMatchObject({ state: 'ended', detail: 'nobody has spoken for 10 minutes' })
    expect(minutes(final)).toBeGreaterThanOrEqual(9 + SILENCE_LEAVE_MS / 60_000)
  })

  it('stays for words read in the tick the ten minutes run out, and for words still changing on screen', async () => {
    for (const read of [{ words: true }, { pending: true }]) {
      const minute = SILENCE_LEAVE_MS / 60_000
      const final = await captionedCall({ captionsOn: true, read: once(minute, read), callMs: 60 * 60_000 }).join.ended
      expect(minutes(final)).toBeGreaterThanOrEqual(2 * minute)
    }
  })

  it('does not count time the captions could not be read as silence', async () => {
    const read = (at: number): Read => (at >= 5 && at < 6 ? { failed: true } : {})
    const final = await captionedCall({ captionsOn: true, read, callMs: 60 * 60_000 }).join.ended
    expect(final).toMatchObject({ state: 'ended', detail: 'nobody has spoken for 10 minutes' })
    expect(minutes(final)).toBeGreaterThanOrEqual(6 + SILENCE_LEAVE_MS / 60_000)
  })

  it('never leaves for silence when captions never came on', async () => {
    const final = await captionedCall({ captionsOn: false, callMs: 15 * 60_000 }).join.ended
    expect(final).toMatchObject({ state: 'ended', detail: "You've been removed" })
  })
})

describe('scripts in the page', () => {
  it('installs each one before Meet opens, drains each into its own listener, and reads its commands every time', async () => {
    const installed: string[] = []
    const drained: Record<string, unknown[]> = { one: [], two: [] }
    let commands = 0
    const { join, launcher } = setup(() => ({ scenes: meetScenes(), start: 'landing' }), {
      pageScripts: [
        { source: 'one', drain: 'drain-one', onDrain: (value) => drained.one!.push(value) },
        { source: 'two', drain: () => `drain-two-${++commands}`, onDrain: (value) => drained.two!.push(value) }
      ]
    })
    launcher.onOpen = (page) =>
      Object.assign(page, {
        addScriptOnNewDocument: async (source: string) => void installed.push(`${source}@${page.navigated.length}`),
        evaluateMain: async (expression: string) => expression
      })
    await join.ended
    expect(installed).toEqual(['one@0', 'two@0'])
    expect(new Set(drained.one)).toEqual(new Set(['drain-one']))
    expect(drained.two!.slice(0, 3)).toEqual(['drain-two-1', 'drain-two-2', 'drain-two-3'])
  })

  it('runs them in the page only once the bot is admitted when asked to, never in the waiting room', async () => {
    const ran: string[] = []
    const drained: unknown[] = []
    const events: string[] = []
    const { join, launcher } = setup(() => ({ scenes: meetScenes(), start: 'landing' }), {
      pageScripts: [{ source: 'one', drain: 'drain-one', onDrain: (value) => drained.push(value) }],
      pageScriptsAfterAdmission: true,
      log: (event) => events.push(event)
    })
    launcher.onOpen = (page) =>
      Object.assign(page, {
        addScriptOnNewDocument: async (source: string) => void ran.push(`new-document:${source}`),
        evaluateMain: async (expression: string) => {
          if (expression === 'one') ran.push(`ran:${page.scene}`)
          return expression
        }
      })
    await join.ended
    expect(ran).toEqual(['ran:call'])
    expect(drained.length).toBeGreaterThan(0)
    expect(events.filter((event) => /^page-script/.test(event))).toEqual([
      'page-scripts-deferred',
      'page-script-installed',
      'page-scripts-late'
    ])
  })
})

describe("the meeting's name from Meet's tab", () => {
  it('takes the name after Meet, and nothing when the tab shows only Meet or the code', () => {
    expect(meetingTitle('Meet - Weekly  planning', 'abc-defg-hij')).toBe('Weekly planning')
    expect(meetingTitle('Meet – Design review', undefined)).toBe('Design review')
    expect(meetingTitle('Budget sync - Google Meet', undefined)).toBe('Budget sync')
    expect(meetingTitle('Meet - abc-defg-hij', 'abc-defg-hij')).toBeUndefined()
    expect(meetingTitle('Meet - xyz-abcd-efg', 'abc-defg-hij')).toBeUndefined()
    expect(meetingTitle('Google Meet', undefined)).toBeUndefined()
    expect(meetingTitle(undefined, undefined)).toBeUndefined()
    expect(meetingTitle(`Meet - ${'x'.repeat(300)}`, undefined)).toHaveLength(200)
  })
})
