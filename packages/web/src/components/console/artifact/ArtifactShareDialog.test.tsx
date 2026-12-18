// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemberDto } from '@/lib/api'
import type {
  ArtifactDto,
  ArtifactFolderDto,
  ArtifactPermissions,
  ArtifactShareDto,
  ArtifactSharing
} from '@/lib/artifact'

const api = vi.hoisted(() => ({
  list: vi.fn(),
  revoke: vi.fn(),
  reset: vi.fn(),
  setAccess: vi.fn(),
  removeAccess: vi.fn(),
  setGeneral: vi.fn(),
  transfer: vi.fn(),
  getFolder: vi.fn(),
  setFolderAccess: vi.fn(),
  setFolderGeneral: vi.fn(),
  folderLinks: vi.fn()
}))
const who = vi.hoisted(() => ({ userId: 'u-ana' }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  listArtifactShares: api.list,
  revokeArtifactShare: api.revoke,
  resetArtifactShare: api.reset,
  setArtifactAccess: api.setAccess,
  removeArtifactAccess: api.removeAccess,
  setArtifactGeneralAccess: api.setGeneral,
  transferArtifactOwnership: api.transfer,
  getArtifactFolder: api.getFolder,
  setArtifactFolderAccess: api.setFolderAccess,
  setArtifactFolderGeneralAccess: api.setFolderGeneral,
  listArtifactFolderShares: api.folderLinks
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    activeOrg: { id: 'org-1', name: 'Example Org', slug: 'example' },
    orgPath: (path: string) => `/example${path}`
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { userId: who.userId } }) }))
const member = (userId: string, name: string): MemberDto => ({
  userId,
  email: `${name.toLowerCase()}@example.test`,
  name,
  picture: null,
  role: 'collaborator',
  isCurrentUser: false,
  joinedAt: '2026-01-01T00:00:00Z'
})
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    members: [member('u-ana', 'Ana'), member('u-ben', 'Ben'), member('u-cleo', 'Cleo')],
    serviceAccounts: []
  })
}))

import { ApiError } from '@/lib/api'
import { ArtifactShareDialog, FolderShareDialog, type SharedArtifact } from './ArtifactShareDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const SCOPE = '7f0c1e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const person = (userId: string | null, displayName: string | null = null) => ({
  userId,
  displayName,
  email: userId ? `${(displayName ?? userId).toLowerCase()}@example.test` : null,
  platform: null
})
const benEntry = {
  key: 'identity:user:u-ben',
  role: 'editor' as const,
  principal: { kind: 'identity' as const, identity: 'user:u-ben', person: person('u-ben', 'Ben') }
}
/** Ana's own entry, for an organization owner standing in for a missing owner. */
const anaEntry = {
  key: 'identity:user:u-ana',
  role: 'editor' as const,
  principal: { kind: 'identity' as const, identity: 'user:u-ana', person: person('u-ana', 'Ana') }
}
const chatEntry = {
  key: 'identity:slack:T01:U04ABCD',
  role: 'viewer' as const,
  principal: {
    kind: 'identity' as const,
    identity: 'slack:T01:U04ABCD',
    person: { userId: null, displayName: null, email: null, platform: 'slack' }
  }
}
const agentEntry = {
  key: 'agent-editors:agent-1',
  role: 'editor' as const,
  principal: { kind: 'agentEditors' as const, agentId: 'agent-1', agentName: 'Ops bot' }
}

// Only the owner shares (D42): an editor edits and moves, never changes who has access.
type As = 'owner' | 'editor' | 'viewer'
const permissionsAs = (as: As): ArtifactPermissions => {
  const owner = as === 'owner'
  return {
    rename: as !== 'viewer',
    changeAudience: owner,
    sharePublic: owner,
    revokeShares: owner,
    share: owner,
    transferOwnership: owner,
    setEditorsCanShare: false,
    delete: owner,
    moderateLinks: owner,
    move: as !== 'viewer'
  }
}
const sharingOf = (over: Partial<ArtifactSharing> = {}): ArtifactSharing => ({
  owner: person('u-ana', 'Ana'),
  generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
  editorsCanShare: false,
  conversation: null,
  entries: [benEntry, chatEntry],
  ...over
})
const artifactAs = (as: As, sharing: Partial<ArtifactSharing> = {}): SharedArtifact => ({
  id: ID,
  title: 'Release notes',
  role: as === 'owner' ? 'owner' : as === 'viewer' ? 'viewer' : 'editor',
  viewerIsOwner: as === 'owner',
  permissions: permissionsAs(as),
  sharing: sharingOf(sharing)
})
/** A route's answer: `getArtifact`'s body with the changed sharing. */
const answer = (base: SharedArtifact, sharing: Partial<ArtifactSharing>) =>
  ({ ...base, sharing: { ...base.sharing, ...sharing } }) as unknown as ArtifactDto
