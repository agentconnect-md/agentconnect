// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpToolCatalogDto } from '@/lib/api'

const api = vi.hoisted(() => ({ fetchMcpToolCatalog: vi.fn(), refreshMcpToolCatalog: vi.fn() }))
vi.mock('@/lib/api', () => api)

import { McpCheckLine } from './McpCheckLine'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const catalog = (over: Partial<McpToolCatalogDto> = {}): McpToolCatalogDto => ({
  tools: [{ name: 'list_issues', group: 'readOnly', interactive: false }],
  fetchedAt: ago(HOUR),
  failure: null,
  groups: { readOnly: 1, write: 0, other: 0 },
  ...over
})

let host: HTMLDivElement
let root: Root

const render = (props: { canCheck?: boolean; revision?: string } = {}) =>
  act(async () => {
    root.render(<McpCheckLine providerId="p1" providerName="linear" canCheck revision="0" {...props} />)
  })
const button = () => host.querySelector('button')

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  api.fetchMcpToolCatalog.mockResolvedValue(catalog())
  api.refreshMcpToolCatalog.mockResolvedValue(catalog())
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.resetAllMocks()
})

describe('McpCheckLine', () => {
  it('shows a fresh result without asking for a new check', async () => {
    await render()
    expect(host.textContent).toContain('Connected, 1 tool · checked')
    expect(api.refreshMcpToolCatalog).not.toHaveBeenCalled()
  })

  it('names the failure and when the server last worked', async () => {
    api.fetchMcpToolCatalog.mockResolvedValue(catalog({ failure: 'upstream_rejected' }))
    await render()
    expect(host.textContent).toContain('Last check failed: The server refused the request. Check its credentials.')
    expect(host.textContent).toContain('Last worked')
  })

  it.each([null, ago(25 * HOUR)])('checks once when the stored result is missing or old (%s)', async (fetchedAt) => {
    api.fetchMcpToolCatalog.mockResolvedValue(catalog({ tools: [], fetchedAt }))
    await render()
    expect(api.refreshMcpToolCatalog).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Connected, 1 tool')
  })

  it('never checks for a caller who cannot, and says when nothing was checked', async () => {
    api.fetchMcpToolCatalog.mockResolvedValue(catalog({ tools: [], fetchedAt: null }))
    await render({ canCheck: false })
    await render({ canCheck: false, revision: '1' })
    expect(host.textContent).toBe('Connection not checked yet')
    expect(button()).toBeNull()
    expect(api.refreshMcpToolCatalog).not.toHaveBeenCalled()
  })

  it('checks again on request and holds the button until it answers', async () => {
    await render()
    let answer!: (value: McpToolCatalogDto) => void
    api.refreshMcpToolCatalog.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await act(async () => button()!.click())
    expect(host.textContent).toContain('Checking the connection')
    expect(button()!.disabled).toBe(true)
    await act(async () => answer(catalog({ failure: 'unreachable' })))
    expect(host.textContent).toContain("The server couldn't be reached.")
    expect(button()!.disabled).toBe(false)
  })

  it('checks a changed server at once and ignores the answer about the old one', async () => {
    let old!: (value: McpToolCatalogDto) => void
    api.fetchMcpToolCatalog.mockReturnValue(new Promise((resolve) => (old = resolve)))
    await render()
    await render({ revision: '1' })
    expect(api.refreshMcpToolCatalog).toHaveBeenCalledTimes(1)
    await act(async () => old(catalog({ failure: 'unreachable' })))
    expect(host.textContent).toContain('Connected, 1 tool')
  })

  it('shows a request that failed', async () => {
    api.refreshMcpToolCatalog.mockRejectedValue(new Error('tool catalogs are not served here'))
    await render()
    await act(async () => button()!.click())
    expect(host.textContent).toContain('Last check failed: tool catalogs are not served here')
  })

  it('does not call an unreadable stored result a failed check', async () => {
    api.fetchMcpToolCatalog.mockRejectedValue(new Error('Failed to fetch'))
    await render()
    expect(host.textContent).toContain("Couldn't load the last check")
    expect(host.textContent).not.toContain('failed')
    expect(button()!.disabled).toBe(false)
  })
})
