// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'
import { ApiError, type AgentSharingInput, type MemberDto } from '@/lib/api'
import type { Agent } from '@/lib/data'
import { AgentAccessSummary, AgentShareDialog, agentSharingBody, type AgentSharingValue } from './AgentShareDialog'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const wire = vi.hoisted(() => ({
  puts: [] as AgentSharingInput[],
  fail: null as Error | null
}))

const person = (userId: string, name: string, current = false): MemberDto => ({
  userId,
  email: `${name.toLowerCase()}@example.test`,
  name,
  picture: null,
  role: 'collaborator',
  isCurrentUser: current,
  joinedAt: '2026-01-01T00:00:00Z'
})
const members = [person('u-olivia', 'Olivia', true), person('u-ana', 'Ana'), person('u-ben', 'Ben')]

vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    members,
    serviceAccounts: [],
    saveAgentSharing: vi.fn(async (id: string, body: AgentSharingInput) => {
      wire.puts.push(body)
      if (wire.fail) throw wire.fail
      // As the control plane: an omitted field keeps its stored value, and an omitted chatOnly drops people who left.
      current = {
        ...current,
        id,
        visibility: body.visibility,
        sharedWith: body.sharedWith,
        chatOnly: body.chatOnly ?? current.chatOnly.filter((userId) => body.sharedWith.includes(userId)),
        orgAccess: body.orgAccess ?? current.orgAccess,
        chatAccess: body.chatAccess ?? current.chatAccess
      }
      return current
    })
  })
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1', name: 'Example Org' }, orgPath: (p: string) => `/example-org${p}` })
}))

let current: Agent
const agentOf = (over: Partial<Agent> = {}): Agent =>
  ({
    id: 'agent-1',
    name: 'deploy',
    displayName: 'Deploy',
    visibility: 'restricted',
    sharedWith: ['u-olivia', 'u-ana'],
    chatAccess: 'conversation',
    chatOnly: [],
    orgAccess: 'edit',
    canEdit: true,
    canManageSharing: true,
    ...over
  }) as Agent

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  wire.puts = []
  wire.fail = null
  vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function Share({ agent }: { agent: Agent }) {
  const [open, setOpen] = useState(true)
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      {open ? <AgentShareDialog agent={agent} onClose={() => setOpen(false)} /> : null}
    </NextIntlClientProvider>
  )
}

const draw = (over: Partial<Agent> = {}) => {
  current = agentOf(over)
  act(() => root.render(<Share agent={current} />))
}
const dialog = () => document.querySelector('[data-agent-share-dialog]')!
const sectionTitles = () =>
  [...dialog().querySelectorAll('section')].map(
    (s) => document.getElementById(s.getAttribute('aria-labelledby')!)?.textContent
  )
const people = () =>
  [...dialog().querySelectorAll('[data-share-person]')].map((r) => r.getAttribute('data-share-person'))
const field = () => dialog().querySelector<HTMLInputElement>('input[role="combobox"]')
const menu = (id: string) => dialog().querySelector<HTMLButtonElement>(`[data-share-menu="${id}"]`)
const roleMenu = (userId: string) =>
  dialog().querySelector<HTMLButtonElement>(`[data-share-person="${userId}"] [data-share-menu="role"]`)
const frame = () => act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))))
const openMenu = async (trigger: HTMLButtonElement) => {
  await act(async () => trigger.click())
  await frame()
}
const pick = async (id: string, choice: string) => {
  await openMenu(menu(id)!)
  await act(async () => document.querySelector<HTMLButtonElement>(`[data-share-choice="${choice}"]`)!.click())
}
const pickRole = async (userId: string, choice: 'edit' | 'chat') => {
  await openMenu(roleMenu(userId)!)
  await act(async () => document.querySelector<HTMLButtonElement>(`[data-share-choice="${choice}"]`)!.click())
}
const remove = async (userId: string) => {
  await openMenu(roleMenu(userId)!)
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-action="remove"]')!.click())
}
const menuActions = () => [...document.querySelectorAll('[data-share-menu-item]')].map((b) => b.textContent)

