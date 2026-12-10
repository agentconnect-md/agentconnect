// @vitest-environment happy-dom
// The card's side of the OAuth popup: start errors and the popup's reported outcome reach the operator.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpProviderDto } from '@/lib/api'
import { McpServersCard } from './McpServersCard'

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), start: vi.fn() }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    mcpProviders: [provider],
    mcpProvidersLoading: false,
    connectorsEnabled: false,
    refresh: mocks.refresh,
    members: [],
    saveSharing: vi.fn()
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'member' } }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  startMcpProviderOauth: mocks.start
}))

const provider: McpProviderDto = {
  id: 'mail',
  name: 'mail',
  kind: 'custom',
  transport: 'http',
  url: 'https://mcp.example.test/mcp',
  visibility: 'org',
  sharedWith: [],
  createdBy: 'member',
  canEdit: true,
  canManageSharing: true,
  ui: false,
  auth: 'oauth2',
  headerNames: [],
  createdAt: '2026-10-01T00:00:00Z'
}

let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<McpServersCard canWrite />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const report = (data: unknown, origin = window.location.origin) =>
  act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data, origin }))
  })
const connectButton = () => host.querySelector<HTMLButtonElement>('button[title="Connect"]')!

describe('McpServersCard OAuth popup', () => {
  it('opens the popup with the landing page as its return path', async () => {
    mocks.start.mockResolvedValue({ url: 'https://cp.example.test/v1/mcp-providers/oauth/begin?state=s' })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await act(async () => connectButton().click())
    expect(mocks.start).toHaveBeenCalledWith('mail', { returnPath: '/oauth/mcp' })
    expect(open.mock.calls[0]?.[0]).toBe('https://cp.example.test/v1/mcp-providers/oauth/begin?state=s')
  })

  it('shows why a connect could not start', async () => {
    mocks.start.mockRejectedValue(new Error('no_client_registration'))
    await act(async () => connectButton().click())
    expect(host.textContent).toContain('no_client_registration')
  })

  it('refreshes and explains a failed outcome reported by the popup', async () => {
    await report({ type: 'mcp-provider-oauth', result: 'no_refresh_token' })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('The server issued no refresh token')
  })

  it('refreshes without a notice when the popup reports a connection', async () => {
    await report({ type: 'mcp-provider-oauth', result: 'connected' })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(host.textContent).not.toContain('You can close this window')
  })

  it('ignores a message from another origin or of another kind', async () => {
    await report({ type: 'mcp-provider-oauth', result: 'no_refresh_token' }, 'https://evil.example.test')
    await report({ type: 'other', result: 'no_refresh_token' })
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
})
