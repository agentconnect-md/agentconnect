// @vitest-environment happy-dom
/** A paused hook is named with its reason and skipped count, and Resume hands the hook back to the caller. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HookDto } from '@/lib/api'
import { renderWithIntl } from '@/i18n/test-utils'
import PausedHooksNotice from './PausedHooksNotice'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function hook(partial: Partial<HookDto>): HookDto {
  return {
    id: 'hook-1',
    agentId: 'agent-1',
    kind: 'github',
    name: 'acme/api',
    repoFullName: 'acme/api',
    ...partial
  } as HookDto
}

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render(hooks: HookDto[], onResume: (hook: HookDto) => Promise<void>): Promise<HTMLDivElement> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(renderWithIntl(<PausedHooksNotice hooks={hooks} onResume={onResume} />))
  })
  return host
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
})

describe('PausedHooksNotice', () => {
  it('renders nothing while no hook is paused', async () => {
    const el = await render([hook({ paused: null }), hook({ id: 'hook-2' })], async () => {})
    expect(el.textContent).toBe('')
  })

  it('names the paused hook, its streak and what was skipped', async () => {
    const paused = { at: '2026-12-06T00:00:00.000Z', reason: 'session_start_failed', streak: 20, deliveries: 3 }
    const el = await render([hook({ paused }), hook({ id: 'hook-2', paused: null })], async () => {})
    expect(el.textContent).toContain('acme/api is paused')
    expect(el.textContent).toContain('20 runs in a row could not start a session')
    expect(el.textContent).toContain('3 deliveries have been skipped since.')
    expect(el.querySelectorAll('button')).toHaveLength(1)
  })

  it('resumes the hook it was clicked on and reports a failure', async () => {
    const paused = { at: '2026-12-06T00:00:00.000Z', reason: 'session_start_failed', streak: 20, deliveries: 0 }
    const onResume = vi.fn(async (_hook: HookDto) => {
      throw new Error('offline')
    })
    const el = await render([hook({ paused })], onResume)
    expect(el.textContent).not.toContain('skipped')
    await act(async () => {
      el.querySelector('button')!.click()
    })
    expect(onResume).toHaveBeenCalledWith(expect.objectContaining({ id: 'hook-1' }))
    expect(el.textContent).toContain('Could not resume. Try again.')
  })
})
