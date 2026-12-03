// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  devices: [] as unknown[],
  fetchMyDevices: vi.fn(async () => mocks.devices),
  renameMyDevice: vi.fn(async () => ({})),
  signOutMyDevice: vi.fn(async () => undefined),
  signOutMyDeviceFromOrg: vi.fn(async () => undefined),
  openModal: vi.fn()
}))

vi.mock('@/lib/data', () => ({ MOCK_MODE: false }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: mocks.openModal }) }))
vi.mock('@/lib/api', () => ({
  fetchMyDevices: mocks.fetchMyDevices,
  renameMyDevice: mocks.renameMyDevice,
  signOutMyDevice: mocks.signOutMyDevice,
  signOutMyDeviceFromOrg: mocks.signOutMyDeviceFromOrg,
  fmtDate: () => 'Dec 3, 2026'
}))

import DevicesCard from './DevicesCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ORGS = [
  { id: 'o1', slug: 'acme', name: 'Acme' },
  { id: 'o2', slug: 'beta', name: null }
] as never

function device(over: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    name: 'Pixel 8',
    platform: 'android',
    model: 'Pixel 8',
    osVersion: '15',
    appVersion: '0.6.0',
    signInMethod: 'qr',
    createdAt: '2026-12-03T00:00:00.000Z',
    lastUsedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    orgs: [
      {
        orgId: 'o1',
        orgName: 'Acme',
        scopes: ['mcp:read', 'mcp:write'],
        method: 'qr',
        signedInAt: '2026-12-03T00:00:00.000Z',
        lastUsedAt: null,
        push: 'on'
      },
      {
        orgId: 'o2',
        orgName: null,
        scopes: ['mcp:read'],
        method: 'switch',
        signedInAt: '2026-12-03T00:00:00.000Z',
        lastUsedAt: null,
        push: 'off'
      }
    ],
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

async function render(mobile = false): Promise<void> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <DevicesCard orgs={ORGS} mobile={mobile} />
      </SWRConfig>
    )
  })
  await settle()
}

/** The last button whose text carries `label`: a dialog's action, when a menu item says the same words. */
async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll('button')].filter((b) => b.textContent?.includes(label)).at(-1)
  expect(button, label).toBeTruthy()
  await act(async () => {
    button!.click()
  })
}

async function openMenu(name: string): Promise<void> {
  const trigger = document.querySelector(`button[aria-label="Actions for ${name}"]`) as HTMLButtonElement
  expect(trigger).toBeTruthy()
  await act(async () => {
    trigger.click()
  })
}

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  document.body.innerHTML = ''
  root = undefined
  host = undefined
  mocks.devices = []
  vi.clearAllMocks()
})

describe('DevicesCard', () => {
  it('shows the empty state without devices', async () => {
    await render()
    expect(host!.textContent).toContain('No phones yet. Install the AgentConnect app, then add it here.')
  })

  it('offers Add device in the header and in the empty state', async () => {
    await render()
    const adds = [...host!.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Add device')
    expect(adds).toHaveLength(2)
    await act(async () => adds[0]!.click())
    expect(mocks.openModal).toHaveBeenCalledWith('addDevice', undefined, { onDeviceAdded: expect.any(Function) })
  })

  it('highlights the row a QR sign-in just added', async () => {
    mocks.devices = [device(), device({ id: 'd2', name: 'Work iPhone', platform: 'ios' })]
    await render(true)
    expect([...host!.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Add device')).toHaveLength(1)
    await click('Add device')
    const { onDeviceAdded } = mocks.openModal.mock.calls[0]![2] as { onDeviceAdded: (id: string) => void }
    await act(async () => onDeviceAdded('d2'))
    const highlighted = host!.querySelectorAll('[data-highlighted]')
    expect(highlighted).toHaveLength(1)
    expect(highlighted[0]!.textContent).toContain('Work iPhone')
  })

  it('lists a device with its platform line, organizations, scope and push', async () => {
    mocks.devices = [device()]
    await render()
    const text = host!.textContent ?? ''
    expect(text).toContain('Pixel 8')
    expect(text).toContain('Android 15 · App 0.6.0 · QR sign-in · Dec 3, 2026')
    expect(text).toContain('Last used')
    // A null orgName falls back to the caller's org list, then its slug.
    expect(text).toContain('Acme')
    expect(text).toContain('beta · View only')
    expect(text).not.toContain('Acme · View only')
    expect(host!.querySelectorAll('[aria-label="Notifications on"]')).toHaveLength(1)
  })

  it('renders the same rows in the mobile card', async () => {
    mocks.devices = [device({ platform: 'macos', osVersion: null, appVersion: null, signInMethod: 'browser' })]
    await render(true)
    expect(host!.textContent).toContain('macOS · Browser sign-in · Dec 3, 2026')
  })

  it('offers rename and a sign-out per organization and everywhere', async () => {
    mocks.devices = [device()]
    await render()
    await openMenu('Pixel 8')
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(items).toEqual(['Rename', 'Sign out of Acme', 'Sign out of beta', 'Sign out everywhere'])
  })

  it('confirms before signing out of one organization', async () => {
    mocks.devices = [device()]
    await render()
    await openMenu('Pixel 8')
    await click('Sign out of Acme')
    expect(document.body.textContent).toContain('Pixel 8 will be signed out of Acme. You can sign in again later.')
    expect(mocks.signOutMyDeviceFromOrg).not.toHaveBeenCalled()
    await click('Sign out')
    await settle()
    expect(mocks.signOutMyDeviceFromOrg).toHaveBeenCalledWith('d1', 'o1')
    expect(mocks.signOutMyDevice).not.toHaveBeenCalled()
    expect(mocks.fetchMyDevices).toHaveBeenCalledTimes(2)
  })

  it('signs out everywhere after confirming', async () => {
    mocks.devices = [device()]
    await render()
    await openMenu('Pixel 8')
    await click('Sign out everywhere')
    expect(document.body.textContent).toContain('Pixel 8 will be signed out of every organization')
    await click('Sign out')
    await settle()
    expect(mocks.signOutMyDevice).toHaveBeenCalledWith('d1')
  })

  it('renames a device', async () => {
    mocks.devices = [device()]
    await render()
    await openMenu('Pixel 8')
    await click('Rename')
    const input = document.querySelector('input') as HTMLInputElement
    expect(input.value).toBe('Pixel 8')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '  Work phone ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Save')
    await settle()
    expect(mocks.renameMyDevice).toHaveBeenCalledWith('d1', 'Work phone')
  })
})
