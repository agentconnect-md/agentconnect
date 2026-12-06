// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  archive: vi.fn(async (_bots: unknown, _org: string) => true),
  updateAgent: vi.fn(async (_id: string, _patch: unknown) => undefined)
}))

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-a' } }) }))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ updateAgent: mocks.updateAgent }) }))
vi.mock('@/components/console/platforms/registry', () => ({ botsHaveConversationArchive: mocks.archive }))

import { AgentNotesSwitch } from './AgentNotesSwitch'

let host: HTMLDivElement
let root: Root
const bots = [{ botId: 'bot-a', platform: 'example' }]

async function render(canEdit = true, enabled = true) {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <AgentNotesSwitch agent={{ id: 'agent-a', canEdit, notes: { enabled, quietMinutes: 30 } }} bots={bots} />
      </SWRConfig>
    )
  })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.archive.mockReset()
  mocks.archive.mockResolvedValue(true)
  mocks.updateAgent.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('the notes setting (notes.md §6)', () => {
  it('is hidden when none of the agent’s bots has an archive', async () => {
    mocks.archive.mockResolvedValue(false)
    await render()
    expect(host.querySelector('[data-agent-notes]')).toBeNull()
  })

  it('turns notes off and picks the quiet interval', async () => {
    await render()
    expect(host.querySelector('[data-agent-notes]')).not.toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!.click())
    expect(mocks.updateAgent).toHaveBeenCalledWith('agent-a', { notes: { enabled: false } })
    const select = host.querySelector('select')!
    expect([...select.options].map((o) => o.textContent)).toEqual([
      '10 minutes',
      '30 minutes',
      '1 hour',
      '4 hours',
      '1 day'
    ])
    await act(async () => {
      select.value = '240'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(mocks.updateAgent).toHaveBeenCalledWith('agent-a', { notes: { quietMinutes: 240 } })
  })

  it('shows the interval only while notes are on, and no controls to someone who cannot edit', async () => {
    await render(false, false)
    expect(host.querySelector('select')).toBeNull()
    expect(host.querySelector('button[role="switch"]')).toBeNull()
    expect(host.textContent).toContain('Off')
  })
})
