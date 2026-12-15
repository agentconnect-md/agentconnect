// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type NotesSourcePageDto } from '@/lib/api'

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-a' } }) }))
const media = vi.hoisted(() => ({ fetch: vi.fn(), save: vi.fn() }))
const remarks = vi.hoisted(() => ({ set: vi.fn(), remove: vi.fn() }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchNotesSourceMedia: media.fetch,
  setPersonRemark: remarks.set,
  deletePersonRemark: remarks.remove
}))
vi.mock('@/lib/shared-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/shared-file')>()),
  saveBlob: media.save
}))

import { NotesSource, type NotesSourceRead } from './NotesSource'

let host: HTMLDivElement
let root: Root

const page: NotesSourcePageDto & { cursor: string } = {
  platform: 'wecom',
  canEditRemarks: false,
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
    artifactId: 'art-1',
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

  describe('remarks (notes.md §7.4)', () => {
    const remarked: NotesSourcePageDto & { cursor: string } = {
      ...page,
      canEditRemarks: true,
      messages: page.messages.map((m) => (m.id === 'm2' ? { ...m, remark: 'Bob at the supplier' } : m))
    }
    const pencils = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Rename"]')]
    const pencilOf = (id: string) =>
      host.querySelector<HTMLButtonElement>(`[data-notes-message="${id}"] button[aria-label="Rename"]`)
    const type = async (text: string) => {
      const input = host.querySelector('input')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
    }

    it('shows a remark in place of the name, the platform’s name or whole id on hover, and the outside chip', async () => {
      await render(read({ data: [remarked] }))
      const bob = host.querySelector('[data-notes-message="m2"]')!
      expect(bob.textContent).toContain('Bob at the supplier')
      expect(bob.textContent).not.toContain('Outside contact · -bob')
      expect(bob.querySelector('[title="user-bob"]')?.textContent).toBe('Bob at the supplier')
      expect(bob.querySelector('.badge')?.textContent).toBe('Outside contact')
    })

    it('lets an owner edit a human sender’s remark in place and shows the saved one at once', async () => {
      remarks.set.mockResolvedValue({ platform: 'wecom', personId: 'user-alice', name: 'Alice (design)' })
      const r = read({ data: [remarked] })
      await render(r)
      // Every human sender has the editor; the bot has none.
      expect(pencils()).toHaveLength(3)
      expect(pencilOf('m3')).toBeNull()
      await act(async () => pencilOf('m1')!.click())
      expect(host.querySelector('input')?.value).toBe('示例成员')
      expect(host.querySelector('input')?.maxLength).toBe(64)
      await type('  Alice (design) ')
      expect(remarks.set).toHaveBeenCalledWith('wecom', 'user-alice', 'Alice (design)', 'org-a')
      const [update, opts] = vi.mocked(r.mutate).mock.calls.at(-1)! as unknown as [
        (pages: (typeof remarked)[]) => (typeof remarked)[],
        { revalidate: boolean }
      ]
      expect(opts).toEqual({ revalidate: false })
      const next = update([remarked])[0]!.messages
      expect(next.find((m) => m.id === 'm1')?.remark).toBe('Alice (design)')
      expect(next.find((m) => m.id === 'm2')?.remark).toBe('Bob at the supplier')
    })

    it('clears a remark when the owner saves an empty name', async () => {
      remarks.remove.mockResolvedValue(undefined)
      const r = read({ data: [remarked] })
      await render(r)
      await act(async () => pencilOf('m2')!.click())
      expect(host.querySelector('input')?.value).toBe('Bob at the supplier')
      await type('')
      expect(remarks.remove).toHaveBeenCalledWith('wecom', 'user-bob', 'org-a')
      const [update] = vi.mocked(r.mutate).mock.calls.at(-1)! as unknown as [
        (pages: (typeof remarked)[]) => (typeof remarked)[]
      ]
      expect(update([remarked])[0]!.messages.find((m) => m.id === 'm2')).not.toHaveProperty('remark')
    })

    it('keeps the input open with the refusal when the save is refused', async () => {
      remarks.set.mockRejectedValue(new ApiError('forbidden', 403))
      await render(read({ data: [remarked] }))
      await act(async () => pencilOf('m1')!.click())
      await type('Alice')
      expect(host.querySelector('input')?.title).toBe('Only organization owners can set remarks.')
    })

    it('offers no editor to a viewer who is not an organization owner', async () => {
      await render(read({ data: [{ ...remarked, canEditRemarks: false }] }))
      expect(pencils()).toHaveLength(0)
      expect(host.querySelector('[data-notes-message="m2"]')?.textContent).toContain('Bob at the supplier')
    })
  })

  describe('held media', () => {
    const withMedia: NotesSourcePageDto & { cursor: string } = {
      cursor: '',
      platform: 'wecom',
      canEditRemarks: false,
      messages: [
        {
          id: 'v1',
          ts: '2026-12-01T12:03:00Z',
          senderId: 'u',
          senderKind: 'member',
          kind: 'voice',
          media: { size: 2048, contentType: 'audio/amr', durationSeconds: 65 }
        },
        {
          id: 'f1',
          ts: '2026-12-01T12:02:00Z',
          senderId: 'u',
          senderKind: 'member',
          kind: 'file',
          media: { size: 3 * 1024 * 1024, contentType: 'application/octet-stream', name: 'plan.pdf' }
        },
        {
          id: 'i1',
          ts: '2026-12-01T12:01:00Z',
          senderId: 'u',
          senderKind: 'member',
          kind: 'image',
          media: { size: 10, contentType: 'image/png' }
        },
        { id: 'i0', ts: '2026-12-01T12:00:00Z', senderId: 'u', senderKind: 'member', kind: 'image' }
      ]
    }

    beforeEach(() => {
      media.fetch.mockReset()
      media.save.mockReset()
      URL.createObjectURL = vi.fn(() => 'blob:example')
      URL.revokeObjectURL = vi.fn()
      observed.length = 0
      globalThis.IntersectionObserver = class {
        constructor(private readonly cb: IntersectionObserverCallback) {}
        observe() {
          observed.push(() => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as never))
        }
        disconnect() {}
      } as unknown as typeof IntersectionObserver
    })

    const realObserver = globalThis.IntersectionObserver
    afterEach(() => {
      globalThis.IntersectionObserver = realObserver
    })
    const observed: Array<() => void> = []
    const scrollIntoView = async () => act(async () => observed.forEach((show) => show()))

    it('shows an image inline from its bytes, and an image without media as its kind only', async () => {
      media.fetch.mockResolvedValue(new Blob([new Uint8Array([1])], { type: 'image/png' }))
      await render(read({ data: [withMedia] }))
      // Nothing is fetched until the image scrolls near.
      expect(media.fetch).not.toHaveBeenCalled()
      await scrollIntoView()
      expect(media.fetch).toHaveBeenCalledWith('art-1', 'i1', 'org-a')
      const image = host.querySelector('[data-notes-message="i1"] img')
      expect(image?.getAttribute('src')).toBe('blob:example')
      const plain = host.querySelector('[data-notes-message="i0"]')!
      expect(plain.querySelector('img, [data-notes-media]')).toBeNull()
      expect(plain.querySelector('.badge')?.textContent).toBe('Image')
    })

    it('keeps the kind badge for bytes not served as an image', async () => {
      media.fetch.mockResolvedValue(new Blob(['x'], { type: 'application/octet-stream' }))
      await render(read({ data: [withMedia] }))
      await scrollIntoView()
      const image = host.querySelector('[data-notes-message="i1"]')!
      expect(image.querySelector('img')).toBeNull()
      expect(image.querySelector('.badge')?.textContent).toBe('Image')
    })

    it('shows a file’s name and size and a voice message’s length, each downloading on click', async () => {
      const blob = new Blob(['x'])
      media.fetch.mockResolvedValue(blob)
      await render(read({ data: [withMedia] }))
      const file = host.querySelector('[data-notes-message="f1"] button')!
      expect(file.textContent).toContain('plan.pdf')
      expect(file.textContent).toContain('3.0 MB')
      const voice = host.querySelector('[data-notes-message="v1"] button')!
      expect(voice.textContent).toContain('Voice message')
      expect(voice.textContent).toContain('1:05')
      await act(async () => (file as HTMLButtonElement).click())
      expect(media.save).toHaveBeenCalledWith(blob, 'plan.pdf')
      await act(async () => (voice as HTMLButtonElement).click())
      expect(media.save).toHaveBeenLastCalledWith(blob, 'voice-v1.amr')
    })
  })
})
