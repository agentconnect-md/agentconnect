// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { Dialog } from '@/components/ui/Dialog'
import { DecisionChainSheet } from './DecisionChainControls'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const messages = {
  Common: { actions: { close: 'Close' } },
  Decisions: { save: 'Save', cancel: 'Cancel', chain: { path: 'Path' }, binding: { close: 'Close' } }
}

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

it('hosts its own flyouts above the dialog it covers, and Escape closes the flyout before the sheet', async () => {
  const onCancel = vi.fn()
  const onClose = vi.fn()
  await act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <Dialog onClose={onClose} ariaLabel="Editor">
          <DecisionChainSheet
            depth={1}
            top
            parent="First"
            title="Second"
            canWrite
            onParent={() => {}}
            onSave={() => {}}
            onCancel={onCancel}
          >
            <AnchoredFlyout ariaLabel="Options" trigger={({ toggle }) => <button onClick={toggle}>open</button>}>
              {() => <button>option</button>}
            </AnchoredFlyout>
          </DecisionChainSheet>
        </Dialog>
      </NextIntlClientProvider>
    )
  )
  const editor = document.querySelector<HTMLElement>('[aria-label="Editor"]')!
  const sheet = document.querySelector<HTMLElement>('[aria-label="Second"]')!
  const open = [...sheet.querySelectorAll('button')].find((button) => button.textContent === 'open')!
  act(() => open.click())
  const flyout = document.querySelector<HTMLElement>('[data-anchored-flyout]')!
  expect(editor.contains(flyout)).toBe(false)
  expect(sheet.parentElement!.contains(flyout)).toBe(true)
  expect(flyout.closest('[inert]')).toBeNull()

  const escape = () =>
    act(
      () =>
        void flyout.ownerDocument.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
    )
  escape()
  expect(document.querySelector('[data-anchored-flyout]')).toBeNull()
  expect(onCancel).not.toHaveBeenCalled()
  escape()
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
})
