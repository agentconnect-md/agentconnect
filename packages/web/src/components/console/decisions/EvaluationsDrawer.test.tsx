// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { Dialog, DialogHeader } from '@/components/ui/Dialog'
import { EvaluationsDrawer } from './EvaluationParts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const escape = () =>
  act(
    () =>
      void (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
  )
const drawer = () => document.body.querySelector<HTMLElement>('[data-testid="history"]')
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

function Editor({ onClose, onBack }: { onClose: () => void; onBack?: () => void }) {
  const [history, setHistory] = useState(false)
  return (
    <NextIntlClientProvider locale="en" messages={{ Common: { actions: { close: 'Close' } } }}>
      <Dialog onClose={onClose} dismissOnBackdrop>
        <DialogHeader>Rules</DialogHeader>
        <button data-history onClick={() => setHistory(true)}>
          Recent evaluations
        </button>
        {history && (
          <EvaluationsDrawer
            title="Recent evaluations"
            closeLabel="Close recent evaluations"
            onClose={() => setHistory(false)}
            onBack={onBack}
            testId="history"
          >
            <button data-row>First evaluation</button>
          </EvaluationsDrawer>
        )}
      </Dialog>
    </NextIntlClientProvider>
  )
}

async function open(onClose: () => void, onBack?: () => void) {
  await act(() => root.render(<Editor onClose={onClose} onBack={onBack} />))
  const link = document.body.querySelector<HTMLButtonElement>('[data-history]')!
  act(() => link.focus())
  await act(() => link.click())
  await settle()
  return link
}

describe('EvaluationsDrawer over a dialog', () => {
  it('takes focus and keeps it, closes alone on Escape, and hands focus back to the link that opened it', async () => {
    const closeEditor = vi.fn()
    const link = await open(closeEditor)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close recent evaluations')
    const row = drawer()!.querySelector<HTMLButtonElement>('[data-row]')!
    act(() => row.focus())
    expect(document.activeElement).toBe(row)
    // Focus that strays to the dialog beneath comes back to the drawer.
    act(() => link.focus())
    expect(drawer()!.contains(document.activeElement)).toBe(true)

    escape()
    await settle()
    expect(drawer()).toBeNull()
    expect(closeEditor).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(link)

    escape()
    expect(closeEditor).toHaveBeenCalledTimes(1)
  })

  it('steps back from a detail on Escape, while its backdrop still closes it and leaves the one beneath alone', async () => {
    const onBack = vi.fn()
    const closeEditor = vi.fn()
    await open(closeEditor, onBack)
    escape()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(drawer()).not.toBeNull()
    const press = (node: HTMLElement) =>
      act(() => {
        node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        node.click()
      })
    press(drawer()!.querySelector<HTMLElement>('[data-row]')!)
    press(drawer()!.parentElement!)
    expect(drawer()).toBeNull()
    expect(closeEditor).not.toHaveBeenCalled()
    // The dialog beneath still answers its own backdrop afterwards.
    press(document.body.querySelector<HTMLElement>('.scrim')!)
    expect(closeEditor).toHaveBeenCalledTimes(1)
  })
})
