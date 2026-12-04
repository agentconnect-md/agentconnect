// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactShareDto, CreatedArtifactShareDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), revoke: vi.fn(), reset: vi.fn() }))
const who = vi.hoisted(() => ({ userId: 'user-2' }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  listArtifactShares: api.list,
  createArtifactShare: api.create,
  updateArtifactShare: api.update,
  revokeArtifactShare: api.revoke,
  resetArtifactShare: api.reset
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1', name: 'Example Org', slug: 'example' } })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { userId: who.userId } }) }))

import { ApiError } from '@/lib/api'
import { ArtifactShareDialog } from './ArtifactShareDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const person = (userId: string | null, displayName: string | null = null) => ({
  userId,
  displayName,
  email: null,
  platform: null
})
const share = (id: string, over: Partial<ArtifactShareDto> = {}): ArtifactShareDto => ({
  id,
  artifactId: ID,
  kind: 'revision',
  revision: 2,
  audience: 'org',
  live: true,
  legacy: false,
  displayTail: `…${id.slice(-6)}`,
  enabledBy: person('user-9', 'Robin'),
  createdBy: person('user-9', 'Robin'),
  createdAt: '2026-11-20T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  revokedAt: null,
  token: `tok-${id}`,
  linkPath: `/share/tok-${id}`,
  link: `https://console.example.test/share/tok-${id}`,
  ...over
})
const latest = (over: Partial<ArtifactShareDto> = {}) =>
  share('share-latest', { kind: 'latest', revision: null, ...over })
const created = (link: ArtifactShareDto, turnedOn = true): CreatedArtifactShareDto => ({ ...link, turnedOn })

let container: HTMLDivElement
let root: Root
const onClose = vi.fn()

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

/** `owner` stands for the CP granting the owner's rights, as it does an organization owner who can view. */
async function open({ owner = false, revision = 3, newest = true } = {}) {
  const permissions = { rename: owner, changeAudience: owner, sharePublic: owner, revokeShares: owner }
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ArtifactShareDialog
          artifact={{ id: ID, title: 'Release notes', permissions }}
          revision={revision}
          newest={newest}
          onClose={onClose}
        />
      </SWRConfig>
    )
  })
  await settle()
}

const dialog = () => document.querySelector<HTMLElement>('[data-artifact-share-dialog]')!
const button = (text: string, scope: ParentNode = dialog()) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
const choice = (audience: string) => dialog().querySelector<HTMLButtonElement>(`[data-share-audience="${audience}"]`)!
const segment = (audience: string) =>
  dialog().querySelector<HTMLButtonElement>(`[data-share-link-audience="${audience}"]`)!
const live = () => dialog().querySelector<HTMLElement>('[data-artifact-share-live]')
const address = () => dialog().querySelector<HTMLInputElement>('[data-artifact-share-link] input')?.value
const row = (id: string) => dialog().querySelector<HTMLElement>(`[data-artifact-share="${id}"]`)!
const confirmBox = (scope: ParentNode = dialog()) => scope.querySelector<HTMLElement>('[data-artifact-share-confirm]')!
async function click(target: HTMLElement | undefined) {
  expect(target).toBeDefined()
  await act(async () => target!.click())
  await settle()
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  who.userId = 'user-2'
  api.list.mockReset().mockResolvedValue([])
  api.create.mockReset()
  api.update.mockReset()
  api.revoke.mockReset()
  api.reset.mockReset()
  onClose.mockReset()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) }
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('which link the dialog gives', () => {
  it('gives the artifact’s latest link on the newest revision, asking for no revision', async () => {
    api.create.mockResolvedValue(created(latest({ enabledBy: person('user-2') })))
    await open()
    expect(dialog().dataset.shareTarget).toBe('latest')
    expect(dialog().textContent).toContain('Latest revision link')
    expect(dialog().textContent).toContain('Always opens the newest revision (currently r3).')
    await click(button('Share'))
    expect(api.create).toHaveBeenCalledWith(ID, { audience: 'org' })
    expect(address()).toBe('https://console.example.test/share/tok-share-latest')
  })

  it('gives the shown revision’s link when an older revision is shown, with no latest option', async () => {
    api.create.mockResolvedValue(created(share('share-r2', { enabledBy: person('user-2') })))
    await open({ revision: 2, newest: false })
    expect(dialog().dataset.shareTarget).toBe('revision')
    expect(dialog().textContent).toContain('Link to revision 2')
    expect(dialog().querySelector('[data-artifact-share-switch]')).toBeNull()
    await click(button('Share'))
    expect(api.create).toHaveBeenCalledWith(ID, { revision: 2, audience: 'org' })
  })

  it('offers the newest revision’s own link instead, for a fixed version, and back', async () => {
    api.list.mockResolvedValue([latest()])
    api.create.mockResolvedValue(created(share('share-r3', { revision: 3 })))
    await open()
    expect(address()).toBe('https://console.example.test/share/tok-share-latest')
    await click(button('Link to revision 3 instead'))
    expect(dialog().dataset.shareTarget).toBe('revision')
    // The latest link now sits among the other links.
    expect(row('share-latest').textContent).toContain('Latest revision · Everyone in Example Org')
    await click(button('Share'))
    expect(api.create).toHaveBeenCalledWith(ID, { revision: 3, audience: 'org' })
    await click(button('Use the latest revision link instead'))
    expect(dialog().dataset.shareTarget).toBe('latest')
  })
})

