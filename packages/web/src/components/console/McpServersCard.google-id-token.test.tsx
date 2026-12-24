// @vitest-environment happy-dom
// The Google service account choice exists only where the deployment lists a host, and sends no credential.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ creates: [] as unknown[], hosts: [] as string[] }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    createMcpProvider: vi.fn(async (input: unknown) => {
      mocks.creates.push(input)
      return { id: 'p1' }
    }),
    members: []
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { id: 'u1' } }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchMcpGoogleIdTokenHosts: async () => ({ hosts: mocks.hosts })
}))

const { CreateMcpProviderModal } = await import('./McpServersCard')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
  mocks.creates.length = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = () =>
  act(async () =>
    root.render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CreateMcpProviderModal onClose={() => {}} />
      </SWRConfig>
    )
  )
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('the Google service account choice', () => {
  it('is absent when the deployment allows no host', async () => {
    mocks.hosts = []
    await render()
    expect(button('Google service account')).toBeUndefined()
  })

  it('names the allowed hosts and creates the server without headers', async () => {
    mocks.hosts = ['mcp.example.test']
    await render()
    act(() => button('Google service account')!.click())
    expect(host.textContent).toContain('Allowed hosts: mcp.example.test')
    const [name, url] = [...host.querySelectorAll('input')]
    act(() => typeInto(name!, 'tools'))
    act(() => typeInto(url!, 'https://mcp.example.test/mcp'))
    await act(async () => button('Add')!.click())
    expect(mocks.creates).toEqual([
      expect.objectContaining({ auth: 'google_id_token', headers: [], url: 'https://mcp.example.test/mcp' })
    ])
  })
})
