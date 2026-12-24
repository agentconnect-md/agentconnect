import { Window } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { PAGE_MARKS_SCRIPT, readPageMarks } from '../src/page-marks.js'

const windows: Window[] = []
afterEach(async () => {
  for (const window of windows.splice(0)) await window.happyDOM.close()
})

const read = (html: string) => {
  const window = new Window()
  windows.push(window)
  const { document } = window
  document.body.innerHTML = html
  for (const el of document.querySelectorAll('*'))
    el.getClientRects = () => (el.closest('[hidden]') ? [] : [{}]) as never
  // eslint-disable-next-line no-new-func
  return readPageMarks(new Function('document', `return ${PAGE_MARKS_SCRIPT}`)(document))
}
const mark = (label: string) => `<span><div role="img" tabindex="0" aria-label="${label}"><i>icon</i></div></span>`
const row = (name: string, label?: string) =>
  `<div role="listitem" aria-label="${name}"><span>${name}</span>${label ? mark(label) : ''}</div>`
const NONE = { visitor: 0, notSignedIn: 0, bot: 0, warned: 0 }

describe("the marks on Meet's page (§7.4)", () => {
  it('counts the rows of the open panel by mark, with the own row and the marks elsewhere', () => {
    const marks = read(`
      <div role="list" aria-label="Participants">
        ${row('Ana')}
        ${row('Bo', 'Visitor badge')}
        ${row('Cy', "This person isn't signed in with a Google Account. They might not be who they claim to be.")}
        ${row('Notetaker (You)', 'Appears to be a bot')}
        ${row('Di', 'Paired with Room 1')}
      </div>
      <div data-participant-id="x">${mark('Visitor signed in through OTP')}</div>
      <button aria-label="Visitor indicator"></button>`)
    expect(marks).toEqual({
      panel: { ...NONE, visitor: 1, notSignedIn: 1, bot: 1, rows: 5, none: 2, self: 'bot' },
      outside: { ...NONE, visitor: 1 },
      indicator: true,
      chat: null
    })
    expect(JSON.stringify(marks)).not.toMatch(/Ana|Bo|Room/)
  })

  it('knows no panel, sign or chat that does not show, nor a person named like a mark', () => {
    expect(
      read(`<div hidden><div role="list" aria-label="Participants">${row('Bo', 'Visitor badge')}</div>
        <button aria-label="Visitor indicator"></button></div><span>Visitor</span>`)
    ).toEqual({ panel: null, outside: NONE, indicator: false, chat: null })
  })

  it('counts the messages of the open chat panel, and those beside a name and a time', () => {
    const message = (id: string) =>
      `<div data-message-id="${id}"><div>at 9:15 Ana wrote</div><button data-message-id="${id}">keep</button></div>`
    const marks = read(`<div role="region" aria-label="Chat"><p>Messages are not kept</p><div>
        <div><div>Ana</div><div>4:17 PM</div>${message('1')}${message('2')}</div>
        <div><div>4:18 PM</div>${message('3')}</div></div>
        <div><section><div>${message('4')}</div></section></div></div>`)
    expect(marks?.chat).toEqual({ messages: 4, timed: 3, named: 2 })
  })

  it('takes nothing but numbers and known words from the page', () => {
    expect(readPageMarks('x')).toBeNull()
    expect(
      readPageMarks({ panel: { rows: 'Ana', bot: -1, self: 'Ana' }, chat: { messages: 2.5 }, indicator: 'Ana' })
    ).toEqual({
      panel: { ...NONE, rows: 0, none: 0, self: null },
      outside: NONE,
      indicator: false,
      chat: { messages: 0, timed: 0, named: 0 }
    })
  })
})
