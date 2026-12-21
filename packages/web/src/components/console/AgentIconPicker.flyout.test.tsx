// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/Dialog'
import { AGENT_ICON_COLORS, AGENT_ICON_GLYPHS, type AgentIcon } from '@/lib/agent-icon'
import { AgentIconPicker } from './AgentIconPicker'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const value: AgentIcon = { kind: 'glyph', glyph: AGENT_ICON_GLYPHS[0]!, color: AGENT_ICON_COLORS[0]! }
const flyout = () => document.querySelector<HTMLElement>('[data-anchored-flyout]')
const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
const escape = () =>
  act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
  })

describe('AgentIconPicker flyout', () => {
  it('commits a changed glyph once when Escape closes it, and leaves the dialog under it open', async () => {
    const onCommit = vi.fn()
    const closeDialog = vi.fn()
    await act(async () =>
      root.render(
        <Dialog onClose={closeDialog} ariaLabel="Agent">
          <AgentIconPicker value={value} runtime="" onCommit={onCommit} />
        </Dialog>
      )
    )
    await act(async () => trigger().click())
    expect(flyout()?.getAttribute('role')).toBe('dialog')
    // The flyout opens inside the dialog's layer, so the dialog's focus trap does not pull focus out of it.
    expect(document.querySelector('[aria-modal="true"]')?.contains(flyout())).toBe(true)

    await act(async () => flyout()!.querySelectorAll<HTMLButtonElement>('button')[1]!.click())
    expect(onCommit).not.toHaveBeenCalled()

    await escape()
    expect(flyout()).toBeNull()
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ ...value, glyph: AGENT_ICON_GLYPHS[1] })
    expect(closeDialog).not.toHaveBeenCalled()
  })

  it('commits nothing when it closes on a press outside with the icon unchanged', async () => {
    const onCommit = vi.fn()
    await act(async () => root.render(<AgentIconPicker value={value} runtime="" onCommit={onCommit} />))
    await act(async () => trigger().click())
    await act(async () => document.querySelector<HTMLElement>('[data-anchored-flyout-backdrop]')!.click())
    expect(flyout()).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })
})
