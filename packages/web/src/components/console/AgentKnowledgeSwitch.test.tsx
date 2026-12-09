// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  role: 'owner' as 'owner' | 'collaborator',
  updateAgent: vi.fn(async (_id: string, _patch: unknown) => undefined)
}))

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ myRole: mocks.role }) }))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ updateAgent: mocks.updateAgent }) }))

import { AgentKnowledgeSwitch } from './AgentKnowledgeSwitch'

let host: HTMLDivElement
let root: Root

async function render(on: boolean) {
  await act(async () => {
    root.render(
      <AgentKnowledgeSwitch agent={{ id: 'agent-a', name: 'atlas', displayName: 'Atlas', autoPublishKnowledge: on }} />
    )
  })
}

const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')
// The confirmation portals to the body, outside the switch.
const dialog = () => document.querySelector('[role="dialog"]')

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.role = 'owner'
  mocks.updateAgent.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('publishing knowledge without review (organization-knowledge.md §16.2)', () => {
  it('asks an owner to confirm turning it on, saying what review stops and who reads the result', async () => {
    await render(false)
    await act(async () => toggle()!.click())
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    const text = dialog()?.textContent ?? ''
    expect(text).toContain("Publish Atlas's suggestions without review?")
    expect(text).toContain('text a model wrote')
    expect(text).toContain('Atlas alone finds a new entry through its knowledge tool')
    expect(text).toContain('every member of the organization can read it in the Library')

    const confirm = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Publish without review')
    await act(async () => confirm!.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('agent-a', { autoPublishKnowledge: true })
    expect(dialog()).toBeNull()
  })

  it('turns it off at once, with nothing to confirm', async () => {
    await render(true)
    await act(async () => toggle()!.click())
    expect(dialog()).toBeNull()
    expect(mocks.updateAgent).toHaveBeenCalledWith('agent-a', { autoPublishKnowledge: false })
  })

  it('keeps the dialog open with the reason when the save is refused', async () => {
    mocks.updateAgent.mockRejectedValueOnce(
      new Error('only an organization owner can let an agent publish knowledge without review')
    )
    await render(false)
    await act(async () => toggle()!.click())
    const confirm = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Publish without review')
    await act(async () => confirm!.click())
    expect(dialog()?.textContent).toContain('only an organization owner')
  })

  it('shows anyone else the state, with no control', async () => {
    mocks.role = 'collaborator'
    await render(true)
    expect(toggle()).toBeNull()
    expect(host.textContent).toContain('Publish suggestions without review')
    expect(host.textContent).toContain('On')
  })
})
