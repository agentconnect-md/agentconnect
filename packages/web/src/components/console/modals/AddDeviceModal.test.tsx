// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ORG_SSO_SIGN_IN_REQUIRED, type DeviceLinkViewDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  mobile: false,
  minted: 0,
  expiry: {} as Record<string, string>,
  view: {} as Record<string, Partial<DeviceLinkViewDto>>,
  orgs: [] as unknown[],
  createDeviceLink: vi.fn(),
  fetchDeviceLink: vi.fn(),
  approveDeviceLink: vi.fn(async (_id: string, _number: number) => undefined),
  denyDeviceLink: vi.fn(async () => undefined),
  cancelDeviceLink: vi.fn(async () => undefined),
  signOutMyDeviceFromOrg: vi.fn(async () => undefined),
  signInThroughOrgSso: vi.fn(async () => undefined),
  mutate: vi.fn(async () => undefined)
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  createDeviceLink: mocks.createDeviceLink,
  fetchDeviceLink: mocks.fetchDeviceLink,
  approveDeviceLink: mocks.approveDeviceLink,
  denyDeviceLink: mocks.denyDeviceLink,
  cancelDeviceLink: mocks.cancelDeviceLink,
  signOutMyDeviceFromOrg: mocks.signOutMyDeviceFromOrg
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgs: mocks.orgs, activeOrg: mocks.orgs[0] })
}))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mocks.mobile, isMobileViewport: () => mocks.mobile }))
vi.mock('@/components/console/OrgGate', () => ({ signInThroughOrgSso: mocks.signInThroughOrgSso }))
vi.mock('swr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('swr')>()),
  useSWRConfig: () => ({ mutate: mocks.mutate })
}))

const {
  default: AddDeviceModal,
  DEVICE_LINK_POLL_MS,
  MAX_CODE_REPLACEMENTS,
  linkServerHost
} = await import('./AddDeviceModal')

const PIXEL = { name: 'Pixel 8', platform: 'android', model: 'Pixel 8', osVersion: '15', appVersion: '0.6.0' } as const

const onClose = vi.fn()
const onDeviceAdded = vi.fn()
let root: Root | undefined

beforeEach(() => {
  vi.useFakeTimers()
  mocks.mobile = false
  mocks.minted = 0
  mocks.expiry = {}
  mocks.view = {}
  mocks.orgs = [
    { id: 'o1', slug: 'acme', name: 'Acme' },
    { id: 'o2', slug: 'beta', name: 'Beta' }
  ]
  mocks.createDeviceLink.mockReset().mockImplementation(async () => {
    const id = `l${++mocks.minted}`
    mocks.expiry[id] = new Date(Date.now() + 120_000).toISOString()
    return {
      id,
      url: `https://console.example.test/mobile/link#v=1&s=api.example.test%2Fv1&c=code${mocks.minted}`,
      expiresAt: mocks.expiry[id]
    }
  })
  mocks.fetchDeviceLink.mockReset().mockImplementation(async (id: string) => ({
    status: 'waiting',
    expiresAt: mocks.expiry[id],
    orgId: 'o1',
    orgName: 'Acme',
    ...mocks.view[id]
  }))
  for (const fn of [
    mocks.approveDeviceLink,
    mocks.denyDeviceLink,
    mocks.cancelDeviceLink,
    mocks.signOutMyDeviceFromOrg,
    mocks.signInThroughOrgSso,
    mocks.mutate,
    onClose,
    onDeviceAdded
  ])
    fn.mockClear()
  document.body.innerHTML = ''
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.useRealTimers()
})

async function render(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root!.render(<AddDeviceModal onClose={onClose} onDeviceAdded={onDeviceAdded} />))
  await advance(0)
  return host
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)

async function click(label: string): Promise<void> {
  const target = button(label)
  expect(target, label).toBeTruthy()
  await act(async () => target!.click())
  await advance(0)
}