it('shows Add people, then People with access led by organization owners, General access and In chat', () => {
  draw()
  expect(dialog().textContent).toContain('Share “Deploy”')
  expect(field()?.getAttribute('aria-label')).toBe('Add people')
  expect(sectionTitles()).toEqual(['People with access', 'General access', 'In chat'])
  expect(people()).toEqual(['owners', 'u-olivia', 'u-ana'])
  const owners = dialog().querySelector('[data-share-person="owners"]')!
  expect(owners.textContent).toBe('Organization ownersAlways have access')
  expect(owners.querySelector('button')).toBeNull()
  expect(dialog().querySelector('[data-share-person="u-olivia"]')?.textContent).toContain('Olivia (you)')
  expect(roleMenu('u-ana')?.textContent).toBe('Can edit')
  expect(roleMenu('u-ana')?.getAttribute('aria-label')).toBe('Role for Ana: Can edit')
  expect(menu('access')?.textContent).toBe('Restricted')
  expect(menu('org-role')).toBeNull()
  expect(menu('chat')?.textContent).toBe('Everyone in the conversation')
  expect([...dialog().querySelectorAll('.modalfoot button')].map((b) => b.textContent)).toEqual(['Copy link', 'Done'])
})

it('saves General access at once with the list, and leaves the roles and In chat out of the body', async () => {
  draw({ chatOnly: ['u-ana'] })
  await pick('access', 'org')
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: ['u-olivia', 'u-ana'] }])
  expect(menu('access')?.textContent).toBe('Everyone in Example Org')
  expect(menu('org-role')?.textContent).toBe('Can edit')
})

it('gives everyone in the organization a role beside General access', async () => {
  draw({ visibility: 'org', sharedWith: [] })
  expect(menu('org-role')?.getAttribute('aria-label')).toBe('Role for general access: Can edit')
  await openMenu(menu('org-role')!)
  expect(menuActions()).toEqual(['Can edit', 'Can chat'])
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="chat"]')!.click())
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: [], orgAccess: 'chat' }])
  expect(menu('org-role')?.textContent).toBe('Can chat')
  await pick('access', 'restricted')
  expect(menu('org-role')).toBeNull()
})

it('saves In chat at once with the current audience and no role fields', async () => {
  draw({ visibility: 'org', sharedWith: ['u-ana'], chatOnly: ['u-ana'], orgAccess: 'chat' })
  await pick('chat', 'restricted')
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: ['u-ana'], chatAccess: 'restricted' }])
  expect(menu('chat')?.textContent).toBe('Only people with access')
})

it('renders each person’s role from chatOnly and changes it through the sharing endpoint', async () => {
  draw({ chatOnly: ['u-ana'] })
  expect(roleMenu('u-olivia')?.textContent).toBe('Can edit')
  expect(roleMenu('u-ana')?.textContent).toBe('Can chat')
  await openMenu(roleMenu('u-olivia')!)
  expect(menuActions()).toEqual(['Can edit', 'Can chat', 'Remove'])
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="chat"]')!.click())
  expect(wire.puts.at(-1)).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-olivia', 'u-ana'],
    chatOnly: ['u-ana', 'u-olivia']
  })
  expect(roleMenu('u-olivia')?.textContent).toBe('Can chat')
  await pickRole('u-ana', 'edit')
  expect(wire.puts.at(-1)).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-olivia', 'u-ana'],
    chatOnly: ['u-olivia']
  })
})

