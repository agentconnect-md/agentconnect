import { Script } from 'node:vm'
import { Window, type HTMLElement } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { CHAT_WATCH_SCRIPT, CHAT_WATCH_TAKE, ChatWatch, readSeen } from '../src/chat-watch.js'
import { typedCommand } from '../src/runner/chat-commands.js'
import type { FakePage } from './fakes.js'

const windows: Window[] = []
afterEach(async () => {
  for (const window of windows.splice(0)) await window.happyDOM.close()
})

/** A page with the watcher in it; `now` is its clock. */
function page() {
  const window = new Window()
  windows.push(window)
  const { document } = window
  let now = 1_700_000_000_000
  let tick = (): void => undefined
  const globals = {
    document,
    MutationObserver: window.MutationObserver,
    setInterval: (look: () => void) => ((tick = look), 0),
    Date: { now: () => now }
  }
  const box = {} as Record<string, unknown>
  const run = (source: string): unknown =>
    // eslint-disable-next-line no-new-func
    new Function('globalThis', ...Object.keys(globals), `return ${source}`)(box, ...Object.values(globals))
  expect(run(CHAT_WATCH_SCRIPT)).toBe(true)
  const at = (el: HTMLElement, left: number, top: number) => {
    const rect = { left, top, right: left + 200, bottom: top + 20, width: 200, height: 20 }
    el.getBoundingClientRect = () => rect as never
    el.getClientRects = () => [rect] as never
  }
  const add = (html: string, box?: [number, number], under: HTMLElement = document.body): HTMLElement => {
    const holder = document.createElement('div')
    holder.innerHTML = html
    const el = holder.firstElementChild as HTMLElement
    for (const e of [el, ...el.querySelectorAll('*')] as HTMLElement[]) at(e, ...(box ?? [0, 0]))
    under.appendChild(el)
    return el
  }
  const seen = async () => {
    await window.happyDOM.waitUntilComplete()
    await new Promise((resolve) => setTimeout(resolve, 5))
    return readSeen(run(CHAT_WATCH_TAKE))!.map((s) => [s.command, s.place])
  }
  const popup = (text: string) => `<div role="button"><div><div>Ada</div><div>${text}</div></div></div>`
  return { document, run, add, seen, popup, look: () => tick(), pass: (ms: number) => (now += ms) }
}

