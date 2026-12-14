// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Segmented } from './Segmented'
import { Tabs, TabList, TabTrigger, TabPanel } from './Tabs'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function Example({ onSelect }: { onSelect: (value: string) => void }) {
  const [value, setValue] = useState('a')
  return (
    <>
      <Segmented
        ariaLabel="Filter"
        value={value}
        onChange={(next) => {
          onSelect(next)
          setValue(next)
        }}
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B', disabled: true },
          { value: 'c', label: 'C' }
        ]}
      />
      <Tabs defaultValue="one">
        <TabList aria-label="Pages">
          <TabTrigger value="one">One</TabTrigger>
          <TabTrigger value="two">Two</TabTrigger>
        </TabList>
        <TabPanel value="one">First</TabPanel>
        <TabPanel value="two">Second</TabPanel>
      </Tabs>
    </>
  )
}

it('skips disabled options, wraps and automatically activates the focused tab and panel', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const arrow = async (target: HTMLElement, quick = false) => {
    await act(async () => {
      target.focus()
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      if (quick) document.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }))
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (!quick) document.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }))
    })
  }
  try {
    const select = vi.fn()
    await act(async () => root.render(<Example onSelect={select} />))
    const radios = host.querySelectorAll<HTMLElement>('[role=radio]')
    await arrow(radios[0]!)
    expect(document.activeElement).toBe(radios[2]!)
    expect(radios[2]!.getAttribute('aria-checked')).toBe('true')
    await arrow(radios[2]!, true)
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(select.mock.calls).toEqual([['c'], ['a']])
    const tabs = host.querySelectorAll<HTMLElement>('[role=tab]')
    await arrow(tabs[0]!)
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    const panel = document.getElementById(tabs[1]!.getAttribute('aria-controls')!)!
    expect(panel.textContent).toBe('Second')
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[1]!.id)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

it('keeps a shared panel mounted and all tab references valid when switching by click', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  function Pages() {
    const [value, setValue] = useState('one')
    return (
      <Tabs value={value} onValueChange={setValue}>
        <TabList aria-label="Pages">
          <TabTrigger value="one">One</TabTrigger>
          <TabTrigger value="two">Two</TabTrigger>
        </TabList>
        <TabPanel values={['one', 'two']} value={value}>
          <input aria-label="Draft" />
        </TabPanel>
      </Tabs>
    )
  }
  try {
    await act(async () => root.render(<Pages />))
    const draft = host.querySelector('input')!
    draft.value = 'unsaved'
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role=tab]')
    for (const index of [1, 0]) {
      await act(async () => tabs[index]!.click())
      expect(host.querySelector('input')).toBe(draft)
      expect(draft.value).toBe('unsaved')
      tabs.forEach((tab, i) => {
        const panel = document.getElementById(tab.getAttribute('aria-controls')!)!
        expect(panel.hidden).toBe(i !== index)
        expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
      })
    }
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