const link = (id: string, over: Partial<ArtifactShareDto> = {}): ArtifactShareDto => ({
  id,
  artifactId: ID,
  kind: 'revision',
  revision: 2,
  audience: 'org',
  live: true,
  legacy: false,
  displayTail: `…${id.slice(-6)}`,
  enabledBy: person('u-cleo', 'Cleo'),
  createdBy: person('u-cleo', 'Cleo'),
  createdAt: '2026-11-20T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  revokedAt: null,
  token: `tok-${id}`,
  linkPath: `/share/tok-${id}`,
  link: `https://console.example.test/share/tok-${id}`,
  ...over
})

let container: HTMLDivElement
let root: Root
const onClose = vi.fn()

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function open(artifact: SharedArtifact) {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ArtifactShareDialog artifact={artifact} onClose={onClose} />
      </SWRConfig>
    )
  })
  await settle()
}

const dialog = () => document.querySelector<HTMLElement>('[data-artifact-share-dialog]')!
const button = (text: string, scope: ParentNode = dialog()) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
const entry = (key: string) => dialog().querySelector<HTMLElement>(`[data-share-entry="${key}"]`)!
const menu = (name: string, scope: ParentNode = dialog()) =>
  scope.querySelector<HTMLButtonElement>(`[data-share-menu="${name}"]`)
const field = () => dialog().querySelector<HTMLInputElement>('input[role="combobox"]')
const options = () => [...dialog().querySelectorAll<HTMLElement>('[role="listbox"]:not([hidden]) [role="option"]')]
const copyLink = () => dialog().querySelector<HTMLButtonElement>('.modalfoot button')
/** The confirmation stacked over the Share dialog (D50). */
const confirmation = () =>
  document.querySelector('[data-artifact-share-confirm]')?.closest<HTMLElement>('[role="dialog"]') ?? null
