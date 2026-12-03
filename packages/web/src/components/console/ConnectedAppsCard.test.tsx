// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  grants: [] as unknown[],
  fetchMyOAuthGrants: vi.fn(async () => mocks.grants),
  disconnectOAuthGrant: vi.fn(async () => undefined)
}))

vi.mock('@/lib/data', () => ({ MOCK_MODE: false }))
vi.mock('@/lib/api', () => ({
  fetchMyOAuthGrants: mocks.fetchMyOAuthGrants,
  disconnectOAuthGrant: mocks.disconnectOAuthGrant
}))

import ConnectedAppsCard from './ConnectedAppsCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ORGS = [{ id: 'o1', slug: 'acme', name: 'Acme' }] as never

function grant(over: Record<string, unknown> = {}) {
  return {
    id: 'g1',
    clientId: 'mcp-1',
    clientName: 'Claude Code',
    orgId: 'o1',
    orgName: 'Acme',
    deviceId: null,
    scopes: ['mcp:read'],
    createdAt: '2026-11-01T00:00:00.000Z',
    lastUsedAt: null,
    ...over
  }
}

let host: HTMLDivElement | undefined
let root: Root | undefined

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function render(): Promise<void> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConnectedAppsCard orgs={ORGS} />
      </SWRConfig>
    )
  })
  await settle()
}

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll('button')].filter((b) => b.textContent?.includes(label)).at(-1)
  expect(button, label).toBeTruthy()
  await act(async () => {
    button!.click()
  })
}

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  document.body.innerHTML = ''
  root = undefined
  host = undefined
  mocks.grants = []
  vi.clearAllMocks()
})

describe('ConnectedAppsCard', () => {
  it('renders nothing when every grant belongs to a device', async () => {
    mocks.grants = [grant({ deviceId: 'd1' })]
    await render()
    expect(host!.textContent).toBe('')
  })

  it('lists apps without a device, with organization and scope', async () => {
    mocks.grants = [
      grant(),
      grant({ id: 'g2', clientName: null, scopes: ['mcp:read', 'mcp:write'] }),
      grant({ id: 'g3', clientName: 'Pixel 8', deviceId: 'd1' })
    ]
    await render()
    const text = host!.textContent ?? ''
    expect(text).toContain('Connected apps')
    expect(text).toContain('Claude Code')
    expect(text).toContain('Acme · View only')
    expect(text).toContain('Unnamed app')
    expect(text).toContain('Not used yet')
    expect(text).not.toContain('Pixel 8')
  })

  it('confirms before disconnecting', async () => {
    mocks.grants = [grant()]
    await render()
    await click('Disconnect')
    expect(document.body.textContent).toContain('Claude Code will lose access to Acme right away.')
    expect(mocks.disconnectOAuthGrant).not.toHaveBeenCalled()
    await click('Disconnect')
    await settle()
    expect(mocks.disconnectOAuthGrant).toHaveBeenCalledWith('g1')
  })
})
