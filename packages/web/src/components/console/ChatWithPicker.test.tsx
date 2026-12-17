// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemberDto } from '@/lib/api'
import { ChatWithPicker, type PickerAgent, type PickerPerson } from './ChatWithPicker'

vi.mock('@/components/marks', () => ({ AgentIconView: () => <span /> }))

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const AGENTS: PickerAgent[] = [
  { id: 'a1', label: 'agentconnect', icon: null, runtime: 'claude' },
  { id: 'a2', label: 'deploy-bot', icon: null, runtime: 'claude' },
  { id: 'a3', label: 'review-bot', icon: null, runtime: 'codex' },
  { id: 'a4', label: 'oncall-bot', icon: null, runtime: 'claude', unavailable: 'oncall-bot is offline' }
]
const member = (userId: string, name: string): MemberDto => ({
  userId,
  name,
  email: `${userId}@example.test`,
  picture: null,
  role: 'collaborator',
  isCurrentUser: false,
  joinedAt: ''
})
const PEOPLE: PickerPerson[] = [
  { member: member('u-sam', 'Sam Lin'), account: false },
  { member: member('u-ana', 'Ana Kim'), account: false },
  { member: member('u-noah', 'Noah Patel'), account: false, cantUse: 'deploy-bot' }
]

function Harness({ initialPeople = [] as string[] }) {
  const [open, setOpen] = useState(false)
  const [primary, setPrimary] = useState('a1')
  const [added, setAdded] = useState<string[]>([])
  const [picked, setPicked] = useState<string[]>(initialPeople)
  const toggle = (set: typeof setAdded) => (id: string) =>
    set((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  return (
    <>
      <ChatWithPicker
        agents={AGENTS}
        primaryId={primary}
        addedIds={added}
        people={PEOPLE}
        pickedIds={picked}
        open={open}
        onOpenChange={setOpen}
        onSwitch={(id) => {
          setPrimary(id)
          setAdded([])
        }}
        onToggleAgent={toggle(setAdded)}
        onTogglePerson={toggle(setPicked)}
      />
      <output data-state>{[primary, ...added].join(',') + '|' + picked.join(',')}</output>
    </>
  )
}

const mount = (ui: React.ReactNode) => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(ui))
  return container
}
// The picker portals out of the composer, so look in the whole document.
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T & HTMLElement>(sel)!
const click = (el: HTMLElement) => act(() => el.click())
const state = () => q('output[data-state]').textContent
const open = () => click(q('[data-chat-with]'))

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

describe('ChatWithPicker', () => {
  it('switches to an agent alone with one click on its name, and closes', () => {
    mount(<Harness />)
    open()
    click(q('[data-picker-add="a3"]'))
    click(q('[data-picker-agent="a2"] [data-picker-row]'))
    expect(state()).toBe('a2|')
    expect(q('[role="dialog"]')).toBeNull()
  })

  it('adds and removes an agent beside the primary while the menu stays open', () => {
    mount(<Harness />)
    open()
    click(q('[data-picker-add="a3"]'))
    expect(state()).toBe('a1,a3|')
    expect(q('[role="dialog"]')).not.toBeNull()
    expect(q('[data-picker-add="a3"]')).toBeNull()
    click(q('[data-picker-remove="a3"]'))
    expect(state()).toBe('a1|')
    // An agent that can't take a session can be switched to, but not added.
    expect(q('[data-picker-add="a4"]')).toBeNull()
    expect(q('[data-picker-agent="a1"] [data-picker-add]')).toBeNull()
  })

  it('picks people on its own tab and filters by name or email', () => {
    mount(<Harness />)
    open()
    click([...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === 'People')!)
    click(q('[data-picker-person="u-ana"]'))
    expect(state()).toBe('a1|u-ana')
    expect(q('[data-picker-person="u-ana"]').getAttribute('aria-pressed')).toBe('true')
    const input = q<HTMLInputElement>('input[type="search"]')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'u-sam@')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const shown = [...document.querySelectorAll('[data-picker-person]')].map((el) =>
      el.getAttribute('data-picker-person')
    )
    expect(shown).toEqual(['u-sam'])
  })

  it('adds and removes people with the same chips as agents, and always offers Remove for one who cannot stay', () => {
    mount(<Harness initialPeople={['u-noah']} />)
    open()
    click([...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === 'People')!)
    click(q('[data-picker-person-add="u-sam"]'))
    expect(state()).toBe('a1|u-noah,u-sam')
    expect(q('[data-picker-person-add="u-sam"]')).toBeNull()
    expect(q('[data-picker-person-remove="u-sam"]').textContent).toContain('Added')
    click(q('[data-picker-person-remove="u-sam"]'))
    expect(state()).toBe('a1|u-noah')
    expect(q('[data-picker-person-remove="u-noah"]').textContent).toBe('Remove')
    click(q('[data-picker-person-remove="u-noah"]'))
    expect(state()).toBe('a1|')
    expect(q('[role="dialog"]')).not.toBeNull()
  })

  it('stacks the agents and people in its trigger, three faces at most, and names them all', () => {
    mount(<Harness initialPeople={['u-sam', 'u-ana', 'u-noah']} />)
    const trigger = q('[data-chat-with]')
    expect(trigger.getAttribute('title')).toBe('Chat with agentconnect, Sam Lin, Ana Kim, Noah Patel')
    expect(trigger.textContent).toContain('+2')
    expect(container!.querySelectorAll('[data-chat-with-person]').length).toBe(1)
  })
})
