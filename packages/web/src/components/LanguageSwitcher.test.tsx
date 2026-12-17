// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const refresh = vi.fn()
const setLocale = vi.fn(async (_locale: string) => {})
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/i18n/actions', () => ({ setLocale: (locale: string) => setLocale(locale) }))
vi.mock('@/components/ui', () => ({ Icon: ({ name }: { name: string }) => <span data-icon={name} /> }))

import { DropdownMenu } from '@/components/ui/DropdownMenu'
import { LanguageSubmenu } from './LanguageSwitcher'

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.clearAllMocks()
})

async function render() {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root?.render(
      <DropdownMenu trigger={<button data-account="">Account</button>}>
        <LanguageSubmenu />
      </DropdownMenu>
    )
  )
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-account]')!.click())
  return document.querySelector<HTMLButtonElement>('[role="menu"] [aria-haspopup="menu"]')!
}

const menus = () => document.querySelectorAll('[role="menu"]')

describe('LanguageSubmenu', () => {
  it('opens the locale list as a submenu with the current locale checked', async () => {
    const trigger = await render()
    expect(trigger.textContent).toBe('Language')
    expect(menus()).toHaveLength(1)

    await act(async () => trigger.click())

    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(items.map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['English', 'true'],
      ['简体中文 (Beta)', 'false']
    ])
  })

  it('switches locale and closes the parent menu when another locale is picked', async () => {
    const trigger = await render()
    await act(async () => trigger.click())

    const zh = document.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="false"]')!
    await act(async () => zh.click())

    expect(setLocale).toHaveBeenCalledWith('zh-CN')
    expect(refresh).toHaveBeenCalled()
    expect(menus()).toHaveLength(0)
  })

  it('does not reload for the locale already in use', async () => {
    const trigger = await render()
    await act(async () => trigger.click())

    const en = document.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')!
    await act(async () => en.click())

    expect(setLocale).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
