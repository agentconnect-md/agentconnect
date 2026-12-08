// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'
import type { MemberDto } from '@/lib/api'
import { SessionShareDialog, type ShareVisibility } from './SessionShareDialog'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Put = { visibility: string; sharedWith?: string[] }
const wire = vi.hoisted(() => ({
  puts: [] as { visibility: string; sharedWith?: string[] }[],
  fail: null as Error | null,
  hold: null as Promise<void> | null
}))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  putSessionVisibility: vi.fn(async (_id: string, visibility: string, sharedWith?: string[]) => {
    wire.puts.push(sharedWith ? { visibility, sharedWith } : { visibility })
    if (wire.hold) await wire.hold
    if (wire.fail) throw wire.fail
    return { visibility, state: 'applied', sharedWith: sharedWith ?? [] } as never
  })
}))

const person = (userId: string, name: string, role: MemberDto['role'] = 'collaborator'): MemberDto => ({
  userId,
  email: `${name.toLowerCase()}@example.test`,
  name,
  picture: null,
  role,
  isCurrentUser: false,
  joinedAt: '2026-01-01T00:00:00Z'
})
const members = [
  person('u-olivia', 'Olivia'),
  person('u-ana', 'Ana'),
  person('u-ben', 'Ben'),
  person('u-oz', 'Oz', 'owner')
]
const buildBot: MemberDto = { ...person('sa-build', 'Build bot'), email: null }
const viewer = vi.hoisted(() => ({ me: 'u-olivia' }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    members: members.map((m) => ({ ...m, isCurrentUser: m.userId === viewer.me })),
    serviceAccounts: [buildBot],
    // Ben is no one the agent is shared with, and Oz reaches it as an organization owner.
    agents: [{ id: 'agent-1', visibility: 'restricted', sharedWith: ['u-olivia', 'u-ana', 'sa-build'] }]
  })
}))

let container: HTMLDivElement
let root: Root
const link = 'https://console.example.test/example-org/sessions/session-1?view=flat'

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  wire.puts = []
  wire.fail = null
  wire.hold = null
  viewer.me = 'u-olivia'
  vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function Share({ visibility }: { visibility: ShareVisibility | null }) {
  const [open, setOpen] = useState(true)
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      <SessionShareDialog
        open={open}
        title="Get api 1.5 ready to ship"
        place="#deploys"
        platform="slack"
        link={link}
        visibility={visibility}
        onClose={() => setOpen(false)}
      />
    </NextIntlClientProvider>
  )
}

const draw = (visibility: ShareVisibility | null) => act(() => root.render(<Share visibility={visibility} />))
const base = { sessionId: 's1', canChange: false, onChanged: () => {} }
const owned = {
  ...base,
  canChange: true,
  ownerUserId: 'u-olivia',
  agentId: 'agent-1',
  sharedWith: ['u-ana']
} satisfies Partial<ShareVisibility>
const dialog = () => document.querySelector('[data-share-dialog]')!
const copy = () =>
  [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Copy link')!
const field = () => dialog().querySelector<HTMLInputElement>('input[role="combobox"]')
const suggestions = () =>
  [...dialog().querySelectorAll('[role="listbox"]:not([hidden]) [role="option"]')].map(
    (o) => o.querySelector('.truncate')?.textContent
  )
const people = () =>
  [...dialog().querySelectorAll('[data-share-person]')].map((r) => r.getAttribute('data-share-person'))
const accessRow = () => dialog().querySelector('[data-share-access]')
const accessTrigger = () => dialog().querySelector<HTMLButtonElement>('[data-share-access-trigger]')
const accessChoices = () => [...document.querySelectorAll<HTMLButtonElement>('[data-share-access-choice]')]
const frame = () => act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))))
const openAccess = async () => {
  await act(async () => accessTrigger()!.click())
  await frame()
}
const pickAccess = (label: string) =>
  act(async () =>
    accessChoices()
      .find((b) => b.textContent === label)!
      .click()
  )
