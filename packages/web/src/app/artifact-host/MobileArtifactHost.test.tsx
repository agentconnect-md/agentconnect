// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true,"navigation":{"disableChildFrameNavigation":true}}}

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { AbstractIntlMessages } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import english from '../../../messages/en.json'
import { MobileArtifactHost } from './MobileArtifactHost'

vi.mock('next/dynamic', async () => {
  const { default: MarkdownView } = await import('@/components/console/MarkdownView')
  return { default: () => MarkdownView }
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const MESSAGES = { en: english, 'zh-CN': english } as unknown as Record<'en' | 'zh-CN', AbstractIntlMessages>
const SIGNED = 'https://store.example.test/notes.txt?X-Amz-Signature=1'

function openFor(id: string, entry: string, mediaType: string, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    id,
    t: 'open',
    artifactId: ID,
    title: 'Field notes',
    revision: { number: 2, manifest: { entry, files: [{ path: entry, bytes: 5, mediaType, sha256: 'a'.repeat(64) }] } },
    formFactor: 'phone',
    lang: 'en',
    theme: 'dark',
    ...extra
  }
}

/** Android's injected object; `sent` holds what the page posted, decoded. */
function androidChannel() {
  const listeners = new Set<(event: { data: unknown }) => void>()
  return {
    sent: [] as Record<string, unknown>[],
    postMessage(message: string) {
      this.sent.push(JSON.parse(message) as Record<string, unknown>)
    },
    addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { data: unknown }) => void) => listeners.delete(listener),
    reply(data: unknown) {
      act(() => listeners.forEach((listener) => listener({ data: JSON.stringify(data) })))
    }
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const fetchSpy = vi.fn()

async function settle() {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function mount() {
  await act(async () => root.render(<MobileArtifactHost messages={MESSAGES} />))
  await settle()
}

function inject(channel: ReturnType<typeof androidChannel>) {
  Object.assign(window, { acArtifactHost: channel })
}

beforeEach(() => {
  fetchSpy.mockReset().mockImplementation(async () => new Response('hello', { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  Reflect.deleteProperty(window, 'acArtifactHost')
  Reflect.deleteProperty(window, '__AC_ENV')
  document.documentElement.removeAttribute('data-theme')
  vi.unstubAllGlobals()
})

describe('the mobile artifact host page', () => {
  it('shows only the neutral notice, and asks for nothing, without the channel', async () => {
    await mount()
    expect(container.querySelector('[data-host-state="absent"]')!.textContent).toContain(
      'Open this in the AgentConnect app'
    )
    expect(container.querySelector('iframe')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('ignores a window message carrying a valid-looking open, with or without the channel', async () => {
    await mount()
    const hostile = openFor('h1', 'index.html', 'text/html')
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: hostile, origin: window.location.origin }))
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(hostile) }))
    })
    await settle()
    expect(container.querySelector('[data-host-state="absent"]')).not.toBeNull()
    act(() => root.unmount())

    const channel = androidChannel()
    inject(channel)
    root = createRoot(container)
    await mount()
    expect(channel.sent).toEqual([{ v: 1, id: 'h1', t: 'hello' }])
    act(() => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(hostile) })))
    await settle()
    expect(container.querySelector('[data-host-state="open"]')).toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
    expect(channel.sent).toHaveLength(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('shows the revision native names, reading its files only through signed URLs from the bridge', async () => {
    const channel = androidChannel()
    inject(channel)
    await mount()
    channel.reply(openFor('h1', 'notes.txt', 'text/plain'))
    await settle()
    expect(channel.sent[1]).toEqual({ v: 1, id: 's2', t: 'sign', path: 'notes.txt' })
    expect(fetchSpy).not.toHaveBeenCalled()
    channel.reply({ v: 1, id: 's2', t: 'signed', url: SIGNED })
    await settle()
    expect(fetchSpy).toHaveBeenCalledWith(SIGNED, expect.objectContaining({ credentials: 'omit' }))
    expect(container.querySelector('[data-host-state="open"]')!.textContent).toContain('hello')
    expect(channel.sent.at(-1)).toEqual({ v: 1, t: 'rendered' })
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.title).toBe('Field notes')
  })

  it('gives a notes image that is not a revision file no source, and an ordinary artifact its images', async () => {
    fetchSpy.mockImplementation(async () => new Response('# Notes\n\n![x](https://outside.example.test/a.png)'))
    for (const notes of [true, false]) {
      const channel = androidChannel()
      inject(channel)
      root = createRoot(container)
      await mount()
      channel.reply(openFor('h1', 'notes.md', 'text/markdown', { notes }))
      await settle()
      channel.reply({ v: 1, id: 's2', t: 'signed', url: SIGNED })
      await settle()
      expect(container.textContent).toContain('Notes')
      expect(container.querySelector('img[src^="https://outside.example.test"]') !== null).toBe(!notes)
      act(() => root.unmount())
    }
    root = createRoot(container)
  })

  it('reports a refused signature as a failed load', async () => {
    const channel = androidChannel()
    inject(channel)
    await mount()
    channel.reply(openFor('h1', 'notes.txt', 'text/plain'))
    await settle()
    channel.reply({ v: 1, id: 's2', t: 'error', code: 'ARTIFACT_NOT_FOUND' })
    await settle()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(channel.sent.at(-1)).toMatchObject({ v: 1, t: 'failed' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('runs a page under the content domain of its own runtime config, never one a message names', async () => {
    window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }
    const channel = androidChannel()
    inject(channel)
    await mount()
    channel.reply(openFor('h1', 'index.html', 'text/html', { contentDomain: 'attacker.example' }))
    await settle()
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`https://a${ID.replaceAll('-', '')}r2.example-usercontent.net/__ac/shim`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
  })

  it('asks for an app update on another contract version and sends nothing more', async () => {
    const channel = androidChannel()
    inject(channel)
    await mount()
    channel.reply({ ...openFor('h1', 'notes.txt', 'text/plain'), v: 2 })
    await settle()
    expect(container.querySelector('[data-host-state="update"]')!.textContent).toContain('Please update the app')
    expect(channel.sent).toEqual([{ v: 1, id: 'h1', t: 'hello' }])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('ignores a malformed open, leaving nothing rendered from it', async () => {
    const channel = androidChannel()
    inject(channel)
    await mount()
    channel.reply(openFor('h1', 'notes.txt', 'text/plain', { artifactId: 'not-an-id' }))
    await settle()
    expect(container.querySelector('[data-host-state="failed"]')).not.toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
