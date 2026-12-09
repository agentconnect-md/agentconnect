// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactPermissions } from '@/lib/artifact'

const api = vi.hoisted(() => ({ restore: vi.fn() }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  restoreArtifactRevision: api.restore
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-1' } }) }))

import { ApiError } from '@/lib/api'
import { RestoreRevision } from './ArtifactRestore'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const permissions = (restore: boolean | undefined) =>
  ({ rename: true, ...(restore === undefined ? {} : { restore }) }) as unknown as ArtifactPermissions

let container: HTMLDivElement
let root: Root
const onRestored = vi.fn()

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function render(opts: { restore?: boolean; revision?: number; latest?: number } = {}) {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <RestoreRevision
          artifact={{
            id: ID,
            latestRevision: opts.latest ?? 3,
            permissions: permissions('restore' in opts ? opts.restore : true)
          }}
          revision={opts.revision ?? 1}
          onRestored={onRestored}
        />
      </SWRConfig>
    )
  })
}

const button = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}

beforeEach(() => {
  api.restore.mockReset()
  onRestored.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('Restore this revision (artifacts.md D46)', () => {
  it('is offered on an older revision to those who may restore, and nowhere else', async () => {
    await render()
    expect(button('Restore this revision')).toBeDefined()
    for (const opts of [{ restore: false }, { restore: undefined }, { revision: 3 }]) {
      await render(opts)
      expect(container.querySelector('[data-artifact-restore]'), JSON.stringify(opts)).toBeNull()
    }
  })

  it('confirms first, restores on the latest seen, and shows the new latest', async () => {
    api.restore.mockResolvedValue({ id: ID, latestRevision: 4, restoredRevision: 4 })
    await render()
    await click(button('Restore this revision'))
    expect(api.restore).not.toHaveBeenCalled()
    const confirm = container.querySelector('[data-artifact-restore-confirm]')!
    expect(confirm.textContent).toContain('Restore revision 1?')
    expect(confirm.textContent).toContain('after r3')
    await click(button('Restore'))
    expect(api.restore).toHaveBeenCalledWith(ID, 1, {
      baseRevision: 3,
      idempotencyKey: expect.stringMatching(/^restore-/)
    })
    expect(onRestored).toHaveBeenCalledWith(4)
    expect(container.querySelector('[data-artifact-restore-confirm]')).toBeNull()
  })

  it('asks for a new confirmation after a stale restore, with a new key and the new base', async () => {
    api.restore.mockRejectedValueOnce(
      new ApiError('stale', 409, 'ARTIFACT_STALE_BASE', { details: { latest: { revision: 5 } } })
    )
    await render()
    await click(button('Restore this revision'))
    await click(button('Restore'))
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      'Revision 5 was published in the meantime. Look at it before restoring.'
    )
    expect(container.querySelector('[data-artifact-restore-confirm]')).toBeNull()
    await render({ latest: 5 })
    await click(button('Restore this revision'))
    api.restore.mockResolvedValueOnce({ id: ID, latestRevision: 6, restoredRevision: 6 })
    await click(button('Restore'))
    const [first, second] = api.restore.mock.calls.map((call) => call[2])
    expect(second.baseRevision).toBe(5)
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey)
    expect(onRestored).toHaveBeenCalledWith(6)
  })

  it('retries a failed copy with the same request even after the latest revision changes', async () => {
    api.restore.mockRejectedValue(new ApiError('copy', 503, 'ARTIFACT_RESTORE_COPY_FAILED'))
    await render()
    await click(button('Restore this revision'))
    await click(button('Restore'))
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Couldn’t restore this revision. Try again.')
    await render({ latest: 5 })
    await click(button('Restore'))
    expect(api.restore.mock.calls[1]).toEqual(api.restore.mock.calls[0])
    expect(onRestored).not.toHaveBeenCalled()
    await click(button('Cancel'))
    expect(container.querySelector('[data-artifact-restore-confirm]')).toBeNull()
  })
})
