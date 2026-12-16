// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { CopyButton } from './CopyButton'
import { COPIED_MS, useCopy } from '@/lib/use-copy'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root
let writeText: ReturnType<typeof vi.fn>

const render = (ui: ReactNode) =>
  act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={{ Common: { actions: { copy: 'Copy', copied: 'Copied' } } }}>
        {ui}
      </NextIntlClientProvider>
    )
  )
const button = () => host.querySelector('button')!
const status = () => host.querySelector('[aria-live]')!.textContent
const click = () => act(async () => button().click())
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

beforeEach(() => {
  vi.useFakeTimers()
  writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('CopyButton', () => {
  it('copies, keeps its name, announces Copied and reverts after a moment', async () => {
    await render(<CopyButton text="secret-value" ariaLabel="Copy token" />)
    expect(button().getAttribute('aria-label')).toBe('Copy token')
    expect(button().type).toBe('button')
    expect(status()).toBe('')
    await click()
    expect(writeText).toHaveBeenCalledWith('secret-value')
    expect(button().getAttribute('aria-label')).toBe('Copy token')
    expect(button().title).toBe('Copied')
    expect(status()).toBe('Copied')
    await wait(COPIED_MS)
    expect(button().title).toBe('Copy token')
    expect(status()).toBe('')
  })

  it('swaps a text button to its copied label', async () => {
    await render(<CopyButton text="x" label="Copy link" copiedLabel="Link copied" />)
    expect(button().textContent).toBe('Copy link')
    expect(button().hasAttribute('aria-label')).toBe(false)
    await click()
    expect(button().textContent).toBe('Link copied')
  })

  it('is disabled with nothing to copy', async () => {
    await render(<CopyButton text={null} />)
    expect(button().disabled).toBe(true)
  })

  it('says nothing when the clipboard refuses', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'))
    await render(<CopyButton text="x" />)
    await click()
    expect(status()).toBe('')
    expect(button().title).toBe('Copy')
  })
})

describe('useCopy', () => {
  let api: ReturnType<typeof useCopy>
  function Probe() {
    api = useCopy()
    return null
  }

  it('restarts the timer on a second copy and reports the key', async () => {
    await render(<Probe />)
    await act(async () => void (await api.copy('a', 'url')))
    expect(api.copied).toBe('url')
    await wait(COPIED_MS - 100)
    await act(async () => void (await api.copy('b', 'cli')))
    await wait(200)
    expect(api.copied).toBe('cli')
    await wait(COPIED_MS)
    expect(api.copied).toBeNull()
  })

  it('returns false without a clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    await render(<Probe />)
    let ok = true
    await act(async () => void (ok = await api.copy('a')))
    expect(ok).toBe(false)
    expect(api.copied).toBeNull()
  })
})