const keyOn = (el: Element, key: string) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
const removeButton = (name: string) => dialog().querySelector<HTMLButtonElement>(`[aria-label="Remove ${name}"]`)
const type = (text: string) =>
  act(() => {
    const input = field()!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
const press = (key: string) =>
  act(() => {
    field()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
const hold = () => {
  let release!: () => void
  wire.hold = new Promise<void>((resolve) => {
    release = resolve
  })
  return release
}

it('names a Slack-managed audience by its channel without offering a visibility change', () => {
  draw({ ...base, visibility: 'external', externalProvider: 'slack', externalResolution: 'settled' })
  expect(dialog().textContent).toContain('#deploys members in Slack')
  expect(dialog().textContent).toContain('Anyone who can access the channel can see this session.')
  expect(dialog().querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(field()).toBeNull()
  expect(dialog().textContent).not.toContain('People with access')
})

it('keeps a provider-bound session’s single card even when it reads as private', () => {
  draw({ ...owned, canChange: false, visibility: 'private', externalProvider: 'slack' })
  expect(dialog().textContent).toContain('Who can see it')
  expect(dialog().textContent).toContain('Only you can see this session.')
  expect(field()).toBeNull()
  expect(people()).toEqual([])
})

it('names the agent’s editors as the one audience, with no choice even for a session owner', () => {
  draw({ ...owned, visibility: 'editors' })
  expect(dialog().textContent).toContain('People who can edit this agent')
  expect(dialog().textContent).toContain('Only people who can edit this agent can see this session.')
  expect(dialog().querySelector('[role="radio"]')).toBeNull()
  expect(field()).toBeNull()
  expect(people()).toEqual([])
  expect(copy()).toBeDefined()
})

it('names a schedule’s audience as the one audience, and organization owners once it has no schedule', () => {
  draw({ ...owned, visibility: 'schedule', scheduleAudience: 'selected' })
  expect(dialog().textContent).toContain('People who can see this schedule')
  expect(dialog().querySelector('[role="radio"]')).toBeNull()
  expect(field()).toBeNull()
  expect(people()).toEqual([])
  draw({ ...base, visibility: 'schedule', scheduleAudience: 'owners' })
  expect(dialog().textContent).toContain('Organization owners')
  expect(dialog().textContent).toContain('Only organization owners can see this session.')
})

it('gives the owner the field, the people with access and the general access, top to bottom', () => {
  draw({ ...owned, visibility: 'private' })
  const text = dialog().textContent!
  expect(field()?.getAttribute('aria-label')).toBe('Add people')
  expect(text.indexOf('People with access')).toBeGreaterThan(-1)
  expect(text.indexOf('People with access')).toBeLessThan(text.indexOf('General access'))
  expect(people()).toEqual(['u-olivia', 'u-ana'])
  const ownerRow = dialog().querySelector('[data-share-person="u-olivia"]')!
  expect(ownerRow.textContent).toContain('Olivia (you)')
  expect(ownerRow.textContent).toContain('Owner')
  expect(ownerRow.querySelector('button')).toBeNull()
  expect(removeButton('Ana')).not.toBeNull()
  expect(accessRow()?.textContent).toBe('Restricted')
  expect(accessTrigger()?.getAttribute('aria-haspopup')).toBe('menu')
  expect(accessTrigger()?.getAttribute('aria-expanded')).toBe('false')
  expect(dialog().querySelector('[role="radio"]')).toBeNull()
  expect(copy()).toBeDefined()
})

it('opens general access as a menu of both choices, moved by arrows and closed by Escape back to its button', async () => {
  draw({ ...owned, visibility: 'private' })
  await openAccess()
  const menu = document.querySelector('[role="menu"]')!
  expect(menu.getAttribute('aria-label')).toBe('General access')
  expect(accessTrigger()?.getAttribute('aria-expanded')).toBe('true')
  expect(accessChoices().map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([
    ['Restricted', 'true'],
    ['Everyone', 'false']
  ])
  expect(document.activeElement?.textContent).toBe('Restricted')
  await keyOn(document.activeElement!, 'ArrowDown')
  expect(document.activeElement?.textContent).toBe('Everyone')
  await keyOn(document.activeElement!, 'ArrowDown')
  expect(document.activeElement?.textContent).toBe('Restricted')
  // Escape closes the menu, not the dialog.
  await keyOn(document.activeElement!, 'Escape')
  await frame()
  expect(accessChoices()).toEqual([])
  expect(dialog()).not.toBeNull()
  expect(document.activeElement).toBe(accessTrigger())
  // Picking the current choice only closes the menu.
  await openAccess()
  await pickAccess('Restricted')
  expect(accessChoices()).toEqual([])
  expect(wire.puts).toEqual([])
})

it('offers only people who can use the agent, less the owner and those already listed', () => {
  draw({ ...owned, visibility: 'private' })
  act(() => field()!.focus())
  expect(suggestions()).toEqual(['Oz', 'Build bot'])
  type('bu')
  expect(suggestions()).toEqual(['Build bot'])
  // Escape closes the suggestions, not the dialog.
  press('Escape')
  expect(suggestions()).toEqual([])
  expect(dialog()).not.toBeNull()
})

it('adds a picked member at once with the full list and the current visibility, showing the save on the row', async () => {
  const onChanged = vi.fn()
  draw({ ...owned, visibility: 'private', onChanged })
  act(() => field()!.focus())
  type('oz')
  const release = hold()
  press('Enter')
  expect(wire.puts).toEqual([{ visibility: 'private', sharedWith: ['u-ana', 'u-oz'] }])
  expect(people()).toEqual(['u-olivia', 'u-ana', 'u-oz'])
  expect(dialog().querySelector('[data-share-person="u-oz"] [aria-busy="true"]')).not.toBeNull()
  expect(field()!.value).toBe('')
  expect(copy().disabled).toBe(false)
  await act(async () => release())
  expect(removeButton('Oz')).not.toBeNull()
  expect(onChanged).toHaveBeenCalledWith({ visibility: 'private', state: 'applied', sharedWith: ['u-ana', 'u-oz'] })
})

it('keeps the list editable while everyone can see it, and removes with the full list and current visibility', async () => {
  draw({ ...owned, visibility: 'org' })
  expect(accessRow()?.textContent).toBe('Everyone')
  const release = hold()
  await act(async () => removeButton('Ana')!.click())
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: [] }])
  // General access waits while the list saves.
  expect(accessTrigger()?.getAttribute('aria-disabled')).toBe('true')
  await act(async () => accessTrigger()!.click())
  expect(accessChoices()).toEqual([])
  await act(async () => release())
  expect(people()).toEqual(['u-olivia'])
  expect(accessTrigger()?.getAttribute('aria-disabled')).toBe('false')
})

it('restores the list and says why when a save fails', async () => {
  wire.fail = new Error('Session update failed')
  draw({ ...owned, visibility: 'private' })
  await act(async () => removeButton('Ana')!.click())
  expect(people()).toEqual(['u-olivia', 'u-ana'])
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('Session update failed')

  act(() => field()!.focus())
  type('build')
  await act(async () => press('Enter'))
  expect(people()).toEqual(['u-olivia', 'u-ana'])
  expect(wire.puts.at(-1)).toEqual({ visibility: 'private', sharedWith: ['u-ana', 'sa-build'] })
})

it('widens general access at once and asks before restricting it, through the visibility flow', async () => {
  draw({ ...owned, visibility: 'private' })
  await openAccess()
  await pickAccess('Everyone')
  expect(wire.puts).toEqual([{ visibility: 'org' }])
  expect(accessChoices()).toEqual([])

  draw({ ...owned, visibility: 'org' })
  await openAccess()
  await pickAccess('Restricted')
  expect(wire.puts).toEqual([{ visibility: 'org' }])
  expect(copy().disabled).toBe(true)
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === 'Make private'
  )!
  await act(async () => confirm.click())
  expect(wire.puts).toEqual([{ visibility: 'org' }, { visibility: 'private' }])
  expect(dialog()).not.toBeNull()
})

it('shows anyone but the owner the people and general access read-only', () => {
  viewer.me = 'u-ana'
  draw({ ...owned, canChange: false, visibility: 'private' })
  expect(field()).toBeNull()
  expect(people()).toEqual(['u-olivia', 'u-ana'])
  expect(dialog().querySelector('[data-share-person="u-ana"]')?.textContent).toContain('Ana (you)')
  expect(removeButton('Ana')).toBeNull()
  expect(accessTrigger()).toBeNull()
  expect(dialog().querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(accessRow()?.textContent).toBe('Restricted')
  draw({ ...owned, canChange: false, visibility: 'org' })
  expect(accessRow()?.textContent).toBe('Everyone')
})

it('closes only after copying succeeds, then shows a transient confirmation outside the dialog', async () => {
  vi.useFakeTimers()
  let complete!: () => void
  vi.mocked(navigator.clipboard.writeText).mockReturnValue(
    new Promise<void>((resolve) => {
      complete = resolve
    })
  )
  draw({ ...base, visibility: 'private' })
  expect(accessRow()?.textContent).toBe('Restricted')
  expect(dialog().textContent).not.toContain('Done')
  expect(dialog().querySelector('textarea')).toBeNull()
  expect(copy().classList.contains('dsbtn-primary')).toBe(true)
  await act(async () => copy().click())
  expect(dialog()).not.toBeNull()
  expect(copy().disabled).toBe(true)
  expect(document.querySelector('[role="status"]')).toBeNull()
  await act(async () => complete())
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link)
  expect(dialog()).toBeNull()
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Link copied')
  act(() => vi.advanceTimersByTime(3000))
  expect(document.querySelector('[role="status"]')).toBeNull()
  expect(wire.puts).toEqual([] as Put[])
})

it.each(['denied', 'unavailable'])(
  'keeps the dialog open with a selected manual link when clipboard access is %s',
  async (reason) => {
    if (reason === 'denied')
      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    else vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard)
    draw({ ...base, visibility: 'private' })
    await act(async () => copy().click())
    const manual = dialog().querySelector('textarea')!
    expect(manual.value).toBe(link)
    expect(manual.selectionStart).toBe(0)
    expect(manual.selectionEnd).toBe(link.length)
    expect(document.activeElement).toBe(manual)
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("Couldn't copy")
    expect(document.querySelector('[role="status"]')).toBeNull()
    expect(copy().disabled).toBe(false)
  }
)

it('ignores a clipboard result after the user dismisses the dialog', async () => {
  let complete!: () => void
  vi.mocked(navigator.clipboard.writeText).mockReturnValue(
    new Promise<void>((resolve) => {
      complete = resolve
    })
  )
  draw(null)
  await act(async () => copy().click())
  act(() => dialog().querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click())
  await act(async () => complete())
  expect(dialog()).toBeNull()
  expect(document.querySelector('[role="status"]')).toBeNull()
})

it('keeps copying available while a visibility update is pending', async () => {
  draw({ ...owned, visibility: 'private', state: 'pending' })
  expect(copy().disabled).toBe(false)
  expect(accessTrigger()?.textContent).toBe('Restricted')
  expect(accessRow()?.querySelector('[role="img"][aria-label="Loading"]')).not.toBeNull()
  await act(async () => copy().click())
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link)
  expect(dialog()).toBeNull()
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Link copied')
})
