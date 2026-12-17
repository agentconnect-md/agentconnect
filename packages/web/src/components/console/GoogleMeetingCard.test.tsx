// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type MeetingIntegrationDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  data: undefined as unknown,
  useSWR: vi.fn(),
  mutate: vi.fn(),
  setMeetingIntegration: vi.fn()
}))

vi.mock('swr', () => ({
  default: (key: unknown) => {
    mocks.useSWR(key)
    return { data: mocks.data, mutate: mocks.mutate }
  }
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'o1' } }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  setMeetingIntegration: mocks.setMeetingIntegration
}))

const { GoogleMeetingCard } = await import('./GoogleMeetingCard')

const setEnv = (env: Record<string, string>) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = env
}
const state = (over: Partial<MeetingIntegrationDto> = {}): MeetingIntegrationDto => ({
  enabled: false,
  enabledAt: null,
  enabledByUserId: null,
  noticeAcceptedAt: null,
  canEdit: true,
  ...over
})

let host: HTMLDivElement
let root: Root

const render = () => act(async () => root.render(<GoogleMeetingCard />))
const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!
const dialog = () => document.querySelector('[role="dialog"]')

beforeEach(() => {
  setEnv({ MEETING_SERVICE: 'true' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.data = state()
  mocks.useSWR.mockClear()
  mocks.mutate.mockReset().mockResolvedValue(undefined)
  mocks.setMeetingIntegration.mockReset().mockImplementation(async (_org, input) => state({ enabled: input.enabled }))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  setEnv({})
})

describe('GoogleMeetingCard', () => {
  it('renders and reads nothing on a deployment without a meeting service', async () => {
    setEnv({})
    await render()
    expect(host.innerHTML).toBe('')
    expect(mocks.useSWR).not.toHaveBeenCalled()
  })

  it('takes the one-time notice before an owner first turns it on', async () => {
    await render()
    expect(mocks.useSWR).toHaveBeenCalledWith(['console', 'o1', 'meeting-integration'])
    await act(async () => toggle().click())
    expect(mocks.setMeetingIntegration).not.toHaveBeenCalled()
    const text = dialog()?.textContent ?? ''
    expect(text).toContain('Before agents join meetings')
    expect(text).toContain('records the audio, and transcribes it')
    expect(text).toContain('deleted after 7 days')
    expect(text).toContain('Anyone who can continue the conversation')
    expect(text).toContain('A meeting in progress continues until it ends.')
    expect(text).toContain("Google Meet's terms")
    expect(text).toContain('You confirm this once for your organization.')
    const confirm = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Turn on Google Meeting')!
    await act(async () => confirm.click())
    expect(mocks.setMeetingIntegration).toHaveBeenCalledWith('o1', { enabled: true, acceptNotice: true })
    expect(dialog()).toBeNull()
  })

  it('turns off, and on again once the notice was accepted, without asking', async () => {
    mocks.data = state({ enabled: true, noticeAcceptedAt: '2026-12-17T00:00:00.000Z' })
    await render()
    expect(host.textContent).toContain('Turn it on for each agent in its Tools tab.')
    await act(async () => toggle().click())
    expect(mocks.setMeetingIntegration).toHaveBeenLastCalledWith('o1', { enabled: false })
    mocks.data = state({ enabled: false, noticeAcceptedAt: '2026-12-17T00:00:00.000Z' })
    await render()
    await act(async () => toggle().click())
    expect(dialog()).toBeNull()
    expect(mocks.setMeetingIntegration).toHaveBeenLastCalledWith('o1', { enabled: true })
  })

  it('shows the switch read-only to members who are not owners', async () => {
    mocks.data = state({ canEdit: false })
    await render()
    expect(toggle().disabled).toBe(true)
    expect(host.textContent).toContain('Only organization owners can change this.')
  })

  it('opens the notice when the save says it is still needed', async () => {
    mocks.data = state({ noticeAcceptedAt: '2026-12-17T00:00:00.000Z' })
    mocks.setMeetingIntegration.mockRejectedValueOnce(new ApiError('notice', 409, 'MEETING_NOTICE_REQUIRED'))
    await render()
    await act(async () => toggle().click())
    expect(dialog()?.textContent).toContain('Before agents join meetings')
  })
})
