// @vitest-environment happy-dom

/** A custom server's tile shows the icon the server advertises for itself, once the CP stored it. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpProviderDto } from '@/lib/api'
import { McpServersCard } from './McpServersCard'

const mocks = vi.hoisted(() => ({ providers: [] as McpProviderDto[] }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    mcpProviders: mocks.providers,
    mcpProvidersLoading: false,
    connectorsEnabled: false,
    reconnectConnectorConnection: vi.fn(),
    members: [],
    saveSharing: vi.fn()
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'member' } }) }))
vi.mock('swr', () => ({ default: () => ({ data: undefined }) }))

const custom = (patch: Partial<McpProviderDto>): McpProviderDto => ({
  id: 'p1',
  name: 'Todoist',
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
  createdAt: '2026-12-15T00:00:00Z',
  ...patch
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('McpServersCard server icon', () => {
  it("draws a custom server's stored icon", async () => {
    mocks.providers = [custom({ iconUrl: 'https://icons.example.test/icon/mcp-providers/p1?v=1' })]
    await act(async () => root.render(<McpServersCard canWrite />))
    expect(host.querySelector('img')?.getAttribute('src')).toBe('https://icons.example.test/icon/mcp-providers/p1?v=1')
  })

  it('keeps the plug glyph for a custom server without one', async () => {
    mocks.providers = [custom({})]
    await act(async () => root.render(<McpServersCard canWrite />))
    expect(host.querySelector('img')).toBeNull()
  })
})
