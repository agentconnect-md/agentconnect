import { runInNewContext, Script } from 'node:vm'
import { Window } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { CdpMeetPage, controlAtScript, SNAPSHOT_SCRIPT, type CdpTransport } from '../src/page.js'
import { ALONE_SCRIPT, PEOPLE_SCRIPT, participantRead, UNKNOWN_PARTICIPANTS } from '../src/people.js'

type Sent = { method: string; params: Record<string, unknown>; sessionId?: string }

function transport(reply: (sent: Sent) => unknown) {
  const sent: Sent[] = []
  const listeners = new Map<string, (params: Record<string, unknown>, sessionId?: string) => void>()
  const fake: CdpTransport & { emit(method: string, params: Record<string, unknown>): void } = {
    closed: false,
    send: (async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const entry = { method, params, ...(sessionId ? { sessionId } : {}) }
      sent.push(entry)
      return reply(entry)
    }) as CdpTransport['send'],
    on: (method, listener) => {
      listeners.set(method, listener)
      return () => listeners.delete(method)
    },
    onClose: () => undefined,
    emit: (method, params) => listeners.get(method)?.(params)
  }
  return { sent, fake }
}

describe('CdpMeetPage', () => {
  it('attaches to the first page over a flat session and never enables Runtime', async () => {
    const { sent, fake } = transport(({ method, params }) => {
      if (method === 'Target.getTargets')
        return {
          targetInfos: [
            { targetId: 'sw', type: 'service_worker' },
            { targetId: 'p1', type: 'page' }
          ]
        }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Runtime.evaluate')
        return String(params.expression).includes('elementFromPoint')
          ? { result: { value: { role: 'button', text: 'Ask to join', label: '' } } }
          : { result: { value: { text: 'hello', controls: [], viewport: { width: 1, height: 1 } } } }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    expect(sent.find((entry) => entry.method === 'Target.attachToTarget')!.params).toEqual({
      targetId: 'p1',
      flatten: true
    })
    await page.navigate('https://meet.google.com/abc-defg-hij?hl=en')
    expect(await page.snapshot()).toMatchObject({ text: 'hello' })
    expect(await page.controlAt(10.4, 20.6)).toEqual({ role: 'button', text: 'Ask to join', label: '' })
    await page.input.mouse({ type: 'mouseMoved', x: 1, y: 2, button: 'none', buttons: 0, clickCount: 0 })
    await page.input.insertText('é')
    const pageCalls = sent.filter((entry) => entry.sessionId === 's1').map((entry) => entry.method)
    expect(pageCalls).toEqual([
      'Page.navigate',
      'Runtime.evaluate',
      'Runtime.evaluate',
      'Input.dispatchMouseEvent',
      'Input.insertText'
    ])
    expect(sent.some((entry) => entry.method === 'Runtime.enable')).toBe(false)
    expect(sent.find((entry) => entry.method === 'Runtime.evaluate')!.params.returnByValue).toBe(true)
    expect(String(sent.filter((entry) => entry.method === 'Runtime.evaluate')[1]!.params.expression)).toContain(
      'elementFromPoint(10, 21)'
    )
  })

  it('reads an evaluation that throws as nothing, and a detached target as closed', async () => {
    const { fake } = transport(({ method }) => {
      if (method === 'Target.getTargets') return { targetInfos: [] }
      if (method === 'Target.createTarget') return { targetId: 'new' }
      if (method === 'Target.attachToTarget') return { sessionId: 's2' }
      if (method === 'Runtime.evaluate') return { exceptionDetails: { text: 'boom' } }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    expect(await page.snapshot()).toBeNull()
    expect(page.closed).toBe(false)
    fake.emit('Target.detachedFromTarget', { sessionId: 's2' })
    expect(page.closed).toBe(true)
  })

  it('sets a host-only cookie, reads cookies without their values, and reports a load that failed', async () => {
    const { sent, fake } = transport(({ method }) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p1', type: 'page' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Network.setCookie') return { success: true }
      if (method === 'Network.getCookies') return { cookies: [{ name: 'SID', domain: '.google.com', value: 'secret' }] }
      if (method === 'Page.getFrameTree')
        return {
          frameTree: {
            frame: {
              id: 'f',
              url: 'chrome-error://chromewebdata/',
              unreachableUrl: 'https://idp.example.test/saml/sso'
            }
          }
        }
      if (method === 'Page.getNavigationHistory')
        return { currentIndex: 1, entries: [{ title: 'Sign in' }, { title: 'idp.example.test' }] }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    const cookie = {
      name: 'ac_meeting_ticket',
      value: 'tkt',
      url: 'https://idp.example.test/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax' as const
    }
    await page.setCookie(cookie)
    expect(sent.find((entry) => entry.method === 'Network.setCookie')).toEqual({
      method: 'Network.setCookie',
      params: cookie,
      sessionId: 's1'
    })
    expect(await page.cookies(['https://accounts.google.com/'])).toEqual([{ name: 'SID', domain: '.google.com' }])
    expect(sent.find((entry) => entry.method === 'Network.getCookies')!.params).toEqual({
      urls: ['https://accounts.google.com/']
    })
    expect(await page.location()).toEqual({
      url: 'chrome-error://chromewebdata/',
      unreachableUrl: 'https://idp.example.test/saml/sso',
      title: 'idp.example.test'
    })
  })

  it('throws when the browser refuses a cookie, and reads an unreadable frame tree as nothing', async () => {
    const { fake } = transport(({ method }) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p1', type: 'page' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Network.setCookie') return { success: false }
      if (method === 'Page.getFrameTree') throw new Error('gone')
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    await expect(
      page.setCookie({
        name: 'n',
        value: 'v',
        url: 'https://idp.example.test/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax'
      })
    ).rejects.toThrow(/refused the cookie n/)
    expect(await page.location()).toBeNull()
  })

  it('gives the page another size, and its own size back', async () => {
    const { sent, fake } = transport(({ method }) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p1', type: 'page' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      return {}
    })
    const page = await CdpMeetPage.attach(fake)
    await page.resize({ width: 2720, height: 1530 })
    await page.resize(null)
    expect(sent.slice(-2)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: { width: 2720, height: 1530, deviceScaleFactor: 1, mobile: false },
        sessionId: 's1'
      },
      { method: 'Emulation.clearDeviceMetricsOverride', params: {}, sessionId: 's1' }
    ])
  })

  it('ships in-page scripts that parse as plain JavaScript', () => {
    expect(() => new Script(PEOPLE_SCRIPT)).not.toThrow()
    expect(() => new Script(SNAPSHOT_SCRIPT)).not.toThrow()
    expect(() => new Script(controlAtScript(1, 2))).not.toThrow()
  })
})

describe('the participant panel script', () => {
  // A static page with Meet's English participant list, or none.
  const page = (rows: { label?: string; text?: string }[] | null, width = 320) => ({
    document: {
      querySelector: (selector: string) =>
        selector === '[role=list][aria-label="Participants"]' && rows
          ? {
              getBoundingClientRect: () => ({ width, height: 400 }),
              querySelectorAll: (inner: string) =>
                inner === '[role=listitem]'
                  ? rows.map((row) => ({ getAttribute: () => row.label ?? null, innerText: row.text ?? '' }))
                  : []
            }
          : null
    }
  })
  const run = (context: object): unknown => runInNewContext(PEOPLE_SCRIPT, context)

  it('counts a row whose name cannot be read', () => {
    expect(participantRead(run(page([{ label: 'Bot' }, {}])))).toEqual({ count: 2, names: ['Bot'] })
  })

  it("reads each row's name, the bot's own included", () => {
    const value = run(page([{ label: 'AgentConnect Notetaker' }, { text: 'Ada  Lovelace\nMeeting host' }]))
    expect(participantRead(value)).toEqual({ count: 2, names: ['AgentConnect Notetaker', 'Ada Lovelace'] })
  })

  it('finds no list when the panel is closed or collapsed, and reads zero rows as unknown', () => {
    expect(run(page(null))).toBeNull()
    expect(run(page([{ label: 'Ada' }], 0))).toBeNull()
    expect(participantRead(run(page([])))).toEqual(UNKNOWN_PARTICIPANTS)
    expect(participantRead({ rows: 1, names: 'x' })).toEqual(UNKNOWN_PARTICIPANTS)
    expect(participantRead({ names: ['Ada'] })).toEqual(UNKNOWN_PARTICIPANTS)
  })
})

describe("Meet's own alone line", () => {
  interface El {
    text: string
    inside?: boolean
    shown?: boolean
    children?: number
  }
  const run = (els: El[]): unknown =>
    runInNewContext(ALONE_SCRIPT, {
      document: {
        body: {
          querySelectorAll: () =>
            els.map((el) => ({
              children: { length: el.children ?? 0 },
              textContent: el.text,
              getClientRects: () => ({ length: el.shown === false ? 0 : 1 }),
              closest: () => (el.inside ? {} : null)
            }))
        }
      }
    })

  it('counts only a whole, shown element outside captions, chat and dialogs', () => {
    expect(run([{ text: 'Ada' }, { text: ' You’re the  only one here ' }])).toBe(true)
    expect(run([{ text: "You're the only one here", inside: true }])).toBe(false)
    expect(run([{ text: "You're the only one here", shown: false }])).toBe(false)
    expect(run([{ text: "You're the only one here", children: 1 }])).toBe(false)
    expect(run([{ text: "Ada: you're the only one here who knows" }])).toBe(false)
  })
})

describe("the words of a call's end in the page (§7.4)", () => {
  const windows: Window[] = []
  afterEach(async () => {
    for (const window of windows.splice(0)) await window.happyDOM.close()
  })
  // What the snapshot says of the end on a page with this body; an element with `hidden` has no box.
  const ending = (html: string): unknown => {
    const window = new Window()
    windows.push(window)
    const { document } = window
    document.body.innerHTML = html
    for (const el of document.querySelectorAll('*'))
      el.getClientRects = () => (el.closest('[hidden]') ? [] : [{}]) as never
    // eslint-disable-next-line no-new-func
    const run = new Function('document', 'getComputedStyle', 'innerWidth', 'innerHeight', `return ${SNAPSHOT_SCRIPT}`)
    return run(document, window.getComputedStyle.bind(window), 1280, 720).ending
  }
  const CAPTIONS = (text: string) =>
    `<div role="region" aria-label="Captions"><div><img><span>Ada</span><div>${text}</div></div></div>`

  it("reads each of Meet's own endings, with what stands beside it on the page", () => {
    for (const [text, words] of [
      ["You've been removed from the meeting", "You've been removed"],
      ['You’ve been removed from the meeting', 'You’ve been removed'],
      ['One of the participants removed you', 'One of the participants removed you'],
      ['You left the meeting', 'You left the meeting'],
      ['The call ended because everyone left', 'The call ended'],
      ['The video call has ended', 'The video call has ended'],
      ['Your host ended the meeting for everyone', 'Your host ended the meeting'],
      ['This meeting has ended', 'This meeting has ended'],
      ['Call switched to another device', 'Call switched to another device']
    ]) {
      const page = `<main><h1> ${text} </h1><button>Rejoin</button><button>Return to home screen</button></main>`
      expect(ending(page)).toBe(words)
      // Captions still on the page, whatever they say, hide nothing.
      expect(ending(CAPTIONS('goodbye') + page)).toBe(words)
      expect(ending(CAPTIONS(text!) + page)).toBe(words)
    }
  })

  it('reads none where somebody in the call said, typed or is called so', () => {
    for (const text of ["You've been removed from the meeting", 'The call ended', 'This meeting has ended'])
      for (const page of [
        CAPTIONS(text),
        `<div role="button"><div><div>Ada</div><div>${text}</div></div></div>`,
        `<aside role="complementary"><div>${text}</div></aside>`,
        `<div><div data-message-id="m1"><div>${text}</div></div></div>`,
        `<div aria-label="Chat messages"><p>${text}</p></div>`,
        `<div data-participant-id="p1"><span>${text}</span></div>`,
        `<div role="list" aria-label="Participants"><div role="listitem">${text}</div></div>`,
        `<div contenteditable="true">${text}</div>`,
        `<div>Ada: ${text}</div>`,
        `<h1 hidden>${text}</h1>`,
        `<script>${text}</script>`
      ])
        expect(ending(page), page).toBeUndefined()
  })

  it('reads none where Meet says that it lost the call itself', () => {
    expect(ending('<h1>The video call ended because of authentication issues</h1>')).toBeUndefined()
    expect(ending('<h1>The video call ended because the connection was lost</h1>')).toBeUndefined()
  })
})