it('adds a person who can edit and removes a person with no role fields, then sends chatOnly for a new role', async () => {
  draw({ chatOnly: ['u-ana'] })
  act(() => field()!.focus())
  act(() => field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await act(async () => {})
  expect(wire.puts).toEqual([{ visibility: 'restricted', sharedWith: ['u-olivia', 'u-ana', 'u-ben'] }])
  expect(roleMenu('u-ben')?.textContent).toBe('Can edit')
  await remove('u-ana')
  expect(wire.puts.at(-1)).toEqual({ visibility: 'restricted', sharedWith: ['u-olivia', 'u-ben'] })
  expect(people()).toEqual(['owners', 'u-olivia', 'u-ben'])
  // The baseline is the server's answer, so the new person's role change sends only that.
  await pickRole('u-ben', 'chat')
  expect(wire.puts.at(-1)).toEqual({ visibility: 'restricted', sharedWith: ['u-olivia', 'u-ben'], chatOnly: ['u-ben'] })
})

it('shows the control plane’s refusal under In chat and keeps the stored choice', async () => {
  wire.fail = new ApiError('In chat restriction is not available for this agent yet.', 409)
  draw()
  await pick('chat', 'restricted')
  const alert = dialog().querySelector('[data-agent-share-chat] [role="alert"]')
  expect(alert?.textContent).toBe('In chat restriction is not available for this agent yet.')
  expect(menu('chat')?.textContent).toBe('Everyone in the conversation')
})

it('says in its own words that the daemons must be upgraded before limiting chat', async () => {
  wire.fail = new ApiError(
    'upgrade the serving daemons before limiting chat to people with access',
    409,
    'CHAT_ACCESS_UNSUPPORTED'
  )
  draw()
  await pick('chat', 'restricted')
  expect(dialog().querySelector('[data-agent-share-chat] [role="alert"]')?.textContent).toBe(
    'Upgrade the daemons that run this agent before limiting chat to people with access.'
  )
})

it('keeps the last member of a restricted agent', async () => {
  draw({ sharedWith: ['u-ana'] })
  await openMenu(roleMenu('u-ana')!)
  expect(menuActions()).toEqual(['Can edit', 'Can chat'])
  await act(async () => document.querySelector<HTMLButtonElement>('[data-share-choice="edit"]')!.click())
  expect(wire.puts).toEqual([])
  draw({ visibility: 'org', sharedWith: ['u-ana'] })
  await openMenu(roleMenu('u-ana')!)
  expect(menuActions()).toEqual(['Can edit', 'Can chat', 'Remove'])
})

it('shows everything read-only to someone who may not change sharing', () => {
  draw({ canManageSharing: false, canEdit: false, chatAccess: 'restricted', chatOnly: ['u-olivia'] })
  expect(dialog().getAttribute('data-share-editable')).toBe('false')
  expect(field()).toBeNull()
  expect(dialog().querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(dialog().querySelector('[data-share-person="u-olivia"]')?.textContent).toContain('Can chat')
  expect(dialog().querySelector('[data-share-person="u-ana"]')?.textContent).toContain('Can edit')
  expect(dialog().querySelector('[data-agent-share-access]')?.textContent).toContain('Restricted')
  expect(dialog().querySelector('[data-agent-share-chat]')?.textContent).toContain('Only people with access')
  draw({ canManageSharing: false, visibility: 'org', sharedWith: [], orgAccess: 'chat' })
  expect(dialog().querySelector('[data-agent-share-access]')?.textContent).toBe(
    'General accessEveryone in Example OrgCan chat'
  )
})

it('opens the In chat tooltip from keyboard focus, outside the dialog and inside the viewport', () => {
  vi.useFakeTimers()
  draw()
  const info = dialog().querySelector<HTMLButtonElement>('[data-agent-share-info]')!
  expect(info.getAttribute('aria-label')).toBe('About In chat')
  expect(info.tabIndex).toBe(0)
  const lines =
    'Who this agent answers in a channel or chat it’s added to. ' +
    'For example, in #support: everyone in #support, guests included, or only the people who have access.'
  expect(document.getElementById(info.getAttribute('aria-describedby')!)?.textContent).toBe(lines)
  // The icon sits near the dialog's left edge, where a tip centered on it would overflow.
  vi.spyOn(info, 'getBoundingClientRect').mockReturnValue(new DOMRect(70, 120, 16, 16))
  act(() => info.focus())
  expect(document.activeElement).toBe(info)
  act(() => vi.advanceTimersByTime(300))
  const tip = document.querySelector<HTMLElement>('[role="tooltip"]')!
  expect(tip.querySelector('[data-agent-share-tip]')?.textContent).toBe(lines.replace('. For', '.For'))
  expect(dialog().contains(tip)).toBe(false)
  expect(tip.parentElement).toBe(document.body)
  expect(tip.className).toContain('fixed')
  expect(parseFloat(tip.style.left)).toBeGreaterThanOrEqual(8)
  expect(parseFloat(tip.style.left) + parseFloat(tip.style.width)).toBeLessThanOrEqual(window.innerWidth - 8)
  // Escape closes the tip and leaves the dialog open; blur closes it too.
  act(() => info.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  expect(document.querySelector('[role="tooltip"]')).toBeNull()
  expect(dialog()).not.toBeNull()
  vi.useRealTimers()
})

it('copies the agent page’s link and closes on Done', async () => {
  draw()
  const [copy, done] = [...dialog().querySelectorAll<HTMLButtonElement>('.modalfoot button')]
  await act(async () => copy!.click())
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`${window.location.origin}/example-org/agents/agent-1`)
  act(() => done!.click())
  expect(document.querySelector('[data-agent-share-dialog]')).toBeNull()
  expect(wire.puts).toEqual([])
})

it('summarizes access on the agent page, with Share only for whoever may change it', () => {
  const onShare = vi.fn()
  const summary = (agent: Agent, share: (() => void) | null) =>
    act(() =>
      root.render(
        <NextIntlClientProvider locale="en" messages={messages}>
          <AgentAccessSummary agent={agent} onShare={share} />
        </NextIntlClientProvider>
      )
    )
  summary(agentOf({ chatAccess: 'restricted' }), onShare)
  const card = container.querySelector('[data-agent-access-summary]')!
  expect(card.querySelectorAll('[title$="can access this restricted resource."]').length).toBe(2)
  expect(card.querySelector('[data-agent-access-general]')?.textContent).toBe('General accessRestricted')
  expect(card.querySelector('[data-agent-access-chat]')?.textContent).toBe('In chatOnly people with access')
  act(() => card.querySelector<HTMLButtonElement>('[data-agent-share-open]')!.click())
  expect(onShare).toHaveBeenCalledOnce()
  summary(agentOf({ visibility: 'org', sharedWith: [], canManageSharing: false }), null)
  expect(container.querySelector('[data-agent-share-open]')).toBeNull()
  expect(container.querySelector('[data-agent-access-general]')?.textContent).toBe(
    'General accessEveryone in Example Org'
  )
  expect(container.querySelector('[data-agent-access-chat]')?.textContent).toBe('In chatEveryone in the conversation')
})

it('builds a form save’s body with only the role fields that changed', () => {
  const from: AgentSharingValue = {
    visibility: 'restricted',
    sharedWith: ['u-ana'],
    chatAccess: 'conversation',
    chatOnly: ['u-ana'],
    orgAccess: 'edit'
  }
  expect(agentSharingBody(from, { ...from, chatAccess: 'restricted' })).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-ana'],
    chatAccess: 'restricted'
  })
  expect(agentSharingBody(from, { ...from, visibility: 'org', orgAccess: 'chat' })).toEqual({
    visibility: 'org',
    sharedWith: ['u-ana'],
    orgAccess: 'chat'
  })
  // Added as Can edit, or removed: membership only.
  expect(agentSharingBody(from, { ...from, sharedWith: ['u-ana', 'u-ben'] })).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-ana', 'u-ben']
  })
  expect(agentSharingBody({ ...from, sharedWith: ['u-ana', 'u-ben'] }, from)).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-ana']
  })
  // Added as Can chat in the same save.
  expect(agentSharingBody(from, { ...from, sharedWith: ['u-ana', 'u-ben'], chatOnly: ['u-ana', 'u-ben'] })).toEqual({
    visibility: 'restricted',
    sharedWith: ['u-ana', 'u-ben'],
    chatOnly: ['u-ana', 'u-ben']
  })
})
