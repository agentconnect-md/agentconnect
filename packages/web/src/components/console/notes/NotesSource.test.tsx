// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type NotesSourcePageDto } from '@/lib/api'

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-a' } }) }))

import { NotesSource, type NotesSourceRead } from './NotesSource'

let host: HTMLDivElement
let root: Root

const page: NotesSourcePageDto & { cursor: string } = {
  cursor: '',
  nextCursor: 'older',
  gap: { from: '2026-12-03T11:00:00Z', to: '2026-12-03T11:30:00Z' },
  messages: [
    {
      id: 'm3',
      ts: '2026-12-03T12:00:00Z',
      senderId: 'bot-example',
      senderName: 'Example bot',
      senderKind: 'bot',
      kind: 'file'
    },
    {
      id: 'm2',
      ts: '2026-12-01T12:05:00Z',
      senderId: 'user-bob',
      senderKind: 'outside',
      kind: 'text',
      text: 'second'
    },
    {
      id: 'm1',
      ts: '2026-12-01T12:00:00Z',
      senderId: 'user-alice',
      senderName: '示例成员',
      senderKind: 'member',
      kind: 'text',
      text: 'first'
    },
    {
      id: 'm0',
      ts: '2026-12-01T11:00:00Z',
      senderId: 'contact-carol',
      senderName: 'Carol Example',
      senderKind: 'outside',
      kind: 'sticker'
    }
  ]
}

function read(over: Partial<NotesSourceRead>): NotesSourceRead {
  return {
    data: undefined,
    error: undefined,
    isLoading: false,
    isValidating: false,
    size: 1,
    setSize: vi.fn(async () => undefined),
    mutate: vi.fn(async () => undefined),
    hidden: false,
    ...over
  } as NotesSourceRead
}

async function render(r: NotesSourceRead) {
  await act(async () => root.render(<NotesSource read={r} />))
}

const messageIds = () =>
  [...host.querySelectorAll('[data-notes-message]')].map((el) => el.getAttribute('data-notes-message'))

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('the source conversation (notes.md §7.3)', () => {
  it('shows messages oldest first under day separators, with sender chips and the gap where it falls', async () => {
    await render(read({ data: [page] }))
    expect(messageIds()).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(host.querySelectorAll('[data-notes-day]')).toHaveLength(2)
    const text = host.textContent ?? ''
    expect(text).toContain('示例成员')
    expect(text).toContain('Bot')
    // A named outside contact keeps the chip beside their name.
    expect(host.querySelector('[data-notes-message="m0"]')?.textContent).toContain('Carol ExampleOutside contact')
    expect(text).toContain('Load earlier')
    const late = host.querySelectorAll('[data-notes-day]')[1]!
    expect(late.querySelector('[data-notes-gap]')?.textContent).toContain('Not archived')
    expect(late.querySelector('[data-notes-gap] + [data-notes-message]')?.getAttribute('data-notes-message')).toBe('m3')
  })

  it('names an outside contact the archive has no name for as one, by the end of their id and never the whole id', async () => {
    await render(read({ data: [page] }))
    const unnamed = host.querySelector('[data-notes-message="m2"]')!
    expect(unnamed.textContent).toContain('Outside contact · -bob')
    expect(unnamed.textContent).not.toContain('user-bob')
    expect(unnamed.querySelector('.badge')).toBeNull()
    expect(unnamed.querySelector('[title="user-bob"]')).not.toBeNull()
  })

  it('shows a message that is not text as its kind in words, with no body', async () => {
    await render(read({ data: [page] }))
    const file = host.querySelector('[data-notes-message="m3"]')!
    expect(file.querySelector('p')).toBeNull()
    expect(file.textContent).toContain('File')
    // A kind the console has no word for reads as another message, not as the archive's own word.
    const sticker = host.querySelector('[data-notes-message="m0"]')!
    expect(sticker.textContent).toContain('Other message')
    expect(sticker.textContent).not.toContain('sticker')
  })

  it('asks for the next page when loading earlier', async () => {
    const r = read({ data: [page] })
    await render(r)
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Load earlier')!
    await act(async () => button.click())
    expect(r.setSize).toHaveBeenCalledWith(2)
  })

  it('shows one unavailable state with a retry when the read answers 503', async () => {
    const r = read({
      error: new ApiError('unavailable', 503, 'NOTES_SOURCE_UNAVAILABLE', { reason: 'daemon_offline' })
    })
    await render(r)
    expect(host.querySelector('[data-notes-source-state="unavailable"]')).not.toBeNull()
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!
    await act(async () => retry.click())
    expect(r.mutate).toHaveBeenCalled()
  })
})
