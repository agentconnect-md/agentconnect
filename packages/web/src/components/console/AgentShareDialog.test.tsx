// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'
import { ApiError, type AgentSharingInput, type MemberDto } from '@/lib/api'
import type { Agent } from '@/lib/data'
import { AgentAccessSummary, AgentShareDialog } from './AgentShareDialog'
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
      return { ...agentOf(), id, ...body, chatAccess: body.chatAccess ?? current.chatAccess }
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
const removeButton = (name: string) => dialog().querySelector<HTMLButtonElement>(`[aria-label="Remove ${name}"]`)
const frame = () => act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))))
const pick = async (id: string, choice: string) => {
  await act(async () => menu(id)!.click())
  await frame()
  await act(async () => document.querySelector<HTMLButtonElement>(`[data-share-choice="${choice}"]`)!.click())
}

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
  expect(menu('access')?.textContent).toBe('Restricted')
  expect(menu('chat')?.textContent).toBe('Everyone in the conversation')
  expect([...dialog().querySelectorAll('.modalfoot button')].map((b) => b.textContent)).toEqual(['Copy link', 'Done'])
})

it('saves General access at once with the list and leaves In chat out of the body', async () => {
  draw()
  await pick('access', 'org')
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: ['u-olivia', 'u-ana'] }])
  expect(menu('access')?.textContent).toBe('Everyone in Example Org')
})

it('saves In chat at once with the current audience', async () => {
  draw({ visibility: 'org', sharedWith: [] })
  await pick('chat', 'restricted')
  expect(wire.puts).toEqual([{ visibility: 'org', sharedWith: [], chatAccess: 'restricted' }])
  expect(menu('chat')?.textContent).toBe('Only people with access')
})

it('adds and removes people through the sharing endpoint', async () => {
  draw()
  act(() => field()!.focus())
  act(() => field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await act(async () => {})
  expect(wire.puts).toEqual([{ visibility: 'restricted', sharedWith: ['u-olivia', 'u-ana', 'u-ben'] }])
  await act(async () => removeButton('Ana')!.click())
  expect(wire.puts.at(-1)).toEqual({ visibility: 'restricted', sharedWith: ['u-olivia', 'u-ben'] })
  expect(people()).toEqual(['owners', 'u-olivia', 'u-ben'])
})

it('shows the control plane’s refusal under In chat and keeps the stored choice', async () => {
  wire.fail = new ApiError('In chat restriction is not available for this agent yet.', 409)
  draw()
  await pick('chat', 'restricted')
  const alert = dialog().querySelector('[data-agent-share-chat] [role="alert"]')
  expect(alert?.textContent).toBe('In chat restriction is not available for this agent yet.')
  expect(menu('chat')?.textContent).toBe('Everyone in the conversation')
})

it('keeps the last member of a restricted agent', async () => {
  draw({ sharedWith: ['u-ana'] })
  const last = removeButton('Ana')!
  expect(last.disabled).toBe(true)
  expect(last.title).toBe('Select another member before removing the last person')
  await act(async () => last.click())
  expect(wire.puts).toEqual([])
  draw({ visibility: 'org', sharedWith: ['u-ana'] })
  expect(removeButton('Ana')!.disabled).toBe(false)
})

it('shows everything read-only to someone who may not change sharing', () => {
  draw({ canManageSharing: false, chatAccess: 'restricted' })
  expect(dialog().getAttribute('data-share-editable')).toBe('false')
  expect(field()).toBeNull()
  expect(removeButton('Ana')).toBeNull()
  expect(dialog().querySelector('[aria-haspopup="menu"]')).toBeNull()
  expect(dialog().querySelector('[data-agent-share-access]')?.textContent).toContain('Restricted')
  expect(dialog().querySelector('[data-agent-share-chat]')?.textContent).toContain('Only people with access')
})

it('opens the In chat tooltip from keyboard focus on its info button', () => {
  draw()
  const info = dialog().querySelector<HTMLButtonElement>('[data-agent-share-info]')!
  expect(info.getAttribute('aria-label')).toBe('About In chat')
  expect(info.tabIndex).toBe(0)
  act(() => info.focus())
  expect(document.activeElement).toBe(info)
  const tip = document.getElementById(info.getAttribute('aria-describedby')!)!
  expect(tip.getAttribute('role')).toBe('tooltip')
  expect(tip.className).toContain('group-focus-within:visible')
  expect(tip.textContent).toBe(
    'Who this agent answers in a channel or chat it’s added to.' +
      'For example, in #support: everyone in #support, guests included, or only the people who have access.'
  )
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
