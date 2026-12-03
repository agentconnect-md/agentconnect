// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MobileLinkFallback, appLink } from './MobileLinkFallback'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement | undefined
let root: Root | undefined

async function render(hash: string): Promise<HTMLDivElement> {
  window.history.replaceState(null, '', `/mobile/link${hash}`)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root!.render(<MobileLinkFallback />))
  return host
}

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  window.history.replaceState(null, '', '/')
  vi.restoreAllMocks()
})

describe('MobileLinkFallback', () => {
  it('hands the same fragment to the app and sends it nowhere else', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const page = await render('#v=1&s=api.example.test%2Fv1&c=abc123')
    expect(page.textContent).toContain('Open the AgentConnect app and choose Sign in with QR code.')
    const open = page.querySelector('a')!
    expect(open.textContent).toBe('Open the app')
    expect(open.getAttribute('href')).toBe('agentconnect://link#v=1&s=api.example.test%2Fv1&c=abc123')
    expect(open.getAttribute('rel')).toBe('noreferrer')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('says the link is incomplete without a code', async () => {
    const page = await render('')
    expect(page.querySelector('a')).toBeNull()
    expect(page.querySelector('[role="alert"]')!.textContent).toContain('This sign-in link is incomplete.')
  })
})

describe('appLink', () => {
  it('keeps the fragment as is and needs a code', () => {
    expect(appLink('#v=1&c=x')).toBe('agentconnect://link#v=1&c=x')
    expect(appLink('v=1&c=x')).toBe('agentconnect://link#v=1&c=x')
    expect(appLink('#v=1')).toBeNull()
  })
})
