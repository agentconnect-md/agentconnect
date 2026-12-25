// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THEME_KEY } from '@/lib/theme'
import ThemeSync from './ThemeSync'

const theme = () => document.documentElement.getAttribute('data-theme')

/** Mounts the component and returns its unmount. */
async function mount() {
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(<ThemeSync />))
  return () => act(async () => root.unmount())
}

/** A device color scheme the test can switch. */
function stubDevice(dark: boolean) {
  const listeners = new Set<() => void>()
  const mql = {
    matches: dark,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn)
  }
  vi.stubGlobal('matchMedia', () => mql)
  return (next: boolean) => {
    mql.matches = next
    for (const fn of listeners) fn()
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
})

describe('ThemeSync', () => {
  it('applies the stored theme over the device setting and drops it on unmount', async () => {
    stubDevice(false)
    localStorage.setItem(THEME_KEY, 'dark')
    const unmount = await mount()
    expect(theme()).toBe('dark')
    await unmount()
    expect(theme()).toBeNull()
  })

  it('follows the device while nothing is stored', async () => {
    const setDevice = stubDevice(true)
    const unmount = await mount()
    expect(theme()).toBe('dark')
    setDevice(false)
    expect(theme()).toBeNull()
    await unmount()
  })
})