describe('a live link', () => {
  it('can be copied at any time, by a member who cannot switch its audience', async () => {
    api.list.mockResolvedValue([latest()])
    await open()
    expect(live()).not.toBeNull()
    await click(button('Copy', live()!))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://console.example.test/share/tok-share-latest')
    expect(button('Copied', live()!)).toBeDefined()
    expect(segment('org').getAttribute('aria-checked')).toBe('true')
    expect(segment('public').disabled).toBe(true)
    expect(dialog().querySelector('[data-artifact-share-locked]')!.textContent).toBe(
      'Only the artifact’s owner or an organization owner can change who can open it.'
    )
    // Someone else turned it on: no reset, no turning it off.
    expect(button('Reset link', live()!)).toBeUndefined()
    expect(button('Turn off', live()!)).toBeUndefined()
    expect(live()!.textContent).toContain('Turned on by Robin')
  })

  it('lets the member who turned it on turn it off', async () => {
    api.list.mockResolvedValue([latest({ enabledBy: person('user-2') })])
    await open()
    expect(button('Turn off', live()!)).toBeDefined()
    expect(button('Reset link', live()!)).toBeUndefined()
  })

  it('warns before a latest link goes public that every later revision shows on it', async () => {
    api.list.mockResolvedValue([latest()])
    api.update.mockImplementation(async (_id: string, shareId: string, audience: 'public' | 'org') =>
      latest({ id: shareId, audience })
    )
    await open({ owner: true })
    await click(segment('public'))
    expect(api.update).not.toHaveBeenCalled()
    const confirm = confirmBox(live()!)
    expect(confirm.dataset.artifactShareConfirm).toBe('public')
    expect(confirm.textContent).toContain('Copies already downloaded can’t be recalled')
    expect(confirm.querySelector('[data-artifact-share-latest-notice]')!.textContent).toContain(
      'future revisions as soon as they’re published'
    )
    await click(button('Make public', confirm))
    expect(api.update).toHaveBeenCalledWith(ID, 'share-latest', 'public')
    expect(segment('public').getAttribute('aria-checked')).toBe('true')
    // Narrowing needs no confirmation.
    await click(segment('org'))
    expect(api.update).toHaveBeenLastCalledWith(ID, 'share-latest', 'org')
  })

  it('warns before a revision link goes public without the latest-link notice', async () => {
    api.list.mockResolvedValue([share('share-r2')])
    await open({ owner: true, revision: 2, newest: false })
    await click(segment('public'))
    expect(confirmBox(live()!).textContent).toContain('open and download this revision')
    expect(confirmBox(live()!).querySelector('[data-artifact-share-latest-notice]')).toBeNull()
  })

  it('resets after a confirmation that the old address stops working, and shows the new one', async () => {
    api.list.mockResolvedValue([latest()])
    api.reset.mockResolvedValue(latest({ token: 'fresh', linkPath: '/share/fresh', link: null }))
    await open({ owner: true })
    await click(button('Reset link', live()!))
    expect(api.reset).not.toHaveBeenCalled()
    expect(confirmBox(live()!).textContent).toContain('The old address will stop working immediately')
    await click(button('Reset link', confirmBox(live()!)))
    expect(api.reset).toHaveBeenCalledWith(ID, 'share-latest')
    expect(address()).toBe(`${window.location.origin}/share/fresh`)
  })

  it('turns off, then offers sharing again at the same address', async () => {
    api.list.mockResolvedValue([latest()])
    api.revoke.mockResolvedValue(undefined)
    api.create.mockResolvedValue(created(latest()))
    await open({ owner: true })
    await click(button('Turn off', live()!))
    expect(confirmBox(live()!).textContent).toContain('Sharing it again brings back the same address')
    await click(button('Turn off', confirmBox(live()!)))
    expect(api.revoke).toHaveBeenCalledWith(ID, 'share-latest')
    expect(live()).toBeNull()
    expect(dialog().querySelector('[data-artifact-share-same-address]')).not.toBeNull()
    await click(button('Share'))
    expect(address()).toBe('https://console.example.test/share/tok-share-latest')
  })

  it('says so when sharing found the link already on, with the audience it kept', async () => {
    api.create.mockResolvedValue(created(latest({ audience: 'public' }), false))
    await open({ owner: true })
    await click(button('Share'))
    expect(live()!.textContent).toContain('This link was already on for Anyone with the link.')
    expect(segment('public').getAttribute('aria-checked')).toBe('true')
  })
})

