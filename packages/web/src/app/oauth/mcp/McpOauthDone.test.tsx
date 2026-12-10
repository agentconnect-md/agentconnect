// @vitest-environment happy-dom
// The MCP provider OAuth popup's landing: hand the outcome to the opener and close, or show it when nothing opened it.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import McpOauthDone from './McpOauthDone'

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'opener', { value: null, configurable: true })
})

async function land(search: string) {
  window.history.replaceState(null, '', `/oauth/mcp${search}`)
  await act(async () => root.render(<McpOauthDone />))
}

describe('McpOauthDone', () => {
  it('posts the outcome to the console that opened the popup, then closes', async () => {
    const postMessage = vi.fn()
    Object.defineProperty(window, 'opener', { value: { postMessage }, configurable: true })
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    await land('?mcpOauth=no_refresh_token')
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'mcp-provider-oauth', result: 'no_refresh_token' },
      window.location.origin
    )
    expect(close).toHaveBeenCalled()
  })

  it('shows the outcome when no console opened the window', async () => {
    await land('?mcpOauth=connected')
    expect(host.textContent).toContain('Connected. You can close this window.')
  })

  it('reads an unknown outcome as an expired sign-in', async () => {
    await land('?mcpOauth=something_else')
    expect(host.textContent).toContain('This sign-in expired or was already used.')
  })
})
