// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  device: false,
  getOAuthConsentContext: vi.fn(async () => ({
    clientId: 'mcp-1',
    clientName: 'AgentConnect',
    scopes: ['mcp:read', 'mcp:write'],
    organizations: [{ id: 'o1', slug: 'acme', name: 'Acme', role: 'owner' }],
    device: mocks.device
  })),
  postOAuthConsent: vi.fn(async (_input: Record<string, unknown>) => ({
    redirectUrl: `${window.location.origin}/callback`
  }))
}))

vi.mock('@/lib/auth', () => ({ isAuthConfigured: () => false, getUser: async () => null, login: async () => {} }))
vi.mock('@/lib/flow-state', () => ({ writeFlowState: () => {} }))
vi.mock('@/components/marks', () => ({ Spinner: () => null }))
vi.mock('@/lib/api', () => ({
  getOAuthConsentContext: mocks.getOAuthConsentContext,
  postOAuthConsent: mocks.postOAuthConsent
}))

import OAuthConsentPage from './page'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const NOTICE =
  'This app will be able to switch to your other organizations without asking again, and to watch the Computers you are allowed to watch.'

let host: HTMLDivElement | undefined
let root: Root | undefined

async function render(query: string): Promise<void> {
  window.history.replaceState(null, '', `/oauth/consent?${query}`)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(<OAuthConsentPage />)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function authorize(): Promise<void> {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Authorize')
  expect(button).toBeTruthy()
  await act(async () => {
    button!.click()
  })
}

const BASE = 'client_id=mcp-1&redirect_uri=agentconnect%3A%2F%2Foauth&code_challenge=c&code_challenge_method=S256'

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.device = false
  vi.clearAllMocks()
})

describe('OAuth consent device sign-in', () => {
  it('forwards the device request, shows the switching notice and asks for a device grant', async () => {
    mocks.device = true
    await render(`${BASE}&agentconnect_device=1`)
    expect(mocks.getOAuthConsentContext).toHaveBeenCalledWith('mcp-1', 'agentconnect://oauth', undefined, true)
    expect(host!.textContent).toContain(NOTICE)
    await authorize()
    expect(mocks.postOAuthConsent).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'o1', decision: 'allow', device: true })
    )
  })

  it('leaves an ordinary sign-in without the notice or the device flag', async () => {
    await render(BASE)
    expect(mocks.getOAuthConsentContext).toHaveBeenCalledWith('mcp-1', 'agentconnect://oauth', undefined, false)
    expect(host!.textContent).not.toContain(NOTICE)
    await authorize()
    expect(mocks.postOAuthConsent.mock.calls[0]![0]).not.toHaveProperty('device')
  })
})