describe('an off or new link', () => {
  it('shows a member why only the owner can share it with anyone', async () => {
    await open()
    expect(choice('org').getAttribute('aria-checked')).toBe('true')
    expect(choice('public').disabled).toBe(true)
    expect(choice('public').textContent).toContain(
      'Only the artifact’s owner or an organization owner can share it with anyone.'
    )
    expect(dialog().querySelector('[data-artifact-share-same-address]')).toBeNull()
  })

  it('shows the notices before turning a latest link on as public', async () => {
    api.create.mockResolvedValue(created(latest({ audience: 'public' })))
    await open({ owner: true })
    expect(dialog().querySelector('[data-artifact-share-recall]')).toBeNull()
    await click(choice('public'))
    const notice = dialog().querySelector('[data-artifact-share-recall]')!
    expect(notice.textContent).toContain('Copies already downloaded can’t be recalled')
    expect(notice.querySelector('[data-artifact-share-latest-notice]')).not.toBeNull()
    await click(button('Share publicly'))
    expect(api.create).toHaveBeenCalledWith(ID, { audience: 'public' })
  })

  it('stops offering public once the server refuses it', async () => {
    api.create.mockRejectedValue(new ApiError('nope', 403, 'ARTIFACT_SHARE_FORBIDDEN'))
    await open({ owner: true })
    await click(choice('public'))
    await click(button('Share publicly'))
    expect(choice('public').disabled).toBe(true)
    expect(choice('org').getAttribute('aria-checked')).toBe('true')
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe(
      'Only the artifact’s owner or an organization owner can do this.'
    )
  })

  it('says a revision that is no longer kept cannot be shared', async () => {
    api.create.mockRejectedValue(new ApiError('gone', 404, 'ARTIFACT_REVISION_NOT_FOUND'))
    await open({ revision: 1, newest: false })
    await click(button('Share'))
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('This link or revision is no longer available.')
  })
})

describe('the other links', () => {
  it('lists other live links with kind, audience and Copy, and hides off ones', async () => {
    api.list.mockResolvedValue([
      latest(),
      share('share-r2', { audience: 'public' }),
      share('share-r1', { revision: 1, live: false })
    ])
    await open()
    const other = row('share-r2')
    expect(other.textContent).toContain('Revision 2 · Anyone with the link')
    expect(other.textContent).toContain('…are-r2')
    expect(other.textContent).toContain('Turned on by Robin · Nov 20, 2026')
    await click(button('Copy', other))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://console.example.test/share/tok-share-r2')
    expect(button('Turn off', other)).toBeUndefined()
    expect(button('Reset link', other)).toBeUndefined()
    expect(dialog().querySelector('[data-artifact-share="share-r1"]')).toBeNull()
  })

  it('gives the owner reset and turn off on other links', async () => {
    api.list.mockResolvedValue([latest(), share('share-r2')])
    api.revoke.mockResolvedValue(undefined)
    await open({ owner: true })
    const other = row('share-r2')
    expect(button('Reset link', other)).toBeDefined()
    await click(button('Turn off', other))
    await click(button('Turn off', confirmBox(other)))
    expect(api.revoke).toHaveBeenCalledWith(ID, 'share-r2')
    expect(dialog().querySelector('[data-artifact-share="share-r2"]')).toBeNull()
  })

  it('lists older links apart, with no address to copy and turning off as the only action', async () => {
    const old = share('share-old', {
      legacy: true,
      audience: 'public',
      token: null,
      linkPath: null,
      link: null,
      createdBy: person('user-9', 'Robin')
    })
    api.list.mockResolvedValue([old])
    api.revoke.mockResolvedValue(undefined)
    await open({ owner: true })
    expect(dialog().textContent).toContain('Older links')
    expect(dialog().textContent).toContain('their addresses can’t be copied')
    const legacy = row('share-old')
    expect(legacy.hasAttribute('data-artifact-share-legacy')).toBe(true)
    expect(legacy.textContent).toContain('Revision 2 · Anyone with the link')
    expect(legacy.textContent).toContain('Created by Robin · Nov 20, 2026')
    expect(button('Copy', legacy)).toBeUndefined()
    expect(button('Reset link', legacy)).toBeUndefined()
    // A legacy link is never the dialog's own link, even on its revision.
    expect(live()).toBeNull()
    await click(button('Turn off', legacy))
    expect(confirmBox(legacy).textContent).toContain('it can’t be turned on again')
    await click(button('Turn off', confirmBox(legacy)))
    expect(api.revoke).toHaveBeenCalledWith(ID, 'share-old')
    expect(dialog().textContent).not.toContain('Older links')
  })
})