describe('the commands as the page shows them (§7.6)', () => {
  it('reads a command from Meet’s pop-up, and hands over no other text', async () => {
    const p = page()
    p.add(p.popup('the secret plan'))
    p.add(p.popup('Stop  Video.'))
    expect(await p.seen()).toEqual([['stop_video', 'popup']])
    p.add(p.popup('开始录屏'))
    expect(await p.seen()).toEqual([['start_video', 'popup']])
    expect(await p.seen()).toEqual([])
  })

  it.each([
    'start video',
    ' START video!',
    '开始录像。',
    '停止录屏',
    '关闭录屏！',
    'stop recording',
    'Start audio.',
    '打开录音',
    '关闭录音',
    'start video?',
    'go'
  ])('reads %j as the channel’s reader does', async (text) => {
    const p = page()
    p.add(p.popup(text))
    const command = typedCommand(text)
    expect(await p.seen()).toEqual(command ? [[command, 'popup']] : [])
  })

  it('reads the open chat panel, but not what was there when it opened or stands elsewhere', async () => {
    const p = page()
    const panel = p.document.createElement('div')
    p.add('<div data-message-id="1">start video</div>', [1000, 600], panel)
    p.add('<textarea aria-label="Send a message to everyone"></textarea>', [1000, 700], panel)
    p.document.body.appendChild(panel)
    expect(await p.seen()).toEqual([])
    p.pass(3000)
    p.add('<div><div>stop video</div></div>', [1000, 600])
    expect(await p.seen()).toEqual([['stop_video', 'panel']])
    p.add('<div>start video</div>', [100, 600])
    expect(await p.seen()).toEqual([['start_video', 'other']])
  })

  it('takes no sender for a message, nor a part of one, and in doubt a stop but no start', async () => {
    const p = page()
    const from = (who: string, body: string) =>
      `<div role="button"><div><div>${who}</div><div>${body}</div></div></div>`
    p.add(from('Start Video', 'hello'))
    p.add(from('Stop video', 'hello'))
    p.add('<div role="button"><div>start video</div></div>')
    expect(await p.seen()).toEqual([
      ['start_video', 'other'],
      ['stop_video', 'other'],
      ['start_video', 'other']
    ])
    p.add(from('Ada', '<span>please </span><span>start video</span>'))
    p.add(from('Ada', "<span>don't </span><b>stop video</b>"))
    expect(await p.seen()).toEqual([])
    p.add('<div role="button"><div>stop video</div></div>')
    p.add(from('Start Video', '<span>start video</span>'))
    expect(await p.seen()).toEqual([
      ['stop_video', 'popup'],
      ['start_video', 'other'],
      ['start_video', 'popup']
    ])
  })

  it('starts from the open panel only by a whole message', async () => {
    const p = page()
    p.add('<textarea aria-label="Send a message"></textarea>', [1000, 700])
    p.look()
    p.pass(3000)
    p.add('<div data-message-id="1"><div>Start Video</div><div>hello</div></div>', [1000, 600])
    p.add('<div>start video</div>', [1000, 600])
    p.add('<div data-message-id="2"><div>start video</div></div>', [1000, 600])
    expect(await p.seen()).toEqual([
      ['start_video', 'other'],
      ['start_video', 'other'],
      ['start_video', 'panel']
    ])
  })

  it('takes no captions, no text being typed and no message drawn again', async () => {
    const p = page()
    p.add('<div role="region" aria-label="Captions"><div><img><div>Ada</div><div>Start video.</div></div></div>')
    p.add('<div contenteditable="true">start video</div>')
    expect(await p.seen()).toEqual([])
    const el = p.add(p.popup('stop video'))
    expect(await p.seen()).toHaveLength(1)
    el.remove()
    p.add(p.popup('stop video'))
    expect(await p.seen()).toEqual([])
    el.remove()
    expect(await p.seen()).toEqual([])
    p.add(p.popup('stop video'))
    expect(await p.seen()).toHaveLength(1)
  })

  it('is plain script text that installs once', () => {
    const p = page()
    expect(p.run(CHAT_WATCH_SCRIPT)).toBe(true)
    expect(() => new Script(CHAT_WATCH_SCRIPT)).not.toThrow()
    expect(() => new Script(CHAT_WATCH_TAKE)).not.toThrow()
  })
})

describe('ChatWatch', () => {
  it('hands over what the page saw, checked, and installs itself again after a reload', async () => {
    const answers: unknown[] = [
      true,
      [{ command: 'start_audio', at: 5, place: 'popup' }, { command: 'toString', at: 5, place: 'popup' }, null],
      null,
      true,
      []
    ]
    const asked: string[] = []
    const seen: unknown[] = []
    const logs: string[] = []
    const fake = {
      evaluateIsolated: async (source: string) => {
        asked.push(source === CHAT_WATCH_SCRIPT ? 'install' : 'take')
        if (!answers.length) throw new Error('gone')
        return answers.shift()
      }
    } as unknown as FakePage
    const watch = new ChatWatch(fake, { deliver: (s) => seen.push(s), log: (event) => logs.push(event) })
    for (let i = 0; i < 7; i++) await watch.tick()
    expect(asked).toEqual(['install', 'take', 'take', 'install', 'take', 'take', 'take'])
    expect(seen).toEqual([{ command: 'start_audio', at: 5, place: 'popup' }])
    expect(logs).toEqual(['chat-watch-on', 'chat-watch-error'])
  })
})
