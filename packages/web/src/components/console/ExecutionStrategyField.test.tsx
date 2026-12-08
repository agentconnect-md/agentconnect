// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionStrategyField } from './ExecutionStrategyField'
import type { StrategyOption } from '@/lib/execution-strategy'

let root: Root | undefined
let container: HTMLDivElement | undefined
let picked: string[] = []

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const KVM = 'microsandbox needs a usable /dev/kvm'
const OPTIONS: StrategyOption[] = [
  { value: 'host', available: true },
  { value: 'srt', available: true },
  { value: 'microsandbox', available: false, reason: KVM },
  { value: 'docker', available: false, refusal: 'notOffered' },
  { value: 'firecracker', available: true }
]

function Harness({ options, disabledReason }: { options: StrategyOption[]; disabledReason?: string }) {
  const [value, setValue] = useState(options[0]!.value)
  return (
    <ExecutionStrategyField
      options={options}
      value={value}
      disabledReason={disabledReason}
      onChange={(next) => {
        picked.push(next)
        setValue(next)
      }}
    />
  )
}

async function mount(options: StrategyOption[] = OPTIONS, disabledReason?: string) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(<Harness options={options} disabledReason={disabledReason} />))
  return container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!
}

async function open(trigger: HTMLButtonElement) {
  await act(async () => trigger.click())
  return [...container!.querySelectorAll<HTMLButtonElement>('[role="option"]')]
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  picked = []
})

describe('ExecutionStrategyField', () => {
  it('names every strategy plainly, and an unknown one by its slug', async () => {
    const trigger = await mount()
    expect(trigger.getAttribute('aria-label')).toBe('Execution strategy')
    expect(trigger.textContent).toContain('Host')
    const rows = await open(trigger)
    expect(rows.map((row) => row.textContent)).toEqual([
      'Host',
      'Sandbox',
      'VMunavailable',
      'Dockerunavailable',
      'firecracker'
    ])
  })

  it('puts each strategy’s technology, boundary and intended use in its tooltip', async () => {
    const rows = await open(await mount())
    expect(rows.map((row) => row.getAttribute('title'))).toEqual([
      'No isolation boundary: sessions run directly on the machine. For trusted tasks that need full host access.',
      'SRT: process isolation with bubblewrap on Linux. For trusted internal development and automation.',
      `microsandbox: one microVM per session (requires KVM). For general-purpose tasks and less-trusted code.\n${KVM}`,
      'Docker: container isolation.\nNot available where this agent runs.',
      null
    ])
  })

  it('shows an unavailable strategy disabled, with its probe’s reason', async () => {
    const rows = await open(await mount())
    expect(rows[2]?.disabled).toBe(true)
    expect(rows[2]?.getAttribute('title')).toContain(KVM)
    expect(rows[3]?.getAttribute('title')).toContain('Not available where this agent runs.')
    await act(async () => rows[2]!.click())
    await act(async () => rows[1]!.click())
    expect(picked).toEqual(['srt'])
  })

  it('keeps the current value but refuses to open while another change must be saved first', async () => {
    const trigger = await mount(OPTIONS, 'Save the computer change before changing the execution strategy.')
    expect(trigger.disabled).toBe(true)
    expect(trigger.textContent).toContain('Host')
    expect(container!.querySelector('.fld')?.getAttribute('title')).toBe(
      'Save the computer change before changing the execution strategy.'
    )
  })
})