describe('AddDeviceModal', () => {
  it('shows a QR code for the current organization with its server, countdown and steps', async () => {
    const host = await render()
    expect(mocks.createDeviceLink).toHaveBeenCalledWith('o1', ['mcp:read', 'mcp:write'], false)
    expect(host.querySelector('svg[role="img"][aria-label="Sign-in QR code for the AgentConnect app"]')).toBeTruthy()
    const text = host.textContent ?? ''
    expect(text).toContain('api.example.test')
    expect(text).toContain('Expires in 2:00')
    expect(text).toContain('Tap Sign in with QR code.')
    expect(text).toContain('Do not share this code or a screenshot of it.')
    await advance(13_000)
    expect(host.textContent).toContain('Expires in 1:47')
  })

  it('polls the link every two seconds as its heartbeat', async () => {
    await render()
    expect(mocks.fetchDeviceLink).toHaveBeenCalledTimes(1)
    await advance(DEVICE_LINK_POLL_MS * 3)
    expect(mocks.fetchDeviceLink).toHaveBeenCalledTimes(4)
    expect(mocks.fetchDeviceLink).toHaveBeenLastCalledWith('l1')
  })

  it('offers no scope choice: every code asks for changes', async () => {
    const host = await render()
    expect(host.querySelector('button[role="switch"]')).toBeNull()
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(1)
    expect(mocks.createDeviceLink).toHaveBeenCalledWith('o1', ['mcp:read', 'mcp:write'], false)
  })

  it('asks for the phone’s number, signs the phone in, and offers to revoke it', async () => {
    const host = await render()
    mocks.view.l1 = { status: 'claimed', device: PIXEL, matchChoices: [23, 47, 81] }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('Allow Pixel 8 (Android · App 0.6.0) to sign in?')
    expect(host.textContent).toContain(
      'It will sign in to Acme, can make changes there, and can watch the Computers you are allowed to watch.'
    )
    expect(host.textContent).toContain('Only approve if this phone is in your hand right now.')
    expect(host.textContent).toContain('Pick the number shown on your phone.')
    expect(host.querySelector('svg[role="img"]')).toBeNull()
    // Picking a number is the approval: no separate Sign in button.
    expect(button('Sign in')).toBeUndefined()
    expect(button('23')?.getAttribute('aria-label')).toBe('Sign in with number 23')

    await click('47')
    expect(mocks.approveDeviceLink).toHaveBeenCalledWith('l1', 47)
    expect(host.textContent).toContain('Signing in…')

    mocks.view.l1 = { status: 'redeemed', device: PIXEL, deviceId: 'dev-1' }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('Pixel 8 is signed in to Acme.')
    expect(mocks.mutate).toHaveBeenCalledWith(['profile', 'devices'])
    expect(onDeviceAdded).toHaveBeenCalledWith('dev-1')
    // A redeemed link is settled: the heartbeat stops.
    const polls = mocks.fetchDeviceLink.mock.calls.length
    await advance(DEVICE_LINK_POLL_MS * 2)
    expect(mocks.fetchDeviceLink).toHaveBeenCalledTimes(polls)

    await click('Revoke')
    expect(mocks.signOutMyDeviceFromOrg).toHaveBeenCalledWith('dev-1', 'o1')
    expect(onClose).toHaveBeenCalled()
  })

  it('a wrong number refuses the phone and offers a new code', async () => {
    const host = await render()
    mocks.view.l1 = { status: 'claimed', device: PIXEL, matchChoices: [23, 47, 81] }
    await advance(DEVICE_LINK_POLL_MS)
    mocks.approveDeviceLink.mockRejectedValueOnce(new ApiError('the number does not match', 422))
    await click('81')
    expect(host.textContent).toContain('That number is not the one on the phone, so the sign-in was refused.')
    // The CP's denial on the next poll keeps this message.
    mocks.view.l1 = { status: 'denied', device: PIXEL }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('That number is not the one on the phone')
    await click('Show new code')
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(2)
  })

  it('denies the phone when the approval is cancelled', async () => {
    await render()
    mocks.view.l1 = { status: 'claimed', device: PIXEL }
    await advance(DEVICE_LINK_POLL_MS)
    await click('Cancel')
    expect(mocks.denyDeviceLink).toHaveBeenCalledWith('l1')
    expect(mocks.approveDeviceLink).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('replaces an expired code in place up to five times, then waits for Show new code', async () => {
    const host = await render()
    for (let n = 1; n <= MAX_CODE_REPLACEMENTS; n++) {
      mocks.view[`l${n}`] = { status: 'expired' }
      await advance(DEVICE_LINK_POLL_MS)
      expect(mocks.cancelDeviceLink).toHaveBeenCalledWith(`l${n}`)
    }
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(MAX_CODE_REPLACEMENTS + 1)

    mocks.view[`l${MAX_CODE_REPLACEMENTS + 1}`] = { status: 'expired' }
    await advance(DEVICE_LINK_POLL_MS * 3)
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(MAX_CODE_REPLACEMENTS + 1)
    expect(host.textContent).toContain('This code has expired.')
    expect(host.querySelector('svg[aria-hidden="true"]')).toBeTruthy()

    await click('Show new code')
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(MAX_CODE_REPLACEMENTS + 2)
    expect(host.textContent).not.toContain('This code has expired.')
  })

  it('cancels the open code when the dialog closes', async () => {
    await render()
    expect(mocks.cancelDeviceLink).not.toHaveBeenCalled()
    await act(async () => root!.unmount())
    root = undefined
    expect(mocks.cancelDeviceLink).toHaveBeenCalledWith('l1')
  })

  it('says so when the code was closed elsewhere, and can show a new one', async () => {
    const host = await render()
    mocks.view.l1 = { status: 'cancelled' }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('This code was closed in another window.')
    await click('Show new code')
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(2)
  })

  it('reports an approval that lapsed after the claim', async () => {
    const host = await render()
    mocks.view.l1 = { status: 'expired', device: PIXEL }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('The sign-in took too long and was stopped.')
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(1)
  })

  it('explains the per-member code limit', async () => {
    mocks.createDeviceLink.mockRejectedValueOnce(new ApiError('too many sign-in codes', 429))
    const host = await render()
    expect(host.textContent).toContain('Too many sign-in codes are open.')
  })

  it('sends an organization that requires SSO through its sign-in', async () => {
    mocks.orgs = [{ id: 'o1', slug: 'acme', name: 'Acme', ssoSignIn: { connectorId: 'conn-1' } }]
    mocks.createDeviceLink.mockRejectedValueOnce(new ApiError('sso', 403, ORG_SSO_SIGN_IN_REQUIRED))
    const host = await render()
    expect(host.textContent).toContain('Acme requires single sign-on.')
    await click('Sign in with SSO')
    expect(mocks.signInThroughOrgSso).toHaveBeenCalledWith('conn-1')
  })

  it('opens the app instead of showing a QR code on a phone, with the same approval', async () => {
    mocks.mobile = true
    const host = await render()
    expect(host.querySelector('svg[role="img"]')).toBeNull()
    const link = [...host.querySelectorAll('a')].find((a) => a.textContent?.includes('Open in the AgentConnect app'))!
    expect(link.getAttribute('href')).toBe(
      'https://console.example.test/mobile/link#v=1&s=api.example.test%2Fv1&c=code1'
    )
    expect(link.classList.contains('ph-no-capture')).toBe(true)
    // The fallback page must not replace the tab that keeps the code alive and approves it.
    expect(link.getAttribute('target')).toBe('_blank')
    // The phone pauses this tab while the app claims, so the link is asked for without the heartbeat rule, once.
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(1)
    expect(mocks.createDeviceLink).toHaveBeenLastCalledWith('o1', ['mcp:read', 'mcp:write'], true)
    // A rotation past the breakpoint keeps the link and its presentation: no new code, no cancel, never a QR code.
    mocks.mobile = false
    await advance(DEVICE_LINK_POLL_MS)
    expect(mocks.createDeviceLink).toHaveBeenCalledTimes(1)
    expect(mocks.cancelDeviceLink).not.toHaveBeenCalled()
    expect(host.querySelector('svg[role="img"]')).toBeNull()
    mocks.view.l1 = { status: 'claimed', device: PIXEL }
    await advance(DEVICE_LINK_POLL_MS)
    expect(host.textContent).toContain('Allow Pixel 8 (Android · App 0.6.0) to sign in?')
    // A link claimed before number matching offers no choices: Sign in, with any number.
    await click('Sign in')
    expect(mocks.approveDeviceLink).toHaveBeenCalledWith('l1', 10)
  })
})

describe('linkServerHost', () => {
  it('reads the API host from the fragment', () => {
    expect(linkServerHost('https://console.example.test/mobile/link#v=1&s=api.example.test%2Fv1&c=x')).toBe(
      'api.example.test'
    )
    expect(linkServerHost('https://console.example.test/mobile/link#v=1&c=x')).toBeNull()
  })
})