/** A button of that confirmation. */
const confirmButton = (text: string) => button(text, confirmation()!)
async function click(target: HTMLElement | null | undefined) {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await settle()
}
/** Opens a dropdown and picks a choice or an action in it. */
async function pick(trigger: HTMLButtonElement | null, item: string) {
  await click(trigger)
  await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))))
  await click(document.querySelector<HTMLElement>(`[data-share-choice="${item}"], [data-share-action="${item}"]`))
}
async function type(text: string) {
  const input = field()!
  await act(async () => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  who.userId = 'u-ana'
  for (const fn of Object.values(api)) fn.mockReset()
  api.list.mockResolvedValue([])
  api.folderLinks.mockResolvedValue([])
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

describe('who sees which controls (artifacts.md §6.1)', () => {
  it('gives the owner every control', async () => {
    await open(artifactAs('owner', { generalAccess: { tier: 'organization', role: 'viewer', listed: true } }))
    expect(dialog().textContent).toContain('Share “Release notes”')
    expect(field()).not.toBeNull()
    expect(entry('owner').textContent).toContain('Ana (you)')
    expect(entry('owner').textContent).toContain('Owner')
    expect(menu('role', entry(benEntry.key))).not.toBeNull()
    expect(menu('tier')?.dataset.shareValue).toBe('organization')
    expect(menu('tier-role')).not.toBeNull()
    expect(button('Copy link')).toBeDefined()
  })

  it('shows neither the listed switch nor the editors-can-share switch, even to the owner (D42, D43)', async () => {
    // An older control plane's answer still carries the switches' values; the dialog shows neither.
    await open(
      artifactAs('owner', {
        generalAccess: { tier: 'organization', role: 'viewer', listed: false },
        editorsCanShare: true
      })
    )
    expect(menu('tier')?.dataset.shareValue).toBe('organization')
    expect(dialog().querySelector('[data-artifact-share-listed]')).toBeNull()
    expect(dialog().querySelector('[data-artifact-share-editors]')).toBeNull()
    expect(dialog().querySelector('[role="switch"]')).toBeNull()
    expect(dialog().textContent).not.toContain('Listed on the Artifacts page')
    expect(dialog().textContent).not.toContain('Editors can change permissions and share')
  })

  it.each([
    ['an editor, even where an older answer says editors can share', 'editor' as const],
    ['a viewer', 'viewer' as const]
  ])('shows %s who has access, read-only, with Copy link', async (_, as) => {
    who.userId = 'u-cleo'
    await open(artifactAs(as, { editorsCanShare: true }))
    expect(dialog().dataset.shareEditable).toBe('false')
    expect(dialog().querySelector('[data-artifact-share-readonly]')).not.toBeNull()
    expect(field()).toBeNull()
    expect(dialog().querySelector('[data-share-menu]')).toBeNull()
    expect(dialog().querySelector('[data-artifact-share-editors]')).toBeNull()
    expect(entry(benEntry.key).textContent).toContain('Editor')
    expect(entry(chatEntry.key).textContent).toContain('Takes effect once linked')
    expect(dialog().textContent).toContain('Restricted')
    expect(button('Copy link')?.disabled).toBe(false)
  })
})

describe('People with access (artifacts.md §6.4)', () => {
  it('adds a member with the role picked beside the field', async () => {
    const artifact = artifactAs('owner')
    api.setAccess.mockResolvedValue(answer(artifact, {}))
    await open(artifact)
    await pick(menu('add-role'), 'editor')
    await type('cle')
    expect(options().map((o) => o.dataset.shareOption)).toEqual(['identity:user:u-cleo'])
    await click(options()[0])
    expect(api.setAccess).toHaveBeenCalledWith(ID, {
      principal: { kind: 'identity', identity: 'user:u-cleo' },
      role: 'editor'
    })
  })

  it('offers only members not on the list, never the organization or the conversation as a group (D44)', async () => {
    const artifact = artifactAs('owner', { conversation: { provider: 'slack', scopeId: SCOPE } })
    await open(artifact)
    await type('')
    expect(options().map((o) => o.dataset.shareOption)).toEqual(['identity:user:u-cleo'])
    for (const text of ['Example Org', 'organization', 'conversation', 'Slack']) {
      await type(text)
      expect(options().map((o) => o.dataset.shareOption)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(organization|conversation:)/)])
      )
    }
    expect(dialog().querySelector('[data-share-option="organization"]')).toBeNull()
    expect(dialog().querySelector(`[data-share-option="conversation:slack:${SCOPE}"]`)).toBeNull()
    expect(api.setAccess).not.toHaveBeenCalled()
  })

  it('adds a chat user who has not linked yet, typed as platform:workspace:user', async () => {
    const artifact = artifactAs('owner', { entries: [] })
    api.setAccess.mockResolvedValue(answer(artifact, { entries: [chatEntry] }))
    await open(artifact)
    await type('slack:T01:U04ABCD')
    expect(options()[0]!.textContent).toContain('Add slack:T01:U04ABCD')
    expect(options()[0]!.textContent).toContain('Takes effect once linked')
    await click(options()[0])
    expect(api.setAccess).toHaveBeenCalledWith(ID, {
      principal: { kind: 'identity', identity: 'slack:T01:U04ABCD' },
      role: 'viewer'
    })
    expect(entry(chatEntry.key).textContent).toContain('Takes effect once linked')
  })

  it('changes an entry’s role, and removes someone else at once (D50)', async () => {
    const artifact = artifactAs('owner')
    api.setAccess.mockResolvedValue(answer(artifact, { entries: [{ ...benEntry, role: 'viewer' }, chatEntry] }))
    api.removeAccess.mockResolvedValue(answer(artifact, { entries: [chatEntry] }))
    await open(artifact)
    await pick(menu('role', entry(benEntry.key)), 'viewer')
    expect(api.setAccess).toHaveBeenCalledWith(ID, {
      principal: { kind: 'identity', identity: 'user:u-ben' },
      role: 'viewer'
    })
    expect(menu('role', entry(benEntry.key))?.dataset.shareValue).toBe('viewer')
    await pick(menu('role', entry(benEntry.key)), 'remove')
    expect(confirmation()).toBeNull()
    expect(api.removeAccess).toHaveBeenCalledWith(ID, benEntry.key)
    expect(dialog().querySelector(`[data-share-entry="${benEntry.key}"]`)).toBeNull()
  })

  it('asks before you remove yourself, in one sentence (D50)', async () => {
    // An organization owner standing in for a missing owner, with an entry of their own.
    const artifact = { ...artifactAs('owner', { owner: null, entries: [anaEntry, benEntry] }), viewerIsOwner: false }
    api.removeAccess.mockResolvedValue(undefined)
    await open(artifact)
    await pick(menu('role', entry(anaEntry.key)), 'remove')
    expect(api.removeAccess).not.toHaveBeenCalled()
    expect(confirmation()?.querySelector('[data-artifact-share-confirm="removeSelf"]')).not.toBeNull()
    expect(confirmation()?.textContent).toContain('Remove yourself?')
    expect(confirmation()?.textContent).toContain('You’ll lose access to this artifact.')
    expect(confirmButton('Remove')?.className).toContain('dsbtn-danger')
    // Escape closes the confirmation alone, and nothing is removed.
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    await settle()
    expect(confirmation()).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(api.removeAccess).not.toHaveBeenCalled()
    await pick(menu('role', entry(anaEntry.key)), 'remove')
    await click(confirmButton('Remove'))
    expect(api.removeAccess).toHaveBeenCalledWith(ID, anaEntry.key)
    // Without access the caller can no longer view it, so the dialog closes.
    expect(onClose).toHaveBeenCalled()
  })

  it('names an agent’s editors and lets them be re-roled or removed, never made owner', async () => {
    await open(artifactAs('owner', { entries: [agentEntry] }))
    expect(entry(agentEntry.key).textContent).toContain('Editors of Ops bot')
    await click(menu('role', entry(agentEntry.key)))
    expect(document.querySelector('[data-share-action="transfer"]')).toBeNull()
    expect(document.querySelector('[data-share-action="remove"]')).not.toBeNull()
  })

  it('offers Transfer ownership only on a member’s own entry, and only to the owner', async () => {
    const artifact = artifactAs('owner')
    api.transfer.mockResolvedValue({
      ...answer(artifact, { owner: person('u-ben', 'Ben') }),
      viewerIsOwner: false,
      role: 'editor',
      permissions: permissionsAs('editor')
    })
    await open(artifact)
    await click(menu('role', entry(chatEntry.key)))
    expect(document.querySelector('[data-share-action="transfer"]')).toBeNull()
    await pick(menu('role', entry(benEntry.key)), 'transfer')
    expect(api.transfer).not.toHaveBeenCalled()
    expect(confirmation()?.textContent).toContain('Make Ben the owner?')
    expect(confirmation()?.textContent).toContain('You’ll stay on as an editor.')
    expect(confirmButton('Transfer')?.className).toContain('dsbtn-primary')
    await click(confirmButton('Transfer'))
    expect(confirmation()).toBeNull()
    expect(api.transfer).toHaveBeenCalledWith(ID, 'u-ben')
    expect(entry('owner').textContent).toContain('Ben')
    expect(entry('owner').textContent).not.toContain('(you)')
  })

  it('words the transfer for an organization owner standing in for a missing owner', async () => {
    const artifact = { ...artifactAs('owner', { owner: null }), viewerIsOwner: false }
    await open(artifact)
    await pick(menu('role', entry(benEntry.key)), 'transfer')
    expect(confirmation()?.textContent).toContain('Make Ben the owner?')
    expect(confirmation()?.textContent).toContain('They’ll decide who has access.')
    expect(confirmation()?.textContent).not.toContain('editor')
  })

  it('closes when the caller can no longer view the artifact after a change', async () => {
    const artifact = artifactAs('owner')
    api.setGeneral.mockResolvedValue(undefined)
    await open(artifact)
    await pick(menu('tier'), 'organization')
    expect(api.setGeneral).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('shows why a principal was refused', async () => {
    api.setAccess.mockRejectedValue(
      new ApiError('refused', 400, 'ARTIFACT_ACCESS_PRINCIPAL_INVALID', { details: { reason: 'not-a-member' } })
    )
    await open(artifactAs('owner'))
    await type('cleo')
    await click(options()[0])
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('Only members of Example Org can be added.')
  })
})

describe('general access (artifacts.md §6.2)', () => {
  it.each([
    ['slack', 'marketing', '#marketing'],
    ['slack', 'engineering', '#engineering'],
    ['discord', 'design', '#design'],
    ['telegram', 'Research group', 'Research group'],
    ['feishu', 'Launch', 'Launch']
  ])(
    'names the actual effective %s conversation in the single value, option and public confirmation',
    async (provider, displayName, label) => {
      const artifact = artifactAs('owner', {
        conversation: { provider, scopeId: SCOPE, displayName },
        generalAccess: { tier: 'conversation', role: 'viewer', listed: false, inherited: true }
      })
      await open(artifact)
      expect(menu('tier')?.textContent).toContain(`Anyone in ${label}`)
      expect(dialog().querySelectorAll('[data-share-menu="tier"]')).toHaveLength(1)
      await click(menu('tier'))
      expect(document.querySelector('[data-share-choice="conversation"]')?.textContent).toContain(`Anyone in ${label}`)
      await click(document.querySelector('[data-share-choice="link"]'))
      expect(confirmation()?.textContent).toContain(`Access will extend beyond ${label}, without sign-in.`)
    }
  )

  it('keeps the provider fallback when the viewer has no authorized channel name', async () => {
    await open(
      artifactAs('viewer', {
        conversation: { provider: 'slack', scopeId: SCOPE, displayName: null },
        generalAccess: { tier: 'conversation', role: 'viewer', listed: false, inherited: true }
      })
    )
    expect(dialog().textContent).toContain('Anyone in the Slack conversation')
    expect(menu('tier')).toBeNull()
    expect(dialog().textContent).not.toContain('#')
  })

  it('offers Anyone in the conversation only on an artifact created in one', async () => {
    await open(artifactAs('owner'))
    await click(menu('tier'))
    expect(
      [...document.querySelectorAll('[data-share-choice]')].map((b) => b.getAttribute('data-share-choice'))
    ).toEqual(['restricted', 'organization', 'link'])
  })

  it('widens at once with the role, the organization always listed (D43)', async () => {
    const artifact = artifactAs('owner', { conversation: { provider: 'slack', scopeId: SCOPE } })
    const organization = { tier: 'organization' as const, role: 'viewer' as const, listed: true }
    api.setGeneral.mockResolvedValueOnce(answer(artifact, { generalAccess: organization }))
    await open(artifact)
    await pick(menu('tier'), 'organization')
    expect(api.setGeneral).toHaveBeenLastCalledWith(ID, organization)
    expect(dialog().textContent).toContain('Any member of Example Org can open it.')
    expect(dialog().querySelector('[data-artifact-share-listed]')).toBeNull()
    api.setGeneral.mockResolvedValueOnce(answer(artifact, { generalAccess: { ...organization, role: 'editor' } }))
    await pick(menu('tier-role'), 'editor')
    expect(api.setGeneral).toHaveBeenLastCalledWith(ID, { ...organization, role: 'editor' })
    const conversation = { tier: 'conversation' as const, role: 'editor' as const, listed: false }
    api.setGeneral.mockResolvedValueOnce(answer(artifact, { generalAccess: conversation }))
    await pick(menu('tier'), 'conversation')
    expect(api.setGeneral).toHaveBeenLastCalledWith(ID, conversation)
  })

  it.each([
    ['the organization to the conversation', 'organization' as const, 'conversation' as const],
    ['the organization to Restricted', 'organization' as const, 'restricted' as const],
    ['Anyone with the link to Restricted', 'link' as const, 'restricted' as const]
  ])('narrows from %s at once, with no confirmation (D50)', async (_, from, to) => {
    const artifact = artifactAs('owner', {
      conversation: { provider: 'slack', scopeId: SCOPE },
      generalAccess: { tier: from, role: 'viewer', listed: from === 'organization' }
    })
    api.list.mockResolvedValue(
      from === 'link' ? [link('latest', { kind: 'latest', revision: null, audience: 'public' })] : []
    )
    const next = { tier: to, role: 'viewer' as const, listed: false }
    api.setGeneral.mockResolvedValue(answer(artifact, { generalAccess: next }))
    await open(artifact)
    await pick(menu('tier'), to)
    expect(confirmation()).toBeNull()
    expect(api.setGeneral).toHaveBeenCalledWith(ID, next)
    expect(menu('tier')?.dataset.shareValue).toBe(to)
  })

  it('asks once before Anyone with the link, then copies the public share page', async () => {
    const artifact = artifactAs('owner')
    const publicLatest = link('latest', { kind: 'latest', revision: null, audience: 'public' })
    api.setGeneral.mockResolvedValue(
      answer(artifact, { generalAccess: { tier: 'link', role: 'viewer', listed: false } })
    )
    await open(artifact)
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(`${window.location.origin}/example/artifacts/${ID}`)
    expect(copyLink()?.textContent).toBe('Copied')
    await pick(menu('tier'), 'link')
    expect(api.setGeneral).not.toHaveBeenCalled()
    expect(confirmation()?.querySelector('[data-artifact-share-confirm="public"]')?.textContent).toBe(
      'They won’t need to sign in.'
    )
    expect(confirmation()?.textContent).toContain('Share with anyone who has the link?')
    expect(confirmButton('Share')?.className).toContain('dsbtn-primary')
    // Cancel changes nothing and hands focus back to the menu it came from.
    await click(confirmButton('Cancel'))
    expect(confirmation()).toBeNull()
    expect(api.setGeneral).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(menu('tier'))
    await pick(menu('tier'), 'link')
    api.list.mockResolvedValue([publicLatest])
    await click(confirmButton('Share'))
    expect(api.setGeneral).toHaveBeenCalledWith(ID, { tier: 'link', role: 'viewer', listed: false })
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(publicLatest.link)
    // The public latest link is general access, never a row of its own.
    expect(dialog().querySelector(`[data-artifact-share="${publicLatest.id}"]`)).toBeNull()
  })
})

describe('no link fixed to one revision (artifacts.md D45)', () => {
  it('lists no revision link, offers none, and copies only the console or public address', async () => {
    // A revision link an older control plane still lists is not shown.
    api.list.mockResolvedValue([
      link('share-r2'),
      link('old', { legacy: true, token: null, linkPath: null, link: null })
    ])
    await open(artifactAs('owner'))
    expect(dialog().querySelector('[data-artifact-share-fixed]')).toBeNull()
    expect(dialog().querySelector('[data-artifact-share]')).toBeNull()
    expect(dialog().querySelector('[data-artifact-share-new-link]')).toBeNull()
    expect(dialog().textContent).not.toMatch(/Fixed-revision|revision \d/i)
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(`${window.location.origin}/example/artifacts/${ID}`)
  })
})

describe('folders (artifacts.md §6.1 rules 8 and 9, §6.4)', () => {
  const FOLDER = '2d9e4f10-7a3b-4c5d-8e6f-112233445566'
  const PARENT = '2d9e4f10-7a3b-4c5d-8e6f-665544332211'
  const folderOf = (over: Partial<ArtifactFolderDto> = {}): ArtifactFolderDto => ({
    id: FOLDER,
    name: 'Launch',
    path: [],
    owner: person('u-dan', 'Dan'),
    viewerIsOwner: false,
    role: 'editor',
    sharing: sharingOf({ owner: person('u-dan', 'Dan'), entries: [] }),
    kind: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    // An editor of the folder: it edits and moves, never shares (D42).
    permissions: {
      addTo: true,
      rename: true,
      share: false,
      move: true,
      transferOwnership: false,
      setEditorsCanShare: false,
      delete: false
    },
    ...over
  })
  const cleoEntry = {
    key: 'identity:user:u-cleo',
    role: 'editor' as const,
    principal: { kind: 'identity' as const, identity: 'user:u-cleo', person: person('u-cleo', 'Cleo') }
  }

  it('shows what the folder gives greyed with its name, raises a role here, and says a lower one changes on the folder', async () => {
    api.getFolder.mockResolvedValue(
      folderOf({
        sharing: sharingOf({
          owner: person('u-dan', 'Dan'),
          entries: [cleoEntry, { ...benEntry, role: 'viewer' }],
          generalAccess: { tier: 'organization', role: 'viewer', listed: true }
        })
      })
    )
    const artifact = { ...artifactAs('owner', { entries: [benEntry] }), folder: { id: FOLDER, name: 'Launch' } }
    api.setAccess.mockResolvedValue(answer(artifact, {}))
    await open(artifact)
    expect(api.getFolder).toHaveBeenCalledWith(FOLDER)
    // Ben's own Editor entry gives more than the folder's Viewer, so it stays his own row.
    expect(entry(benEntry.key).querySelector('[data-share-inherited]')).toBeNull()
    for (const key of ['identity:user:u-cleo', 'identity:user:u-dan']) {
      expect(entry(key).querySelector('[data-share-inherited]')).not.toBeNull()
      expect(entry(key).textContent).toContain('From Launch')
    }
    expect(entry('identity:user:u-dan').textContent).toContain('Editor')
    expect(dialog().querySelector('[data-share-inherited-general]')).toBeNull()
    expect(dialog().querySelectorAll('[data-share-general]')).toHaveLength(1)

    await pick(menu('role', entry(cleoEntry.key)), 'viewer')
    expect(api.setAccess).not.toHaveBeenCalled()
    expect(entry(cleoEntry.key).querySelector('[data-share-held-by-folder]')?.textContent).toBe(
      'This access comes from Launch. Change it on the folder.'
    )
  })

  it('raises a named inherited viewer and lets the owner override inherited General access with Private', async () => {
    api.getFolder.mockResolvedValue(
      folderOf({
        sharing: sharingOf({
          owner: person('u-dan', 'Dan'),
          entries: [{ ...cleoEntry, role: 'viewer' }],
          generalAccess: { tier: 'organization', role: 'viewer', listed: true }
        })
      })
    )
    const artifact = {
      ...artifactAs('owner', {
        entries: [],
        generalAccess: { tier: 'organization', role: 'viewer', listed: true, inherited: true, sourceFolderId: FOLDER }
      }),
      folder: { id: FOLDER, name: 'Launch' }
    }
    api.setAccess.mockResolvedValue(answer(artifact, { entries: [cleoEntry] }))
    await open(artifact)
    await pick(menu('role', entry(cleoEntry.key)), 'editor')
    expect(api.setAccess).toHaveBeenCalledWith(ID, {
      principal: { kind: 'identity', identity: 'user:u-cleo' },
      role: 'editor'
    })
    api.setGeneral.mockResolvedValue(
      answer(artifact, { generalAccess: { tier: 'restricted', role: 'viewer', listed: false, inherited: false } })
    )
    expect(dialog().querySelectorAll('[data-share-general]')).toHaveLength(1)
    await pick(menu('tier'), 'restricted')
    expect(confirmation()).toBeNull()
    expect(api.setGeneral).toHaveBeenCalledWith(ID, { tier: 'restricted', role: 'viewer', listed: false })
    expect(dialog().querySelector('[data-share-inherited-general]')).toBeNull()
    expect(menu('tier')?.dataset.shareValue).toBe('restricted')
  })

  it.each(['editor', 'viewer'] as const)('shows one effective inherited tier read-only to a %s', async (role) => {
    api.getFolder.mockResolvedValue(
      folderOf({ sharing: sharingOf({ generalAccess: { tier: 'organization', role: 'editor', listed: true } }) })
    )
    const artifact = {
      ...artifactAs(role, {
        generalAccess: { tier: 'conversation', role: 'viewer', listed: false, inherited: true, sourceFolderId: FOLDER },
        conversation: { provider: 'slack', scopeId: SCOPE }
      }),
      folder: { id: FOLDER, name: 'Launch' }
    }
    await open(artifact)
    expect(dialog().querySelectorAll('[data-share-general]')).toHaveLength(1)
    expect(dialog().querySelector('[data-share-inherited-general]')).toBeNull()
    expect(dialog().querySelector('[data-share-general]')?.textContent).toContain('Anyone in the Slack conversation')
    expect(menu('tier')).toBeNull()
    expect(api.setGeneral).not.toHaveBeenCalled()
  })

  it('copies the inherited public address supplied by the control plane', async () => {
    const artifact = artifactAs('owner', {
      generalAccess: {
        tier: 'link',
        role: 'viewer',
        listed: false,
        inherited: true,
        sourceFolderId: FOLDER,
        linkPath: `/share/folders/token?artifact=${ID}`
      }
    })
    await open(artifact)
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      `${window.location.origin}/share/folders/token?artifact=${ID}`
    )
    expect(api.setGeneral).not.toHaveBeenCalled()
  })

  it('shares a folder through the folder routes, with what its parent gives', async () => {
    api.getFolder.mockResolvedValue(
      folderOf({
        id: PARENT,
        name: 'Team',
        sharing: sharingOf({ owner: person('u-dan', 'Dan'), entries: [cleoEntry] })
      })
    )
    const folder = folderOf({
      path: [{ id: PARENT, name: 'Team' }],
      owner: person('u-ana', 'Ana'),
      viewerIsOwner: true,
      role: 'owner',
      sharing: sharingOf({ entries: [] }),
      permissions: { ...folderOf().permissions, share: true, transferOwnership: true, delete: true }
    })
    api.setFolderAccess.mockResolvedValue({ ...folder, sharing: { ...folder.sharing, entries: [benEntry] } })
    await act(async () => {
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <FolderShareDialog folder={folder} onClose={onClose} />
        </SWRConfig>
      )
    })
    await settle()
    expect(dialog().dataset.shareKind).toBe('folder')
    expect(dialog().textContent).toContain('Share “Launch”')
    expect(api.getFolder).toHaveBeenCalledWith(PARENT)
    expect(api.list).not.toHaveBeenCalled()
    expect(entry(cleoEntry.key).textContent).toContain('From Team')
    expect(dialog().querySelector('[data-share-folder-hint]')).not.toBeNull()
    await click(menu('tier'))
    expect(
      [...document.querySelectorAll<HTMLElement>('[data-share-choice]')].map((el) => el.dataset.shareChoice)
    ).toEqual(['restricted', 'organization', 'link'])
    await click(menu('tier'))
    await type('ben')
    await click(options()[0])
    expect(api.setFolderAccess).toHaveBeenCalledWith(FOLDER, {
      principal: { kind: 'identity', identity: 'user:u-ben' },
      role: 'viewer'
    })
    expect(api.setAccess).not.toHaveBeenCalled()
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      `${window.location.origin}/example/artifacts?folder=${FOLDER}`
    )
    expect(dialog().querySelector('[data-artifact-share-editors]')).toBeNull()
  })

  it('asks before you remove yourself from a folder, naming the folder', async () => {
    const folder = folderOf({
      owner: null,
      role: 'owner',
      sharing: sharingOf({ owner: null, entries: [anaEntry] }),
      permissions: { ...folderOf().permissions, share: true, transferOwnership: true }
    })
    await act(async () => {
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <FolderShareDialog folder={folder} onClose={onClose} />
        </SWRConfig>
      )
    })
    await settle()
    await pick(menu('role', entry(anaEntry.key)), 'remove')
    expect(confirmation()?.textContent).toContain('You’ll lose access to this folder.')
    expect(api.removeAccess).not.toHaveBeenCalled()
  })

  it('shows a folder’s editor who has access, read-only', async () => {
    who.userId = 'u-cleo'
    api.getFolder.mockResolvedValue(folderOf())
    await act(async () => {
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <FolderShareDialog
            folder={folderOf({ sharing: sharingOf({ owner: person('u-dan', 'Dan'), entries: [cleoEntry] }) })}
            onClose={onClose}
          />
        </SWRConfig>
      )
    })
    await settle()
    expect(dialog().dataset.shareEditable).toBe('false')
    expect(field()).toBeNull()
    expect(dialog().querySelector('[data-share-menu]')).toBeNull()
    expect(dialog().querySelector('[role="switch"]')).toBeNull()
  })

  it('makes a folder Anyone with the link after its one question, then copies its public page', async () => {
    // Only the owner shares (D42): Ana owns this folder.
    const folder = folderOf({
      owner: person('u-ana', 'Ana'),
      viewerIsOwner: true,
      role: 'owner',
      sharing: sharingOf({ owner: person('u-ana', 'Ana'), entries: [] }),
      permissions: {
        addTo: true,
        rename: true,
        share: true,
        move: true,
        transferOwnership: true,
        setEditorsCanShare: false,
        delete: true
      }
    })
    const address = {
      id: 'folder-share-1',
      folderId: FOLDER,
      audience: 'public' as const,
      live: true,
      displayTail: '…tok123',
      enabledBy: person('u-ana', 'Ana'),
      createdBy: person('u-ana', 'Ana'),
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:00.000Z',
      revokedAt: null,
      token: 'tok',
      linkPath: '/share/folders/tok',
      link: 'https://console.example.test/share/folders/tok'
    }
    api.setFolderGeneral.mockResolvedValue({
      ...folder,
      sharing: { ...folder.sharing, generalAccess: { tier: 'link', role: 'viewer', listed: false } }
    })
    await act(async () => {
      root.render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <FolderShareDialog folder={folder} onClose={onClose} />
        </SWRConfig>
      )
    })
    await settle()
    expect(api.folderLinks).toHaveBeenCalledWith(FOLDER)
    await pick(menu('tier'), 'link')
    expect(api.setFolderGeneral).not.toHaveBeenCalled()
    expect(confirmation()?.textContent).toContain('Share with anyone who has the link?')
    api.folderLinks.mockResolvedValue([address])
    await click(confirmButton('Share'))
    expect(api.setFolderGeneral).toHaveBeenCalledWith(FOLDER, { tier: 'link', role: 'viewer', listed: false })
    expect(api.setGeneral).not.toHaveBeenCalled()
    await click(copyLink())
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(address.link)
  })
})
