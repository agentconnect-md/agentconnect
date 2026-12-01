// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'
import type { ArtifactForkReason } from '@/lib/artifact-edit'

const api = vi.hoisted(() => ({ fork: vi.fn() }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  createArtifactFork: api.fork
}))

import { ApiError } from '@/lib/api'
import { ArtifactForkDialog } from './ArtifactEdit'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const ATLAS = '7d0c6c1e-3f0a-4b8e-9f51-0a1b2c3d4e5f'
const HERMES = '8e1d7d2f-4a1b-4c9f-8a62-1b2c3d4e5f60'
const agents = [
  { id: HERMES, name: 'hermes', displayName: 'Hermes' },
  { id: ATLAS, name: 'atlas', displayName: 'Atlas' }
] as unknown as Agent[]
const forked = { id: 'fork-1', latestRevision: 1, agentId: ATLAS, linkPath: '/example/artifacts/fork-1?revision=1' }

let container: HTMLDivElement
let root: Root
const onForked = vi.fn()
const onClose = vi.fn()

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function open(reason: ArtifactForkReason, agentId: string | null) {
  await act(async () => {
    root.render(
      <ArtifactForkDialog
        artifact={{ id: ID, title: 'Release notes' }}
        revision={2}
        reason={reason}
        agentId={agentId}
        agents={agents}
        onForked={onForked}
        onClose={onClose}
      />
    )
  })
}

const dialog = () => document.body.querySelector('[data-artifact-dialog="fork"]')!
const confirmButton = () => [...dialog().querySelectorAll<HTMLButtonElement>('.modalfoot button')].at(-1)!
const alertText = () => dialog().querySelector('[role="alert"]')?.textContent ?? null
async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}

beforeEach(() => {
  api.fork.mockReset()
  onForked.mockReset()
  onClose.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('ArtifactForkDialog', () => {
  it('retries a failed copy with the same idempotency key, then opens the fork', async () => {
    api.fork
      .mockRejectedValueOnce(new ApiError('copy failed', 503, 'ARTIFACT_FORK_COPY_FAILED'))
      .mockResolvedValueOnce(forked)
    await open('older', ATLAS)
    expect(confirmButton().textContent).toBe('Fork')
    await click(confirmButton())
    expect(alertText()).toBe('Copying the artifact’s files failed. Try again.')
    expect(confirmButton().textContent).toBe('Try again')
    await click(confirmButton())
    const [first, second] = api.fork.mock.calls.map((call) => call[1] as { idempotencyKey: string })
    expect(api.fork.mock.calls[0]).toEqual([ID, { revision: 2, idempotencyKey: first!.idempotencyKey }])
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey)
    expect(onForked).toHaveBeenCalledWith(forked)
  })

  it('mints a new key only after the CP says the key made another fork', async () => {
    api.fork
      .mockRejectedValueOnce(new ApiError('conflict', 409, 'ARTIFACT_IDEMPOTENCY_CONFLICT'))
      .mockResolvedValueOnce(forked)
    await open('older', ATLAS)
    await click(confirmButton())
    await click(confirmButton())
    const keys = api.fork.mock.calls.map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey)
    expect(keys[1]).not.toBe(keys[0])
  })

  it('asks for an agent the person can use, sorted by name, before forking', async () => {
    api.fork.mockResolvedValue(forked)
    await open('agent-unavailable', null)
    expect(dialog().textContent).toContain('You can’t use the agent that made this artifact')
    const names = [...dialog().querySelectorAll('[data-fork-agent]')].map((el) => el.textContent)
    expect(names).toEqual(['Atlas', 'Hermes'])
    expect(confirmButton().disabled).toBe(true)
    await click(dialog().querySelector(`[data-fork-agent="${HERMES}"]`))
    await click(confirmButton())
    expect(api.fork).toHaveBeenCalledWith(ID, { revision: 2, agentId: HERMES, idempotencyKey: expect.any(String) })
  })

  it('turns to the picker when the CP answers that an agent is now required', async () => {
    const body = { code: 'ARTIFACT_FORK_AGENT_REQUIRED', details: { reason: 'agent-deleted' } }
    api.fork.mockRejectedValueOnce(new ApiError('required', 409, 'ARTIFACT_FORK_AGENT_REQUIRED', body))
    await open('older', ATLAS)
    expect(dialog().querySelector('[role="radiogroup"]')).toBeNull()
    await click(confirmButton())
    expect(alertText()).toContain('Pick an agent to work on the fork')
    expect(dialog().querySelector('[role="radiogroup"]')).toBeTruthy()
    expect(confirmButton().disabled).toBe(true)
  })

  it('offers no retry when the organization is out of artifact storage or the source is gone', async () => {
    api.fork.mockRejectedValueOnce(new ApiError('limit', 409, 'ARTIFACT_ORG_LIMIT'))
    await open('no-change', ATLAS)
    await click(confirmButton())
    expect(alertText()).toContain('used all of its artifact storage')
    expect(confirmButton().disabled).toBe(true)

    act(() => root.unmount())
    root = createRoot(container)
    api.fork.mockRejectedValueOnce(new ApiError('gone', 404, 'ARTIFACT_FORK_SOURCE_GONE'))
    await open('older', ATLAS)
    await click(confirmButton())
    expect(alertText()).toBe('The artifact or this revision was deleted before the fork was ready.')
    expect(confirmButton().disabled).toBe(true)
    expect(onForked).not.toHaveBeenCalled()
  })
})
